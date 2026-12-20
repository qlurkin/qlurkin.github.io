// Programs that run in a Web Worker: WebAssembly binaries (WASI) and Python (Pyodide).
//
// A worker cannot wait for an asynchronous event, but a WASI program or
// Python's input() needs to *block* until the user types a line. The worker and
// the page therefore share memory (SharedArrayBuffer): the worker asks for input
// and sleeps with Atomics.wait(); the page reads a line from the terminal, puts
// it in the shared buffer and wakes the worker with Atomics.notify().
// SharedArrayBuffer requires the page to be "cross-origin isolated"
// (see serve.mjs and coi-sw.js).
//
// File access works the same way. A WASI program or Python that opens, reads
// a directory, deletes... sends a request (a "system call") to the page and
// sleeps; FsServer below performs it on the real file system, with all its
// rules (protected files, read-only /var), and wakes the program with the answer.

import { InterruptError } from './tty.js';
import { toBytes, bytesToData, normalize, FsError } from './vfs.js';

const STDIN_SIZE = 1 << 16;
// ctrl[0] states
const EMPTY = 0, DATA = 1, EOF = 2, INTERRUPT = 3;

class StdinChannel {
  constructor() {
    this.ctrlBuf = new SharedArrayBuffer(8);
    this.dataBuf = new SharedArrayBuffer(STDIN_SIZE);
    this.ctrl = new Int32Array(this.ctrlBuf);
    this.data = new Uint8Array(this.dataBuf);
    this.leftover = null;
  }
  reset() { this.leftover = null; Atomics.store(this.ctrl, 0, EMPTY); }
  send(state, bytes) {
    if (bytes) {
      const n = Math.min(bytes.length, STDIN_SIZE);
      this.data.set(bytes.subarray(0, n));
      this.leftover = n < bytes.length ? bytes.subarray(n) : null;
      Atomics.store(this.ctrl, 1, n);
    }
    Atomics.store(this.ctrl, 0, state);
    Atomics.notify(this.ctrl, 0);
  }
  /** The worker asked for input: get some from the process' stdin. */
  async serve(stdin) {
    if (this.leftover) { this.send(DATA, this.leftover); return; }
    let chunk;
    try {
      chunk = await stdin.read();
    } catch (e) {
      if (e instanceof InterruptError) return; // the interrupt handler already woke the worker
      throw e;
    }
    if (chunk === null) this.send(EOF);
    else this.send(DATA, new TextEncoder().encode(chunk));
  }
  interrupt() { this.send(INTERRUPT); }
}

// ---------------------------------------------------------------- system calls

const CALL_SIZE = 1 << 20; // answers bigger than this are sent in several parts

/** The page's end of the system call channel. */
class CallChannel {
  constructor() {
    this.ctrlBuf = new SharedArrayBuffer(8); // [state (0 waiting, 1 answered), length]
    this.dataBuf = new SharedArrayBuffer(CALL_SIZE);
    this.ctrl = new Int32Array(this.ctrlBuf);
    this.data = new Uint8Array(this.dataBuf);
    this.rest = null; // the end of a big answer, not sent yet
  }
  /** Answer with a JSON value and optional bytes: [json length][json][bytes]. */
  answer(value, bytes = null) {
    const json = new TextEncoder().encode(JSON.stringify(value ?? null));
    const all = new Uint8Array(4 + json.length + (bytes?.length ?? 0));
    new DataView(all.buffer).setUint32(0, json.length, true);
    all.set(json, 4);
    if (bytes) all.set(bytes, 4 + json.length);
    this.rest = all;
    this.more();
  }
  /** Send the next part of the answer (the worker asks again while parts remain). */
  more() {
    const part = this.rest.subarray(0, CALL_SIZE);
    this.rest = this.rest.length > CALL_SIZE ? this.rest.subarray(CALL_SIZE) : null;
    this.data.set(part);
    Atomics.store(this.ctrl, 1, part.length + (this.rest ? 0x40000000 : 0)); // high bit: more to come
    Atomics.store(this.ctrl, 0, 1);
    Atomics.notify(this.ctrl, 0);
  }
}

// WASI error numbers for our file system errors
const WASI_ERRNO = {
  ENOENT: 44, ENOTDIR: 54, EISDIR: 31, EEXIST: 20, ENOTEMPTY: 55, EINVAL: 28,
  EACCES: 2, EBUSY: 10, EPERM: 63, EROFS: 69,
};
const isWasm = (b) => b.length >= 4 && b[0] === 0 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;

/** Performs the file system calls of a WASI program or of Python. Paths are absolute. */
class FsServer {
  constructor(vfs) { this.vfs = vfs; }

