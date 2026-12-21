// The shell reads command lines, expands them, and asks the kernel to run programs.
//
// Supported syntax:
//   cmd arg 'single quoted' "double $VAR" \escaped     words and quoting
//   $VAR ${VAR} $? $# $0..$9 $@ ~                      expansions
//   $(command)                                         command substitution
//   *.py  file?.txt  [abc]*                            file name patterns (globbing)
//   cmd > file   cmd >> file   cmd < file   2> 2>&1 &> redirections
//   cmd1 | cmd2                                        pipes
//   cmd1 ; cmd2   cmd1 && cmd2   cmd1 || cmd2          lists
//   NAME=value                                         variable assignment
//   # comment

import { normalize, joinPath, FsError } from './vfs.js';
import { TtyInput, TtyOutput, BufferInput, BufferOutput, FileOutput, Reader } from './kernel.js';

import { SyntaxError_, IncompleteError, parseProgram, closingParen, lineOf } from './script.js';

/** break, continue, exit and Ctrl+C travel up through the running loops. */
class ControlFlow {
  constructor(kind, n = 1) { this.kind = kind; this.n = n; }
}

const OPERATORS = ['2>&1', '1>&2', '>&2', '2>>', '&>', '2>', '&&', '||', '>>', '|', '&', ';', '>', '<'];
const REDIRECTS = new Set(['>', '>>', '<', '2>', '2>>', '2>&1', '1>&2', '>&2', '&>']);

export class Shell {
  constructor(kernel, { env, cwd, stdin, stdout, stderr, history = [], onHistory = null, interactive = false, prompt = null, messages = null, onCommand = null, beforePrompt = null, hidden = false }) {
    this.onCommand = onCommand; // called after each command line typed by the user
    this.beforePrompt = beforePrompt; // async, before each prompt (runs ~/.bashrc at start)
    this.hidden = hidden;       // run by the embedding page (WebTerm.exec), not by the user
    this.promptFn = prompt;     // builds the prompt (from the user's configuration)
    this.messagesFn = messages; // messages to show before the prompt (configuration errors)
    this.kernel = kernel;
    this.vfs = kernel.vfs;
    this.env = env;
    this.cwd = cwd;
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    this.history = history;
    this.onHistory = onHistory;
    this.interactive = interactive;
    this.status = 0;
    this.positional = ['sh'];
  }

  /** A non-interactive shell for scripts, sharing the streams of process `proc`. */
  subshell(proc) {
    return new Shell(this.kernel, {
      env: { ...proc.env }, cwd: proc.cwd,
      stdin: proc.stdin, stdout: proc.rawStdout, stderr: proc.stderr,
      hidden: !!proc.shell?.hidden,
    });
  }

  clearHistory() { this.history.length = 0; this.onHistory?.(this.history); }

  prompt() {
    if (this.promptFn) return this.promptFn();
    const home = this.env.HOME || '';
    let where = this.cwd;
    if (home && (where === home || where.startsWith(home + '/'))) where = '~' + where.slice(home.length);
    return `\x1b[1;32m${this.env.USER || 'user'}@webterm\x1b[0m:\x1b[1;34m${where}\x1b[0m$ `;
  }

  // ---------------------------------------------------------------- interactive loop

