// The kernel starts programs. Given a path to an executable file it looks at
// the first bytes of the file to decide how to run it:
//
//   "\0asm"            WebAssembly binary  -> run in a Web Worker with a WASI layer
//   "#!js"             JavaScript program  -> the "native" format of this machine
//   "#!/some/program"  script              -> run /some/program with the script as argument
//
// Every program receives a `sys` object: its arguments, environment, standard
// streams, and system calls (file system, chdir, ...).

import { normalize, joinPath, FsError, toBytes } from './vfs.js';
import { InterruptError } from './tty.js';
import { runPython, runWasm } from './runtime.js';

// ---------------------------------------------------------------- streams

export class TtyOutput {
  constructor(tty) { this.tty = tty; this.isTTY = true; }
  write(s) { this.tty.write(s); }
}

export class BufferOutput {
  constructor() { this.chunks = []; this.isTTY = false; }
  write(s) { this.chunks.push(s); }
  text() { return this.chunks.join(''); }
}

/** Output redirected to a file (`>` / `>>`): the file is written when the program ends. */
export class FileOutput extends BufferOutput {
  constructor(vfs, path, append) {
    super();
    this.vfs = vfs; this.path = path; this.append = append;
    if (!append || !vfs.exists(path)) vfs.writeFile(path, ''); // truncate / create now, like a real shell
  }
  close() {
    const t = this.text();
    if (t) this.vfs.writeFile(this.path, t, { append: true });
    this.chunks = [];
  }
}

export class TtyInput {
  constructor(tty) { this.tty = tty; this.isTTY = true; }
  read() { return this.tty.readCooked(); }
}

export class BufferInput {
  constructor(text) { this.text = text; this.isTTY = false; }
  async read() { const t = this.text; this.text = null; return t || null; }
}

/** Adds readLine() / readAll() on top of a raw input source. */
export class Reader {
  constructor(src) { this.src = src; this.buf = ''; this.eof = false; this.isTTY = !!src.isTTY; }
  async chunk() {
    if (this.eof) return null;
    const c = await this.src.read();
    if (c === null) this.eof = true;
    return c;
  }
  async read() {
    if (this.buf) { const b = this.buf; this.buf = ''; return b; }
    return this.chunk();
  }
  async readLine() {
    while (!this.buf.includes('\n')) {
      const c = await this.chunk();
      if (c === null) break;
      this.buf += c;
    }
    if (!this.buf) return null;
    const i = this.buf.indexOf('\n');
    const line = i < 0 ? this.buf : this.buf.slice(0, i + 1);
    this.buf = this.buf.slice(line.length);
    return line;
  }
  async readAll() {
    let s = this.buf; this.buf = '';
    for (let c; (c = await this.chunk()) !== null;) s += c;
    return s;
  }
}

// ---------------------------------------------------------------- processes

class Process {
  constructor(kernel, { argv, env, cwd, stdin, stdout, stderr, shell }) {
    this.pid = kernel.nextPid++;
    this.argv = argv;
    this.env = env;
    this.cwd = cwd;
    this.shell = shell;
    this.dead = false;
    this.interrupted = false;
    this.interruptHandlers = new Set();
    const guard = (out) => ({ isTTY: out.isTTY, write: (s) => { if (!this.dead) out.write(String(s)); } });
    this.stdin = stdin instanceof Reader ? stdin : new Reader(stdin);
    this.stdout = guard(stdout);
    this.stderr = guard(stderr);
    this.rawStdout = stdout;
    this.killed = new Promise((r) => { this.kill = r; });
  }

  interrupt() {
    this.interrupted = true;
    if (this.interruptHandlers.size) {
      for (const h of this.interruptHandlers) h();
    } else {
      // A JS program that does not handle Ctrl+C is stopped after a short grace period.
      setTimeout(() => this.kill(130), 300);
    }
  }
}

export class Kernel {
  constructor({ vfs, tty, hooks = {} }) {
    this.vfs = vfs;
    this.tty = tty;
    this.hooks = hooks;
    this.nextPid = 2;
    this.foreground = [];
    this.jsCache = new Map();
    this.interrupts = 0; // how many times Ctrl+C was pressed (shell loops watch it)
    tty.onInterrupt = () => { this.interrupts++; for (const p of [...this.foreground]) p.interrupt(); };
  }

  /** Search the directories of PATH for an executable called `name`. */
  which(name, env, cwd = '/') {
    if (name.includes('/')) return normalize(name, cwd);
    for (const dir of (env.PATH || '').split(':')) {
      if (!dir) continue;
      const p = joinPath(normalize(dir, cwd), name);
      const n = this.vfs.lookup(p);
      if (n && n.type === 'file' && (n.mode & 0o111)) return p;
    }
    return null;
  }