  handle(call, a, bytes) {
    try {
      return this[call](a, bytes);
    } catch (e) {
      if (e instanceof FsError) return { errno: WASI_ERRNO[e.code] ?? 28 };
      throw e;
    }
  }

  info(n) {
    return { type: n.type, size: n.type === 'dir' ? 0 : toBytes(n.data).length, mtime: n.mtime ?? 0, mode: n.mode };
  }

  stat({ path }) {
    const n = this.vfs.lookup(path);
    return n ? this.info(n) : { errno: WASI_ERRNO.ENOENT };
  }

  /** Open (and maybe create or empty) a file: returns its content. */
  open({ path, create, excl, trunc, directory, write }) {
    const vfs = this.vfs;
    let n = vfs.lookup(path);
    if (n && create && excl) return { errno: WASI_ERRNO.EEXIST };
    if (!n) {
      if (!create) return { errno: WASI_ERRNO.ENOENT };
      vfs.writeFile(path, '');
      n = vfs.lookup(path);
    }
    if (n.type === 'dir') return write ? { errno: WASI_ERRNO.EISDIR } : this.info(n);
    if (directory) return { errno: WASI_ERRNO.ENOTDIR };
    if (write) {
      vfs.writable(path); // read-only /var: refuse at once, not when the file is closed
      if (n.immutable && path !== '/dev/null') return { errno: WASI_ERRNO.EPERM };
    }
    if (trunc && toBytes(n.data).length) { vfs.writeFile(path, ''); n = vfs.lookup(path); }
    return [this.info(n), toBytes(n.data)];
  }

  /** Save the content of a file that the program wrote (when it closes it). */
  write({ path }, bytes) {
    const n = this.vfs.lookup(path);
    // A WebAssembly program written by a compiler becomes executable (WASI has no chmod).
    const mode = isWasm(bytes) && (!n || !(n.mode & 0o111)) ? 0o755 : undefined;
    this.vfs.writeFile(path, bytesToData(bytes), { mode });
    return {};
  }

  readdir({ path }) {
    const n = this.vfs.get(path);
    if (n.type !== 'dir') return { errno: WASI_ERRNO.ENOTDIR };
    return { entries: [...n.children].map(([name, c]) => [name, c.type]) };
  }

  mkdir({ path }) { this.vfs.mkdir(path); return {}; }
  chmod({ path, mode }) { this.vfs.chmod(path, mode); return {}; }
  rmdir({ path }) { this.vfs.rm(path, { dirOnly: true }); return {}; }
  unlink({ path }) {
    if (this.vfs.isDir(path)) return { errno: WASI_ERRNO.EISDIR };
    this.vfs.rm(path);
    return {};
  }
  rename({ from, to }) {
    // like the rename() system call: "to" is the new name, never a directory to move into
    const target = this.vfs.lookup(to);
    if (target?.type === 'dir') {
      if (!this.vfs.isDir(from)) return { errno: WASI_ERRNO.EISDIR };
      if (target.children.size) return { errno: WASI_ERRNO.ENOTEMPTY };
      this.vfs.rm(to, { dirOnly: true });
    }
    this.vfs.rename(from, to);
    return {};
  }
}

/** Answer a system call from a worker. */
function serveCall(fs, calls, m) {
  let r;
  try { r = fs.handle(m.call, m.args, m.bytes); }
  catch (e) { r = { errno: 29 }; console.error(e); } // EIO
  if (Array.isArray(r)) calls.answer(r[0], r[1]); else calls.answer(r);
}

function needIsolation(proc, what) {
  if (globalThis.crossOriginIsolated) return false;
  proc.stderr.write(
    `${what}: this page is not cross-origin isolated, so programs running in a\n` +
    `Web Worker cannot read the keyboard. Serve the site with serve.mjs, or with\n` +
    `the headers Cross-Origin-Opener-Policy: same-origin and\n` +
    `Cross-Origin-Embedder-Policy: require-corp.\n`);
  return true;
}

// ---------------------------------------------------------------- WebAssembly