  async repl() {
    const tty = this.kernel.tty;
    for (;;) {
      // Like zsh: if the last output did not end with a newline, add one.
      await tty.flush();
      if (tty.cursorX() !== 0) tty.write('\r\n');
      if (this.beforePrompt) {
        this.running = true;
        try { await this.beforePrompt(); } catch (e) { console.error(e); } finally { this.running = false; }
        await tty.flush();
        if (tty.cursorX() !== 0) tty.write('\r\n');
      }
      for (const m of this.messagesFn?.() ?? []) tty.write(`\x1b[33m${m}\x1b[0m\r\n`);
      let text = await tty.readLine({
        prompt: this.prompt(),
        history: this.history,
        complete: (s) => this.complete(s),
      });
      if (text === null) { this.status = 130; continue; }
      if (!text.trim()) continue;
      // An unfinished command (if without fi, an open quote...): read more lines.
      let program = null;
      for (;;) {
        try {
          program = parseProgram(text, (t) => this.check(t));
          break;
        } catch (e) {
          if (!(e instanceof IncompleteError)) {
            if (!(e instanceof SyntaxError_)) throw e;
            this.stderr.write(`sh: syntax error: ${e.message}\n`);
            this.status = 2;
            break;
          }
          const more = await tty.readLine({ prompt: '> ', history: [], complete: (s) => this.complete(s) });
          if (more === null) { this.status = 130; break; }
          text += '\n' + more;
        }
      }
      this.remember(text);
      const cwd = this.cwd;
      if (program) {
        this.running = true;
        try {
          await this.runList(program);
        } catch (e) {
          if (!(e instanceof ControlFlow)) throw e;
          if (e.kind === 'exit') this.stderr.write('exit: this is the main shell: there is nothing to exit to\n');
          this.status = e.kind === 'interrupt' ? 130 : e.n;
        } finally {
          this.running = false;
        }
      }
      try { this.onCommand?.({ line: text, status: this.status, cwd, newCwd: this.cwd }); }
      catch (e) { console.error(e); }
    }
  }

  /** Add a command to the history (a command of several lines becomes one line). */
  remember(text) {
    // a newline inside quotes cannot be written on one line: not kept
    let quote = null;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\\' && quote !== "'") { i++; continue; }
      if (quote ? c === quote : c === '"' || c === "'") quote = quote ? null : c;
      else if (c === '\n' && quote) return;
    }
    const line = text.split('\n').map((l) => l.trim()).filter(Boolean)
      .reduce((all, l) => (!all ? l : /(\b(then|do|else)|[|;&{])$/.test(all) ? `${all} ${l}` : `${all}; ${l}`), '');
    if (this.history[this.history.length - 1] === line) return;
    this.history.push(line);
    if (this.history.length > 1000) this.history.shift();
    this.onHistory?.(this.history);
  }

  /** Run a whole script (a file, or sh -c). */
  async runScript(text, args = []) {
    this.positional = args.length ? args : ['sh'];
    let program;
    try {
      program = parseProgram(text, (t) => this.check(t));
    } catch (e) {
      if (!(e instanceof SyntaxError_)) throw e;
      const where = text.includes('\n') ? `line ${lineOf(text, e.pos)}: ` : '';
      this.stderr.write(`${this.positional[0]}: ${where}syntax error: ${e.message}\n`);
      return (this.status = 2);
    }
    try {
      await this.runList(program);
    } catch (e) {
      if (!(e instanceof ControlFlow)) throw e;
      this.status = e.kind === 'interrupt' ? 130 : e.n; // exit N
    }
    return this.status;
  }

  /**
   * Run a script in this shell itself (source FILE, . FILE): its cd and
   * variables stay when it ends. `exit` ends the script, not the shell.
   */
  async source(text, args = [], name = 'source') {
    const saved = this.positional;
    if (args.length) this.positional = [name, ...args];
    try {
      let program;
      try {
        program = parseProgram(text, (t) => this.check(t));
      } catch (e) {
        if (!(e instanceof SyntaxError_)) throw e;
        const where = text.includes('\n') ? `line ${lineOf(text, e.pos)}: ` : '';
        this.stderr.write(`${name}: ${where}syntax error: ${e.message}\n`);
        return (this.status = 2);
      }
      try {
        await this.runList(program);
      } catch (e) {
        if (!(e instanceof ControlFlow)) throw e;
        this.status = e.kind === 'interrupt' ? 130 : e.n;
      }
      return this.status;
    } finally {
      this.positional = saved;
    }
  }

  /** Run one command line (used for $(...)). */
  async runLine(line) {
    try {
      return await this.runScript(line, this.positional);
    } catch (e) {
      if (!(e instanceof ControlFlow)) throw e;
      return (this.status = 130);
    }
  }

  // ---------------------------------------------------------------- running the tree

  async runList(items) {
    for (const item of items) await this.runAndOr(item);
    return this.status;
  }

