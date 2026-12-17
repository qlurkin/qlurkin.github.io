// Programs that run in a Web Worker: WebAssembly binaries (WASI) and Python (Pyodide).
//
// A worker cannot wait for an asynchronous event, but a WASI program or
// Python's input() needs to *block* until the user types a line. The worker and
// the page therefore share memory (SharedArrayBuffer): the worker asks for input
// and sleeps with Atomics.wait(); the page reads a line from the terminal, puts
// it in the shared buffer and wakes the worker with Atomics.notify().
// SharedArrayBuffer requires the page to be "cross-origin isolated"
// (see serve.mjs and coi-sw.js).

import { InterruptError } from './tty.js';
import { toBytes, bytesToData, normalize } from './vfs.js';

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

export async function runWasm(proc, bytes, argv) {
  if (needIsolation(proc, argv[0])) return 126;
  const worker = new Worker(new URL('./workers/wasi-worker.js', import.meta.url), { type: 'module' });
  const stdin = new StdinChannel();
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
      else if (m.type === 'exit') finish(m.code);
    };
    worker.onerror = (e) => {
      proc.stderr.write(`${argv[0]}: ${e.message || 'worker error'}\n`);
      finish(1);
    };
    worker.postMessage({
      type: 'run', bytes, argv, env: proc.env,
      ctrl: stdin.ctrlBuf, data: stdin.dataBuf,
    });
  });
}

// ---------------------------------------------------------------- Python

// The Python worker is started once and kept: loading Pyodide takes a few seconds.
let py = null;

function pythonWorker() {
  if (py) return py;
  const worker = new Worker(new URL('./workers/python-worker.js', import.meta.url), { type: 'module' });
  py = {
    worker,
    stdin: new StdinChannel(),
    interrupt: new Uint8Array(new SharedArrayBuffer(1)),
    ready: false,
    failed: null,
    onmessage: null,
  };
  const me = py;
  worker.onmessage = (e) => {
    if (e.data.type === 'ready') me.ready = true;
    if (e.data.type === 'failed') me.failed = e.data.error;
    me.onmessage?.(e.data);
  };
  worker.onerror = (e) => { me.failed = e.message || 'worker error'; me.onmessage?.({ type: 'failed', error: me.failed }); };
  worker.postMessage({ type: 'init', ctrl: py.stdin.ctrlBuf, data: py.stdin.dataBuf, interrupt: py.interrupt.buffer });
  return py;
}

function killPython() {
  if (!py) return;
  py.worker.terminate();
  py = null;
}

/** Copy the user's files (/home and /tmp) so Python can open() them. */
function snapshot(vfs, extra) {
  const files = new Map();
  const dirs = new Set();
  for (const root of ['/home', '/tmp', '/var', ...extra]) {
    vfs.walk(root, (p, n) => {
      if (n.type === 'dir') dirs.add(p);
      else files.set(p, toBytes(n.data));
    });
  }
  return { files, dirs };
}

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Apply the changes Python made to its copy of the files. */
function applyChanges(vfs, before, after) {
  // only /home and /tmp come back (Python may not change /var or other places)
  const mine = (p) => /^\/(home|tmp)(\/|$)/.test(p);
  before = { files: new Map([...before.files].filter(([p]) => mine(p))), dirs: new Set([...before.dirs].filter(mine)) };
  for (const d of after.dirs) if (!vfs.exists(d)) vfs.mkdir(d, { parents: true });
  for (const [p, bytes] of after.files) {
    const old = before.files.get(p);
    if (!old || !sameBytes(old, bytes)) {
      const mode = vfs.lookup(p)?.mode;
      vfs.writeFile(p, bytesToData(bytes), mode === undefined ? {} : { mode });
    }
  }
  for (const p of before.files.keys()) {
    if (!after.files.has(p) && vfs.isFile(p)) vfs.rm(p);
  }
  for (const d of [...before.dirs].sort((a, b) => b.length - a.length)) {
    if (!after.dirs.has(d) && d !== '/home' && d !== '/tmp' && vfs.isDir(d)) vfs.rm(d, { recursive: true });
  }
}

export async function runPython(proc, args, vfs) {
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

  const p = pythonWorker();
  if (!p.ready && !p.failed) proc.stderr.write('\x1b[2mLoading Python (WebAssembly)…\x1b[0m');

  const extra = [];
  if (mode === 'file' && !/^\/(home|tmp)\//.test(target)) extra.push(target);
  const before = snapshot(vfs, extra);
  p.stdin.reset();
  p.interrupt[0] = 0;

  return new Promise((resolve) => {
    let watchdog = null;
    const done = (code) => {
      clearTimeout(watchdog);
      off();
      p.onmessage = null;
      resolve(code);
    };
    const off = (() => {
      const h = () => {
        // Ask Python to raise KeyboardInterrupt...
        p.interrupt[0] = 2;
        p.stdin.interrupt();
        // ...and if it does not react, stop the worker.
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          killPython();
          proc.stderr.write('\n[python did not respond to Ctrl+C and was stopped]\n');
          done(130);
        }, 3000);
      };
      proc.interruptHandlers.add(h);
      return () => proc.interruptHandlers.delete(h);
    })();

    let loading = !p.ready;
    p.onmessage = (m) => {
      if (m.type === 'ready' && loading) { loading = false; proc.stderr.write('\r\x1b[K'); }
      else if (m.type === 'failed') {
        proc.stderr.write(`\npython: could not load Pyodide: ${m.error}\n`);
        killPython();
        done(1);
      }
      else if (m.type === 'out') proc.stdout.write(m.data);
      else if (m.type === 'err') proc.stderr.write(m.data);
      else if (m.type === 'stdin') { clearTimeout(watchdog); p.stdin.serve(proc.stdin); }
      else if (m.type === 'exit') {
        if (m.files) {
          const after = { files: new Map(m.files), dirs: new Set(m.dirs) };
          try { applyChanges(vfs, before, after); } catch (e) { console.error(e); }
        }
        done(m.code);
      }
    };
    if (p.failed) { p.onmessage({ type: 'failed', error: p.failed }); return; }

    p.worker.postMessage({
      type: 'run', mode, target, argv, cwd: proc.cwd, env: { ...proc.env },
      files: [...before.files], dirs: [...before.dirs],
    });
  });
}