export async function runWasm(proc, bytes, argv, vfs) {
  if (needIsolation(proc, argv[0])) return 126;
  const worker = new Worker(new URL('./workers/wasi-worker.js', import.meta.url), { type: 'module' });
  const stdin = new StdinChannel();
  const calls = new CallChannel();
  const fs = new FsServer(vfs);
  return new Promise((resolve) => {
    const finish = (code) => {
      worker.terminate();
      off();
      resolve(code);
    };
    // A WebAssembly program cannot be asked politely to stop: Ctrl+C terminates the worker.
    const off = (() => {
      const h = () => { finish(130); };
      proc.interruptHandlers.add(h);
      return () => proc.interruptHandlers.delete(h);
    })();
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'out') proc.stdout.write(m.data);
      else if (m.type === 'err') proc.stderr.write(m.data);
      else if (m.type === 'stdin') stdin.serve(proc.stdin);
      else if (m.type === 'more') calls.more();
      else if (m.type === 'call') serveCall(fs, calls, m);
      else if (m.type === 'exit') finish(m.code);
    };
    worker.onerror = (e) => {
      proc.stderr.write(`${argv[0]}: ${e.message || 'worker error'}\n`);
      finish(1);
    };
    worker.postMessage({
      type: 'run', bytes, argv, env: proc.env, cwd: proc.cwd,
      ctrl: stdin.ctrlBuf, data: stdin.dataBuf,
      callCtrl: calls.ctrlBuf, callData: calls.dataBuf,
    });
  });
}

// ---------------------------------------------------------------- Python

// The Python worker is started once and kept: loading Pyodide takes a few seconds.
// One worker per terminal ("owner"): two terminals of the same computer run
// Python at the same time, on the same files, like two processes.
const workers = new Map(); // owner -> worker state

function pythonWorker(vfs, owner) {
  let py = workers.get(owner);
  if (py && py.vfs !== vfs) { killPython(owner); py = null; }
  if (py) return py;
  const worker = new Worker(new URL('./workers/python-worker.js', import.meta.url), { type: 'module' });
  py = {
    worker,
    vfs,
    stdin: new StdinChannel(),
    interrupt: new Uint8Array(new SharedArrayBuffer(1)),
    calls: new CallChannel(), // Python's file system calls (see WEBTERM_FS in the worker)
    ready: false,
    failed: null,
    onmessage: null,
  };
  workers.set(owner, py);
  const me = py;
  const fs = new FsServer(vfs);
  worker.onmessage = (e) => {
    if (e.data.type === 'call' && e.data.call === 'turtle') {
      // a turtle command Python waits for: the running program's handler answers it
      if (me.onmessage) me.onmessage({ type: 'turtle-call', data: e.data.args.data });
      else me.calls.answer({ closed: true });
      return;
    }
    if (e.data.type === 'call' && e.data.call === 'page') {
      // keyboard and terminal requests (see webterm.raw_mode...): the running program's handler
      if (me.onmessage) me.onmessage({ type: 'page-call', args: e.data.args });
      else me.calls.answer({ keys: '', cols: 80, rows: 24 });
      return;
    }
    if (e.data.type === 'call') { serveCall(fs, me.calls, e.data); return; }
    if (e.data.type === 'more') { me.calls.more(); return; }
    if (e.data.type === 'ready') me.ready = true;
    if (e.data.type === 'failed') me.failed = e.data.error;
    me.onmessage?.(e.data);
  };
  worker.onerror = (e) => { me.failed = e.message || 'worker error'; me.onmessage?.({ type: 'failed', error: me.failed }); };
  worker.postMessage({
    type: 'init', ctrl: py.stdin.ctrlBuf, data: py.stdin.dataBuf, interrupt: py.interrupt.buffer,
    callCtrl: py.calls.ctrlBuf, callData: py.calls.dataBuf,
  });
  return py;
}

/** Stop the Python worker of a terminal (when it is removed). */
export function stopPython(owner) {
  killPython(owner);
}

function killPython(owner) {
  const py = workers.get(owner);
  if (!py) return;
  py.worker.terminate();
  workers.delete(owner);
}

/** The directories of the file system Python sees (its own /dev and /lib stay). */
function pythonRoots(vfs) {
  return [...vfs.root.children].filter(([name, n]) => n.type === 'dir' && !['dev', 'lib', 'proc'].includes(name))
    .map(([name]) => '/' + name);
}

// A terminal's worker runs one program at a time: the others wait for their
// turn. (A page that embeds WebTerm can start one with WebTerm.exec while the
// student runs another in the same terminal.)
const queues = new Map(); // owner -> promise of the last program
export function runPython(proc, args, vfs, size = {}) {
  const owner = size.owner ?? 'default';
  const run = (queues.get(owner) ?? Promise.resolve()).then(() => (proc.interrupted ? 130 : runPythonNow(proc, args, vfs, size, owner)));
  queues.set(owner, run.catch(() => {}));
  return run;
}