  /** "a && b || c": when a fails, b is skipped but c runs. */
  async runAndOr({ parts }) {
    for (const { op, pipeline } of parts) {
      if (op === '&&' && this.status !== 0) continue;
      if (op === '||' && this.status === 0) continue;
      this.status = await this.runPipeline(pipeline);
      if (this.status === 130) throw new ControlFlow('interrupt'); // Ctrl+C stops everything
    }
    return this.status;
  }

  async runPipeline(elems) {
    // A loop or an if alone runs in this shell: its variables stay afterwards.
    if (elems.length === 1 && elems[0].type !== 'cmd') return this.runCompound(elems[0]);
    let status = 0;
    let piped = null;
    for (let k = 0; k < elems.length; k++) {
      const isLast = k === elems.length - 1;
      const stdin = k === 0 ? this.stdin : new Reader(new BufferInput(piped));
      const stdout = isLast ? this.stdout : new BufferOutput();
      if (elems[k].type === 'cmd') {
        status = await this.runSimple(elems[k].text, stdin, stdout, this.stderr);
      } else {
        // in a pipeline, a loop runs in a copy of the shell (as in bash)
        const sub = this.child(stdin, stdout);
        try { status = await sub.runCompound(elems[k]); }
        catch (e) { if (!(e instanceof ControlFlow)) throw e; status = e.kind === 'interrupt' ? 130 : sub.status; }
      }
      if (!isLast) piped = stdout instanceof FileOutput ? '' : stdout.text();
      if (status === 130) break;
    }
    return status;
  }

  /** A copy of this shell (variables, directory) with other streams. */
  child(stdin, stdout) {
    const sub = new Shell(this.kernel, {
      env: { ...this.env }, cwd: this.cwd, stdin, stdout, stderr: this.stderr, hidden: this.hidden,
    });
    sub.positional = this.positional;
    sub.status = this.status;
    return sub;
  }

  /** if, for, while, until, with their redirections (done < file). */
  async runCompound(node) {
    const saved = [this.stdin, this.stdout, this.stderr];
    const files = [];
    try {
      if (node.redirects) {
        const tokens = this.tokenize(await this.substitute(node.redirects));
        for (let i = 0; i < tokens.length; i++) {
          const op = tokens[i].value;
          if (op === '2>&1') { this.stderr = this.stdout; continue; }
          if (op.endsWith('>&2')) { this.stdout = this.stderr; continue; }
          const target = this.expandWord(tokens[++i]);
          if (target.length !== 1) throw new Error(`${tokens[i].value}: ambiguous redirect`);
          const path = normalize(target[0], this.cwd);
          if (op === '<') { this.stdin = new Reader(new BufferInput(this.vfs.readText(path))); continue; }
          const f = new FileOutput(this.vfs, path, op.endsWith('>>'));
          files.push(f);
          if (op === '>' || op === '>>') this.stdout = f;
          else if (op === '&>') this.stdout = this.stderr = f;
          else this.stderr = f;
        }
      }
      if (node.type === 'if') return await this.runIf(node);
      if (node.type === 'for') return await this.runFor(node);
      return await this.runWhile(node);
    } catch (e) {
      if (e instanceof ControlFlow) throw e;
      if (e instanceof ArithError) { this.stderr.write(`sh: arithmetic: ${e.message}\n`); return (this.status = 1); }
      this.stderr.write(`sh: ${e.message}\n`);
      return (this.status = 1);
    } finally {
      for (const f of files) f.close();
      [this.stdin, this.stdout, this.stderr] = saved;
    }
  }

  async runIf({ clauses, otherwise }) {
    for (const { cond, body } of clauses) {
      await this.runList(cond);
      if (this.status === 0) return this.runList(body);
    }
    if (otherwise) return this.runList(otherwise);
    return (this.status = 0);
  }

  async runFor({ name, words, body }) {
    let items;
    if (words === null) items = this.positional.slice(1);
    else {
      this.substStatus = null;
      const tokens = this.tokenize(await this.substitute(words));
      if (this.substStatus === 130) throw new ControlFlow('interrupt');
      items = tokens.filter((t) => t.type === 'word').flatMap((w) => this.expandWord(w));
    }
    this.status = 0;
    for (const item of items) {
      this.env[name] = item;
      if (await this.loopBody(body) === 'break') break;
    }
    return this.status;
  }

