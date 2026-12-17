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

class SyntaxError_ extends Error {}

const OPERATORS = ['2>&1', '2>>', '&>', '2>', '&&', '||', '>>', '|', '&', ';', '>', '<'];
const REDIRECTS = new Set(['>', '>>', '<', '2>', '2>>', '2>&1', '&>']);

export class Shell {
  constructor(kernel, { env, cwd, stdin, stdout, stderr, history = [], onHistory = null, interactive = false, prompt = null, messages = null }) {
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
      for (const m of this.messagesFn?.() ?? []) tty.write(`\x1b[33m${m}\x1b[0m\r\n`);
      const line = await tty.readLine({
        prompt: this.prompt(),
        history: this.history,
        complete: (s) => this.complete(s),
      });
      if (line === null) { this.status = 130; continue; }
      if (!line.trim()) continue;
      if (this.history[this.history.length - 1] !== line) {
        this.history.push(line);
        if (this.history.length > 1000) this.history.shift();
        this.onHistory?.(this.history);
      }
      await this.runLine(line);
    }
  }

  async runScript(text, args = []) {
    this.positional = args.length ? args : ['sh'];
    for (const line of text.split('\n')) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      await this.runLine(line);
      if (this.status === 130) break; // Ctrl+C stops the script
    }
    return this.status;
  }

  async runLine(line) {
    try {
      this.check(line); // check the whole line before running any of it
    } catch (e) {
      if (!(e instanceof SyntaxError_)) throw e;
      this.stderr.write(`sh: syntax error: ${e.message}\n`);
      this.status = 2;
      return this.status;
    }
    // Each command is expanded just before it runs, so that in "cd /tmp; echo $PWD"
    // or "false; echo $?" the variables already have their new values.
    // "a && b || c": when a fails, b is skipped but c runs.
    let skip = false;
    for (const { text, op } of splitList(line)) {
      if (!skip) {
        this.substStatus = null;
        const tokens = this.tokenize(await this.substitute(text));
        if (this.substStatus === 130) { this.status = 130; break; } // Ctrl+C in $(...)
        if (!tokens.length) this.status = this.substStatus ?? 0;   // "$(true)" alone: nothing left to run
        else this.status = await this.runPipeline(this.parse(tokens)[0].pipeline);
        if (this.status === 130) break; // Ctrl+C stops the whole line
      }
      skip = (op === '&&' && this.status !== 0) || (op === '||' && this.status === 0);
    }
    return this.status;
  }

  // ---------------------------------------------------------------- command substitution

  /** Throw a SyntaxError_ if `text` (and the commands inside its $(...)) cannot be parsed. */
  check(text) {
    let out = '', last = 0;
    for (const sub of findSubstitutions(text)) {
      if (sub.inner.trim()) this.check(sub.inner);
      out += text.slice(last, sub.start) + 'x';
      last = sub.end;
    }
    this.parse(this.tokenize(out + text.slice(last)));
  }

  /**
   * Replace each $(command) by what the command prints. Unquoted, the output is
   * cut into words at spaces and newlines, and nothing in it is special (a ";"
   * in a file name does not start a new command); inside "..." it stays one word.
   */
  async substitute(text) {
    const subs = findSubstitutions(text);
    if (!subs.length) return text;
    let out = '', last = 0;
    for (const sub of subs) {
      out += text.slice(last, sub.start);
      const result = (await this.capture(sub.inner)).replace(/\n+$/, '');
      if (this.substStatus === 130) return '';
      out += sub.quoted
        ? result.replace(/[\\"$`]/g, '\\$&')
        : result.replace(/\s+/g, ' ').replace(/[^\w\s.\/,:@%+=-]/g, '\\$&');
      last = sub.end;
    }
    return out + text.slice(last);
  }

  /** Run `line` in a sub-shell (its cd and variables do not last) and return its output. */
  async capture(line) {
    const out = new BufferOutput();
    const sub = new Shell(this.kernel, {
      env: { ...this.env }, cwd: this.cwd, stdin: this.stdin, stdout: out, stderr: this.stderr,
    });
    sub.positional = this.positional;
    sub.status = this.status;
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
          else if (line[i] === '$') { const v = this.readVariable(line, i); add(v.text, true); i += v.len; }
          else { add(line[i], true); i++; }
        }
        if (i >= line.length) throw new SyntaxError_('missing closing quote "');
        i++; continue;
      }
      if (c === '\\') { add(line[i + 1] ?? '', true); i += 2; continue; }
      if (c === '$') {
        // an unquoted variable that expands to nothing produces no word at all
        const v = this.readVariable(line, i);
        if (v.text) add(v.text, true);
        i += v.len; continue;
      }
      if (c === '~') {
        const next = line[i + 1];
        const atStart = !word || /^[A-Za-z_]\w*=(.*:)?$/.test(word.value);
        if (atStart && (next === undefined || next === '/' || next === ' ' || next === ':')) {
          add(this.env.HOME || '/', true); i++; continue;
        }
      }
      const op = OPERATORS.find((o) => line.startsWith(o, i) && (o[0] !== '2' || !word));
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
        if (t.value === '2>&1') { cmd.redirects.push({ op: t.value }); continue; }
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

  async runPipeline(pipeline) {
    let status = 0;
    let piped = null;
    for (let k = 0; k < pipeline.length; k++) {
      const cmd = pipeline[k];
      const isLast = k === pipeline.length - 1;
      const words = cmd.words.flatMap((w) => this.expandWord(w));

      // NAME=value assignments before the command name
      const assigns = {};
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
        const a = words.shift();
        const eq = a.indexOf('=');
        assigns[a.slice(0, eq)] = a.slice(eq + 1);
      }

      let stdin = k === 0 ? this.stdin : new BufferInput(piped);
      let stdout = isLast ? this.stdout : new BufferOutput();
      let stderr = this.stderr;
      const files = [];
      try {
        for (const r of cmd.redirects) {
          if (r.op === '2>&1') { stderr = stdout; continue; }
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
        this.stderr.write(`sh: ${e instanceof FsError ? e.message : e.message}\n`);
        status = 1;
        piped = '';
        continue;
      }

      if (!words.length) {
        Object.assign(this.env, assigns);
        status = this.substStatus ?? 0; // x=$(cmd): the status of cmd
      } else {
        status = await this.kernel.spawn(words, {
          env: { ...this.env, ...assigns },
          cwd: this.cwd,
          stdin, stdout, stderr,
          shell: this,
        });
      }
      for (const f of files) f.close();
      if (!isLast) piped = stdout instanceof FileOutput ? '' : stdout.text();
      if (status === 130) break;
    }
    return status;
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

/** Cut a command line at the ; && || that are not quoted: [{ text, op }]. */
function splitList(line) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { i = line.indexOf("'", i + 1); continue; }
    if (c === '"') { i = endOfDoubleQuotes(line, i + 1); continue; }
    if (c === '$' && line[i + 1] === '(') { i = closingParen(line, i + 2); continue; }
    if (c === '#' && (i === 0 || /[\s;&|]/.test(line[i - 1]))) break;
    const op = line.startsWith('&&', i) ? '&&' : line.startsWith('||', i) ? '||' : c === ';' ? ';' : null;
    if (op) {
      parts.push({ text: line.slice(start, i), op });
      i += op.length - 1;
      start = i + 1;
    }
  }
  const rest = line.slice(start, line.length);
  if (rest.trim() && !/^\s*#/.test(rest)) parts.push({ text: rest, op: null });
  return parts.filter((p) => p.text.trim());
}

/** The top-level $(...) of `text`: [{ start, end, inner, quoted }]. */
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
      found.push({ start: i, end: end + 1, inner: text.slice(i + 2, end), quoted: inDouble });
      i = end;
    }
  }
  return found;
}

/** Index of the ")" that closes a "$(" whose content starts at i. */
function closingParen(text, i) {
  let depth = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { const j = text.indexOf("'", i + 1); if (j < 0) break; i = j; continue; }
    if (c === '"') { i = endOfDoubleQuotes(text, i + 1); continue; }
    if (c === '$' && text[i + 1] === '(') { i = closingParen(text, i + 2); continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  throw new SyntaxError_('missing closing ) of $(');
}

/** Index of the '"' that closes double quotes whose content starts at i. */
function endOfDoubleQuotes(text, i) {
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '"') return i;
    if (c === '$' && text[i + 1] === '(') i = closingParen(text, i + 2);
  }
  throw new SyntaxError_('missing closing quote "');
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