async function runPythonNow(proc, args, vfs, size, owner) {
  if (needIsolation(proc, 'python')) return 126;

  // Work out what to run from the command line.
  let mode = 'repl', target = '', argv = [''];
  if (args[0] === '-V' || args[0] === '--version') {
    mode = 'code'; target = 'import sys; print("Python", sys.version.split()[0])';
  } else if (args[0] === '-h' || args[0] === '--help') {
    proc.stdout.write('usage: python [-c cmd | file | -] [arg ...]\n' +
      '  (no argument)  start the interactive interpreter\n' +
      '  -c cmd         run the program passed as a string\n' +
      '  file           run the program in a file\n' +
      '  -V             print the Python version\n');
    return 0;
  } else if (args[0] === '-c') {
    if (args.length < 2) { proc.stderr.write('Argument expected for the -c option\n'); return 2; }
    mode = 'code'; target = args[1]; argv = ['-c', ...args.slice(2)];
  } else if (args[0] === '-') {
    mode = 'code'; target = await proc.stdin.readAll(); argv = ['-', ...args.slice(1)];
  } else if (args.length) {
    const file = vfs.lookup(normalize(args[0], proc.cwd));
    if (!file || file.type !== 'file') {
      proc.stderr.write(`python: can't open file '${args[0]}': [Errno 2] No such file or directory\n`);
      return 2;
    }
    mode = 'file'; target = normalize(args[0], proc.cwd); argv = args;
  }

  const p = pythonWorker(vfs, owner);
  if (!p.ready && !p.failed && proc.stderr.isTTY) proc.stderr.write('\x1b[2mLoading Python (WebAssembly)…\x1b[0m');

  p.stdin.reset();
  p.interrupt[0] = 0;

  return new Promise((resolve) => {
    let watchdog = null;
    let rawKeys = '';   // keys pressed in raw mode, not read yet
    let endRaw = null;  // leaves raw mode
    const done = (code) => {
      clearTimeout(watchdog);
      endRaw?.(); // a program that forgot to leave raw mode
      off();
      p.onmessage = null;
      resolve(code);
    };
    let interruptPython;
    const off = (() => {
      const h = interruptPython = () => {
        // Ask Python to raise KeyboardInterrupt...
        p.interrupt[0] = 2;
        size.turtle?.interrupt(); // (a turtle drawing it waits for ends at once)
        p.stdin.interrupt();
        // ...and if it does not react, stop the worker.
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          killPython(owner);
          proc.stderr.write('\n[python did not respond to Ctrl+C and was stopped]\n');
          done(130);
        }, 3000);
      };
      proc.interruptHandlers.add(h);
      return () => proc.interruptHandlers.delete(h);
    })();

    let loading = !p.ready && proc.stderr.isTTY;
    p.onmessage = (m) => {
      if (m.type === 'ready' && loading) { loading = false; proc.stderr.write('\r\x1b[K'); }
      else if (m.type === 'failed') {
        proc.stderr.write(`\npython: could not load Pyodide: ${m.error}\n`);
        killPython(owner);
        done(1);
      }
      else if (m.type === 'out') proc.stdout.write(m.data);
      else if (m.type === 'err') proc.stderr.write(m.data);
      else if (m.type === 'status') { if (proc.stderr.isTTY) proc.stderr.write(m.data ? `\r\x1b[2m${m.data.slice(0, size.cols - 1)}\x1b[0m\x1b[K` : '\r\x1b[K'); }
      else if (m.type === 'stdin') { clearTimeout(watchdog); p.stdin.serve(proc.stdin); }
      else if (m.type === 'image') size.wm?.showImage(m);
      else if (m.type === 'turtle') size.turtle?.post(JSON.parse(m.data));
      else if (m.type === 'page-call') {
        const a = m.args;
        if (a.what === 'raw') {
          endRaw?.();
          endRaw = null;
          rawKeys = '';
          if (a.on) {
            endRaw = size.tty.setRaw((d) => {
              // Ctrl+C still stops the program (it would hang if it stopped reading the keys)
              if (d.includes('\x03')) { d = d.replaceAll('\x03', ''); interruptPython(); }
              rawKeys += d;
            });
          }
          p.calls.answer({});
        } else if (a.what === 'keys') {
          p.calls.answer({ keys: rawKeys });
          rawKeys = '';
        } else {
          p.calls.answer([size.tty.cols, size.tty.rows]);
        }
      }
      else if (m.type === 'turtle-call') {
        (size.turtle ? size.turtle.call(JSON.parse(m.data)) : Promise.resolve({ closed: true }))
          .then((r) => p.calls.answer(r));
      }
      else if (m.type === 'exit') done(m.code);
    };
    if (p.failed) { p.onmessage({ type: 'failed', error: p.failed }); return; }

    p.worker.postMessage({
      type: 'run', mode, target, argv, cwd: proc.cwd, env: { ...proc.env }, roots: pythonRoots(vfs),
      term: { cols: size.cols, rows: size.rows, tty: !!proc.stdout.isTTY, dpr: globalThis.devicePixelRatio || 1 },
    });
  });
}