  async runWhile({ until, cond, body }) {
    let last = 0;
    for (;;) {
      await this.runList(cond);
      if (until ? this.status === 0 : this.status !== 0) break;
      const r = await this.loopBody(body);
      last = this.status;
      if (r === 'break') break;
    }
    return (this.status = last);
  }

  /** Run a loop's body once; handles break and continue. Returns 'break' to stop the loop. */
  async loopBody(body) {
    await this.breathe();
    this.loops = (this.loops ?? 0) + 1;
    try {
      await this.runList(body);
    } catch (e) {
      if (!(e instanceof ControlFlow) || (e.kind !== 'break' && e.kind !== 'continue')) throw e;
      if (e.n > 1) { e.n--; throw e; } // break 2: also leave the loop around this one
      return e.kind;
    } finally {
      this.loops--;
    }
    return null;
  }

  /**
   * A loop that starts no program ("while true; do x=1; done") would freeze
   * the page: let the browser handle the keyboard from time to time, and stop
   * if Ctrl+C was pressed.
   */
  async breathe() {
    this.interrupts ??= this.kernel.interrupts;
    if (this.kernel.interrupts !== this.interrupts) {
      this.interrupts = this.kernel.interrupts;
      this.stderr.write('\n');
      throw new ControlFlow('interrupt');
    }
    const now = performance.now();
    if (now - (this.lastBreath ?? 0) < 30) return;
    this.lastBreath = now;
    await new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = resolve;
      ch.port2.postMessage(0);
    });
    if (this.kernel.interrupts !== this.interrupts) return this.breathe();
  }

  /** Expand and run one simple command (with its redirections). */
  async runSimple(text, stdin, stdout, stderr) {
    this.substStatus = null;
    let tokens;
    try {
      tokens = this.tokenize(await this.substitute(text));
    } catch (e) {
      if (!(e instanceof ArithError)) throw e;
      stderr.write(`sh: arithmetic: ${e.message}\n`);
      return 1;
    }
    if (this.substStatus === 130) return 130;              // Ctrl+C in $(...)
    if (!tokens.length) return this.substStatus ?? 0;     // "$(true)" alone: nothing left to run
    return this.runCommand(this.parse(tokens)[0].pipeline[0], stdin, stdout, stderr);
  }

  // ---------------------------------------------------------------- command substitution

  /** Throw a SyntaxError_ if a simple command (or the commands in its $(...)) cannot be parsed. */
  check(text) {
    let out = '', last = 0;
    for (const sub of findSubstitutions(text)) {
      if (!sub.arith && sub.inner.trim()) parseProgram(sub.inner, (t) => this.check(t));
      out += text.slice(last, sub.start) + 'x';
      last = sub.end;
    }
    this.checking = true;
    try { this.parse(this.tokenize(out + text.slice(last))); }
    finally { this.checking = false; }
  }

  /**
   * Replace each $(command) by what the command prints, and each $((...)) by
   * its value. Unquoted, the output is cut into words at spaces and newlines,
   * and nothing in it is special (a ";" in a file name does not start a new
   * command); inside "..." it stays one word.
   */
  async substitute(text) {
    const subs = findSubstitutions(text);
    if (!subs.length) return text;
    let out = '', last = 0;
    for (const sub of subs) {
      out += text.slice(last, sub.start);
      last = sub.end;
      if (sub.arith) {
        const expr = sub.inner.replace(/\$\{?([A-Za-z_]\w*|[?#$0-9])\}?/g, (m, n) => this.variable(n));
        out += String(arithmetic(expr, (n) => this.env[n] ?? ''));
        continue;
      }
      const result = (await this.capture(sub.inner)).replace(/\n+$/, '');
      if (this.substStatus === 130) return '';
      out += sub.quoted
        ? result.replace(/[\\"$`]/g, '\\$&')
        : result.replace(/\s+/g, ' ').replace(/[^\w\s.\/,:@%+=-]/g, '\\$&');
    }
    return out + text.slice(last);
  }

  /** Run `line` in a sub-shell (its cd and variables do not last) and return its output. */
  async capture(line) {
    const out = new BufferOutput();
    const sub = this.child(this.stdin, out);
    this.substStatus = line.trim() ? await sub.runLine(line) : 0;
    return out.text();
  }

  // ---------------------------------------------------------------- lexer

  variable(name) {
    if (name === '?') return String(this.status);
    if (name === '$') return '1';
    if (name === '#') return String(this.positional.length - 1);
    if (name === '@' || name === '*') return this.positional.slice(1).join(' ');
    if (/^\d$/.test(name)) return this.positional[+name] ?? '';
    return this.env[name] ?? '';
  }

  /** Read a $... expansion starting at line[i] (which is '$'). */
  readVariable(line, i) {
    const rest = line.slice(i + 1);
    if (this.checking) { // check(): only the shape matters, not the values
      const m = rest.match(/^\{[^}]*\}|^([A-Za-z_][A-Za-z0-9_]*|[?$#@*0-9])/);
      return m ? { text: 'x', len: m[0].length + 1 } : { text: '$', len: 1 };
    }
    let m;
    if ((m = rest.match(/^\{([A-Za-z_][A-Za-z0-9_]*|[?$#@*0-9])\}/))) return { text: this.variable(m[1]), len: m[0].length + 1 };
    if ((m = rest.match(/^([A-Za-z_][A-Za-z0-9_]*|[?$#@*0-9])/))) return { text: this.variable(m[1]), len: m[0].length + 1 };
    return { text: '$', len: 1 };
  }

  tokenize(line) {
    const tokens = [];
    let word = null;
    const add = (s, quoted) => {
      word ??= { type: 'word', value: '', pattern: '', glob: false };
      word.value += s;
      word.pattern += quoted ? s.replace(/[*?[\]\\]/g, '\\$&') : s;
      if (!quoted && /[*?[]/.test(s)) word.glob = true;
    };
    const flush = () => { if (word) tokens.push(word); word = null; };

    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (c === ' ' || c === '\t') { flush(); i++; continue; }
      if (c === '#' && !word) break;
      if (c === "'") {
        const j = line.indexOf("'", i + 1);
        if (j < 0) throw new SyntaxError_('missing closing quote \'');
        add(line.slice(i + 1, j), true);
        i = j + 1; continue;
      }
      if (c === '"') {
        add('', true);
        i++;
        while (i < line.length && line[i] !== '"') {
          if (line[i] === '\\' && '"\\$`'.includes(line[i + 1])) { add(line[i + 1], true); i += 2; }
          else if (line.startsWith('$@', i) || line.startsWith('${@}', i)) {
            // "$@": each argument of the script is a separate word, even with spaces
            const len = line[i + 1] === '@' ? 2 : 4;
            const params = this.checking ? ['x'] : this.positional.slice(1);
            params.forEach((p, k) => { if (k > 0) flush(); add(p, true); });
            if (!params.length && line[i - 1] === '"' && line[i + len] === '"' && word.value === '') word = null;
            i += len;
          }
          else if (line[i] === '$') { const v = this.readVariable(line, i); add(v.text, true); i += v.len; }
          else { add(line[i], true); i++; }
        }
        if (i >= line.length) throw new SyntaxError_('missing closing quote "');
        i++; continue;
      }
      if (c === '\\') { add(line[i + 1] ?? '', true); i += 2; continue; }
      if (c === '$') {
        // Unquoted, a variable is cut into words at its spaces ("ls $files" lists
        // each file), except in an assignment (x=$y); empty, it gives no word at all.
        const v = this.readVariable(line, i);
        i += v.len;
        if (!/\s/.test(v.text) || (word && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value))) {
          if (v.text) add(v.text, true);
          continue;
        }
        v.text.split(/\s+/).forEach((part, k) => { if (k > 0) flush(); if (part) add(part, true); });
        continue;
      }
      if (c === '~') {
        const next = line[i + 1];
        const atStart = !word || /^[A-Za-z_]\w*=(.*:)?$/.test(word.value);
        if (atStart && (next === undefined || next === '/' || next === ' ' || next === ':')) {
          add(this.env.HOME || '/', true); i++; continue;
        }
      }
      const op = OPERATORS.find((o) => line.startsWith(o, i) && (!/^\d/.test(o) || !word));
      if (op) {
        flush();
        tokens.push({ type: 'op', value: op });
        i += op.length; continue;
      }
      add(c, false); i++;
    }
    flush();
    return tokens;
  }

  // ---------------------------------------------------------------- parser

  parse(tokens) {
    const list = [];
    let pipeline = [];
    let cmd = { words: [], redirects: [] };
    const endCommand = () => {
      if (!cmd.words.length && !cmd.redirects.length) throw new SyntaxError_('missing command');
      pipeline.push(cmd);
      cmd = { words: [], redirects: [] };
    };
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type === 'word') { cmd.words.push(t); continue; }
      if (REDIRECTS.has(t.value)) {
        if (t.value === '2>&1' || t.value.endsWith('>&2')) { cmd.redirects.push({ op: t.value }); continue; }
        const target = tokens[++i];
        if (!target || target.type !== 'word') throw new SyntaxError_(`missing file name after ${t.value}`);
        cmd.redirects.push({ op: t.value, target });
        continue;
      }
      if (t.value === '&') throw new SyntaxError_('background jobs (&) are not supported');
      if (t.value === '|') { endCommand(); continue; }
      // ; && ||
      endCommand();
      list.push({ pipeline, op: t.value });
      pipeline = [];
    }
    if (cmd.words.length || cmd.redirects.length) endCommand();
    else if (pipeline.length) throw new SyntaxError_('missing command after |');
    if (pipeline.length) list.push({ pipeline, op: null });
    else if (list.length && list[list.length - 1].op !== ';') throw new SyntaxError_('missing command');
    return list;
  }

  // ---------------------------------------------------------------- globbing

  expandWord(w) {
    if (!w.glob) return [w.value];
    const matches = this.glob(w.pattern);
    return matches.length ? matches : [w.value];
  }

  glob(pattern) {
    const absolute = pattern.startsWith('/');
    const parts = pattern.split('/').filter(Boolean);
    let results = [{ abs: absolute ? '/' : this.cwd, shown: absolute ? '/' : '' }];
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k];
      const last = k === parts.length - 1;
      const next = [];
      for (const r of results) {
        if (!/(^|[^\\])[*?[]/.test(part)) {
          const name = part.replace(/\\(.)/g, '$1');
          const abs = normalize(name, r.abs);
          if (this.vfs.exists(abs)) next.push({ abs, shown: r.shown + name + (last ? '' : '/') });
          continue;
        }
        if (!this.vfs.isDir(r.abs)) continue;
        const re = globToRegExp(part);
        for (const name of this.vfs.readdir(r.abs)) {
          if (name.startsWith('.') && !part.startsWith('.')) continue;
          if (!re.test(name)) continue;
          const abs = joinPath(r.abs, name);
          if (!last && !this.vfs.isDir(abs)) continue;
          next.push({ abs, shown: r.shown + name + (last ? '' : '/') });
        }
      }
      results = next;
    }
    return results.map((r) => r.shown).sort();
  }

  // ---------------------------------------------------------------- execution

  /** Run one parsed command: NAME=value assignments, redirections, then the program. */
  async runCommand(cmd, stdin, stdout, stderr) {
    const words = cmd.words.flatMap((w) => this.expandWord(w));

    // NAME=value assignments before the command name
    const assigns = {};
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      const a = words.shift();
      const eq = a.indexOf('=');
      assigns[a.slice(0, eq)] = a.slice(eq + 1);
    }

    const files = [];
    try {
      for (const r of cmd.redirects) {
        if (r.op === '2>&1') { stderr = stdout; continue; }
        if (r.op.endsWith('>&2')) { stdout = stderr; continue; } // >&2: the output goes to the errors
        const targets = this.expandWord(r.target);
        if (targets.length !== 1) throw new Error(`${r.target.value}: ambiguous redirect`);
        const path = normalize(targets[0], this.cwd);
        if (r.op === '<') {
          stdin = new BufferInput(this.vfs.readText(path));
        } else {
          const f = new FileOutput(this.vfs, path, r.op.endsWith('>>'));
          files.push(f);
          if (r.op === '>' || r.op === '>>') stdout = f;
          else if (r.op === '&>') stdout = stderr = f;
          else stderr = f;
        }
      }
    } catch (e) {
      this.stderr.write(`sh: ${e.message}\n`);
      return 1;
    }

    try {
      if (!words.length) {
        Object.assign(this.env, assigns);
        return this.substStatus ?? 0; // x=$(cmd): the status of cmd
      }
      // break, continue and exit are part of the shell's language, not programs:
      // they change what the shell itself does next.
      if (words[0] === '.') words[0] = 'source'; // ". FILE" is the short name of source
      const [name, arg] = words;
      if (name === 'break' || name === 'continue') {
        if (!this.loops) { stderr.write(`${name}: only meaningful in a loop (for, while, until)\n`); return 1; }
        const n = arg === undefined ? 1 : Number(arg);
        if (!Number.isInteger(n) || n < 1) { stderr.write(`${name}: ${arg}: a positive number is needed\n`); return 1; }
        throw new ControlFlow(name, Math.min(n, this.loops));
      }
      if (name === 'exit') {
        const n = arg === undefined ? this.status : Number(arg);
        if (!Number.isInteger(n)) { stderr.write(`exit: ${arg}: a number is needed\n`); throw new ControlFlow('exit', 2); }
        throw new ControlFlow('exit', n & 255);
      }
      return await this.kernel.spawn(words, {
        env: { ...this.env, ...assigns },
        cwd: this.cwd,
        stdin, stdout, stderr,
        shell: this,
      });
    } finally {
      for (const f of files) f.close();
    }
  }

  // ---------------------------------------------------------------- completion

  async complete(before) {
    const word = before.match(/(\S*)$/)[1];
    const head = before.slice(0, before.length - word.length);
    const isCommand = /(^|[|;&]\s*)$/.test(head.trimEnd()) || head.trim() === '';
    let names, typed, suffixOf;

    if (isCommand && !word.includes('/')) {
      const set = new Set();
      for (const dir of (this.env.PATH || '').split(':')) {
        const d = normalize(dir || '.', this.cwd);
        if (!this.vfs.isDir(d)) continue;
        for (const n of this.vfs.readdir(d)) {
          const node = this.vfs.lookup(joinPath(d, n));
          if (node.type === 'file' && (node.mode & 0o111) && n.startsWith(word)) set.add(n);
        }
      }
      names = [...set].sort();
      typed = word;
      suffixOf = () => ' ';
    } else {
      const slash = word.lastIndexOf('/');
      const dirPart = word.slice(0, slash + 1);
      typed = word.slice(slash + 1);
      let dirExpanded = dirPart.startsWith('~') ? (this.env.HOME || '/') + dirPart.slice(1) : dirPart;
      const dir = normalize(dirExpanded || '.', this.cwd);
      if (!this.vfs.isDir(dir)) return null;
      names = this.vfs.readdir(dir).filter((n) => n.startsWith(typed) && (typed.startsWith('.') || !n.startsWith('.')));
      suffixOf = (n) => (this.vfs.isDir(joinPath(dir, n)) ? '/' : ' ');
    }

    if (!names.length) return null;
    if (names.length === 1) return { insert: names[0].slice(typed.length) + suffixOf(names[0]) };
    let common = names[0];
    for (const n of names) while (!n.startsWith(common)) common = common.slice(0, -1);
    if (common.length > typed.length) return { insert: common.slice(typed.length) };
    return { list: names.map((n) => n + (suffixOf(n) === '/' ? '/' : '')) };
  }
}

/** The top-level $(...) and $((...)) of `text`: [{ start, end, inner, quoted, arith }]. */
function findSubstitutions(text) {
  const found = [];
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === "'" && !inDouble) {
      const j = text.indexOf("'", i + 1);
      if (j < 0) break; // the tokenizer reports the missing quote
      i = j; continue;
    }
    if (c === '"') { inDouble = !inDouble; continue; }
    if (c === '#' && !inDouble && (i === 0 || /[\s;&|]/.test(text[i - 1]))) break; // a comment
    if (c === '$' && text[i + 1] === '(') {
      const end = closingParen(text, i + 2);
      const arith = text[i + 2] === '(' && text[end - 1] === ')';
      found.push({
        start: i, end: end + 1, quoted: inDouble, arith,
        inner: arith ? text.slice(i + 3, end - 1) : text.slice(i + 2, end),
      });
      i = end;
    }
  }
  return found;
}

// ---------------------------------------------------------------- arithmetic: $((...))

class ArithError extends Error {}

/**
 * Evaluate an integer expression: + - * / % ** ( ) unary - + !, comparisons
 * (< <= > >= == !=, giving 1 or 0), && ||. A name is a variable (empty = 0).
 */
function arithmetic(expr, variable) {
  const tokens = expr.match(/\d+|[A-Za-z_]\w*|\*\*|<=|>=|==|!=|&&|\|\||\S/g) ?? [];
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (t) => { if (tokens[pos] === t) { pos++; return true; } return false; };
  const value = (name) => {
    const v = variable(name).trim();
    if (v === '') return 0;
    if (!/^-?\d+$/.test(v)) throw new ArithError(`${name}: '${v}' is not a number`);
    return Number(v);
  };
  const binary = (ops, next) => () => {
    let left = next();
    for (;;) {
      const op = ops.find((o) => peek() === o);
      if (!op) return left;
      pos++;
      const right = next();
      switch (op) {
        case '||': left = left || right ? 1 : 0; break;
        case '&&': left = left && right ? 1 : 0; break;
        case '==': left = left === right ? 1 : 0; break;
        case '!=': left = left !== right ? 1 : 0; break;
        case '<': left = left < right ? 1 : 0; break;
        case '<=': left = left <= right ? 1 : 0; break;
        case '>': left = left > right ? 1 : 0; break;
        case '>=': left = left >= right ? 1 : 0; break;
        case '+': left += right; break;
        case '-': left -= right; break;
        case '*': left *= right; break;
        case '/': case '%':
          if (right === 0) throw new ArithError('division by zero');
          left = op === '/' ? Math.trunc(left / right) : left % right;
          break;
      }
    }
  };
  const unary = () => {
    if (take('-')) return -unary();
    if (take('+')) return unary();
    if (take('!')) return unary() ? 0 : 1;
    return power();
  };
  const power = () => {
    const base = atom();
    if (take('**')) return base ** unary();
    return base;
  };
  const atom = () => {
    const t = tokens[pos++];
    if (t === undefined) throw new ArithError('the expression ends too early');
    if (t === '(') {
      const v = or();
      if (!take(')')) throw new ArithError("missing ')'");
      return v;
    }
    if (/^\d+$/.test(t)) return Number(t);
    if (/^[A-Za-z_]/.test(t)) return value(t);
    throw new ArithError(`unexpected '${t}'`);
  };
  const mul = binary(['*', '/', '%'], unary);
  const add = binary(['+', '-'], mul);
  const cmp = binary(['<=', '>=', '<', '>'], add);
  const eq = binary(['==', '!='], cmp);
  const and = binary(['&&'], eq);
  const or = binary(['||'], and);
  if (!tokens.length) return 0;
  const result = or();
  if (pos < tokens.length) throw new ArithError(`unexpected '${tokens[pos]}'`);
  return Math.trunc(result);
}


function globToRegExp(part) {
  let re = '';
  for (let i = 0; i < part.length; i++) {
    const c = part[i];
    if (c === '\\') { re += escapeRe(part[++i] ?? ''); }
    else if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const j = part.indexOf(']', i + 1);
      if (j < 0) { re += '\\['; continue; }
      let set = part.slice(i + 1, j);
      if (set.startsWith('!')) set = '^' + set.slice(1);
      re += '[' + set.replace(/\\/g, '\\\\') + ']';
      i = j;
    } else re += escapeRe(c);
  }
  return new RegExp('^' + re + '$');
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export { TtyInput, TtyOutput, Reader };