  /** Start a program and wait for it. Resolves to its exit status. */
  async spawn(argv, opts) {
    const proc = new Process(this, { argv, ...opts });
    const name = argv[0];
    const path = this.which(name, proc.env, proc.cwd);
    const cwd = proc.cwd;
    let status = 127;
    try {
      if (!path) proc.stderr.write(`${name}: command not found\n`);
      else status = await this.execve(proc, path, argv, 0);
      return status;
    } finally {
      // every program started (by the shell, a script, or another program)
      try { this.hooks.onExec?.({ argv: [...argv], path, cwd, status, hidden: !!opts.shell?.hidden }); }
      catch (e) { console.error(e); }
    }
  }

  async execve(proc, path, argv, depth) {
    const err = (msg, code) => { proc.stderr.write(`${argv[0]}: ${msg}\n`); return code; };
    const node = this.vfs.lookup(path);
    if (!node) return err('No such file or directory', 127);
    if (node.type === 'dir') return err('Is a directory', 126);
    if (!(node.mode & 0o111)) return err('Permission denied', 126);

    const data = node.data;
    const bytes = typeof data === 'string' ? null : data;
    if (bytes && bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) {
      return this.runForeground(proc, () => runWasm(proc, bytes, argv, this.vfs));
    }

    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    if (text.startsWith('#!')) {
      const nl = text.indexOf('\n');
      const [interp, ...iargs] = text.slice(2, nl < 0 ? undefined : nl).trim().split(/\s+/);
      if (interp === 'js') return this.runJs(proc, text, path, argv);
      if (depth > 4) return err('too many levels of interpreters', 126);
      const ipath = normalize(interp, '/');
      if (!this.vfs.isFile(ipath)) return err(`${interp}: bad interpreter: No such file or directory`, 126);
      return this.execve(proc, ipath, [interp, ...iargs, path, ...argv.slice(1)], depth + 1);
    }
    return err('cannot execute: Exec format error', 126);
  }

  async runForeground(proc, fn) {
    this.foreground.push(proc);
    try {
      return await fn();
    } finally {
      proc.dead = true;
      this.foreground.splice(this.foreground.indexOf(proc), 1);
    }
  }

  async runJs(proc, text, path, argv) {
    let mod = this.jsCache.get(text);
    if (!mod) {
      const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
      try {
        mod = await import(url);
      } catch (e) {
        proc.stderr.write(`${argv[0]}: cannot load program: ${e.message}\n`);
        return 126;
      } finally {
        URL.revokeObjectURL(url);
      }
      this.jsCache.set(text, mod);
    }
    if (typeof mod.default !== 'function') {
      proc.stderr.write(`${argv[0]}: program has no "export default function main(sys)"\n`);
      return 126;
    }
    const sys = this.makeSys(proc, argv, path);
    return this.runForeground(proc, async () => {
      try {
        const r = await Promise.race([mod.default(sys), proc.killed]);
        return typeof r === 'number' ? r : 0;
      } catch (e) {
        if (e instanceof InterruptError) return 130;
        const name = argv[0].split('/').pop();
        proc.stderr.write(`${name}: ${e instanceof FsError ? e.message : e.message || e}\n`);
        if (!(e instanceof FsError)) console.error(e);
        return 1;
      }
    });
  }

  // ------------------------------------------------------------ the sys API

  makeSys(proc, argv, path) {
    const kernel = this;
    const vfs = this.vfs;
    const tty = this.tty;
    const abs = (p) => normalize(String(p), proc.cwd);
    const shell = proc.shell;

    const fs = {
      resolve: abs,
      exists: (p) => vfs.exists(abs(p)),
      isDir: (p) => vfs.isDir(abs(p)),
      isFile: (p) => vfs.isFile(abs(p)),
      stat: (p) => vfs.stat(abs(p)),
      readdir: (p = '.') => vfs.readdir(abs(p)),
      readFile: (p) => vfs.readText(abs(p)),
      readBytes: (p) => toBytes(vfs.readFile(abs(p))),
      writeFile: (p, data, opts = {}) => vfs.writeFile(abs(p), data, { mode: opts.mode, append: opts.append }),
      appendFile: (p, data) => vfs.writeFile(abs(p), data, { append: true }),
      mkdir: (p, opts) => vfs.mkdir(abs(p), opts),
      rm: (p, opts) => vfs.rm(abs(p), opts),
      rmdir: (p) => vfs.rm(abs(p), { dirOnly: true }),
      rename: (a, b) => vfs.rename(abs(a), abs(b)),
      copy: (a, b, opts) => vfs.copy(abs(a), abs(b), opts),
      chmod: (p, mode) => vfs.chmod(abs(p), mode),
      touch: (p) => vfs.touch(abs(p)),
      walk: (p, fn) => vfs.walk(abs(p), fn),
    };

    return {
      argv,
      env: proc.env,
      path,
      pid: proc.pid,
      get cwd() { return proc.cwd; },
      stdin: proc.stdin,
      stdout: proc.stdout,
      stderr: proc.stderr,
      fs,
      get interrupted() { return proc.interrupted; },

      // A real Unix process can never change its parent's directory or
      // environment; that is why `cd` and `export` are shell built-ins there.
      // This simulated machine lets programs do it so they can live in /bin.
      chdir(p) {
        const a = abs(p);
        const st = vfs.stat(a);
        if (st.type !== 'dir') throw new FsError('ENOTDIR', p);
        proc.cwd = a;
        proc.env.PWD = a;
        if (shell) { shell.cwd = a; shell.env.PWD = a; }
      },
      setenv(k, v) { proc.env[k] = String(v); if (shell) shell.env[k] = String(v); },
      unsetenv(k) { delete proc.env[k]; if (shell) delete shell.env[k]; },

      which: (name) => kernel.which(name, proc.env, proc.cwd),
      exec: (args, o = {}) => kernel.spawn(args, {
        env: o.env ?? { ...proc.env }, cwd: proc.cwd, shell,
        stdin: o.stdin ?? proc.stdin, stdout: o.stdout ?? proc.rawStdout, stderr: o.stderr ?? proc.stderr,
      }),

      /** Called when the user presses Ctrl+C (instead of stopping the program). */
      onInterrupt(fn) { proc.interruptHandlers.add(fn); return () => proc.interruptHandlers.delete(fn); },

      /** Windows over the terminal, to show graphics (see wm.js). */
      gui: kernel.hooks.wm && {
        /** open({ title, width, height, key }) -> { body (an HTML element), setTitle, close, onClose, closed } */
        open: (o) => kernel.hooks.wm.open(o),
        /** showImage({ title, src (an image URL), width, height, key }) */
        showImage: (o) => kernel.hooks.wm.showImage(o),
        closeAll: () => kernel.hooks.wm.closeAll(),
      },

      tty: {
        isatty: (stream) => !!stream?.isTTY,
        get cols() { return tty.cols; },
        get rows() { return tty.rows; },
        write: (s) => tty.write(s),
        flush: () => tty.flush(),
        /** Receive every key press (raw mode). Returns a function that ends raw mode. */
        raw: (handler) => tty.setRaw(handler),
        onResize: (fn) => { const d = tty.term.onResize(fn); return () => d.dispose(); },
      },

      shell: shell && {
        history: shell.history,
        clearHistory: () => shell.clearHistory(),
        runScript: (text, args) => shell.subshell(proc).runScript(text, args),
        /** Run a script in this shell itself: its cd and variables stay (source, .). */
        source: (text, args, name) => shell.source(text, args, name),
      },

      system: {
        /** restore system | home | all: what would change ({ dryRun: true }), or do it. */
        restore: (what, { dryRun = false } = {}) => kernel.hooks.restore?.(what, { dryRun }),
        factoryReset: () => kernel.hooks.factoryReset?.(),
        renameUser: (name) => kernel.hooks.renameUser?.(name),
        mounts: () => [...vfs.mounts].map(([path, m]) => ({ path, ...m })),
        /** Folders of the real computer (see hostfs.js): mount, unmount, the remembered ones. */
        host: kernel.hooks.host,
        /** Let the browser save `data` (string or bytes) as a file called `name` on the real computer. */
        download: (name, data) => {
          const blob = new Blob([typeof data === 'string' ? new TextEncoder().encode(data) : data], { type: 'application/octet-stream' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = name;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        },
        clearScreen: () => tty.write('\x1b[2J\x1b[3J\x1b[H'),
      },

      runtime: {
        python: (args) => runPython(proc, args, vfs, { cols: tty.cols, rows: tty.rows, wm: kernel.hooks.wm, turtle: kernel.hooks.turtle, tty, owner: kernel }),
      },

      /** Split options from operands: getopt(['-la', 'x'], 'al') -> { opts: {l,a}, args: ['x'] } */
      getopt(args, letters) {
        const opts = {}; const rest = [];
        let i = 0;
        for (; i < args.length; i++) {
          const a = args[i];
          if (a === '--') { i++; break; }
          if (a.length > 1 && a[0] === '-' && !/^-\d/.test(a)) {
            for (const ch of a.slice(1)) {
              if (!letters.includes(ch)) throw new Error(`invalid option -- '${ch}'`);
              opts[ch] = true;
            }
          } else rest.push(a);
        }
        return { opts, args: rest.concat(args.slice(i)) };
      },
    };
  }
}
