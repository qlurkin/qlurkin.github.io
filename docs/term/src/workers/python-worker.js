// Runs CPython (compiled to WebAssembly by the Pyodide project) in a Web Worker.
import { loadPyodide } from 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs';

const INDEX_URL = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const EMPTY = 0, DATA = 1, INTERRUPT = 3; // (2 = end of file)

let ctrl, data, interruptBuf;
const post = (m) => postMessage(m);

/** Block until the page gives us a line of input. */
function readStdin() {
  Atomics.store(ctrl, 0, EMPTY);
  post({ type: 'stdin' });
  Atomics.wait(ctrl, 0, EMPTY);
  const state = Atomics.load(ctrl, 0);
  if (state === DATA) return data.slice(0, Atomics.load(ctrl, 1));
  if (state === INTERRUPT) return INTERRUPT;
  return null; // EOF
}

const RUNNER = `
import sys, os, traceback, code as _code

def _webterm_reopen_streams():
    # exit() closes sys.stdin, and a program may close sys.stdout/stderr.
    # The interpreter is reused for the next run, so reopen them on the same
    # file descriptors (which stay open: the std streams use closefd=False).
    if sys.stdin is None or sys.stdin.closed:
        sys.stdin = sys.__stdin__ = open(0, 'r', encoding='utf-8', closefd=False)
    if sys.stdout is None or sys.stdout.closed:
        sys.stdout = sys.__stdout__ = open(1, 'w', encoding='utf-8', closefd=False, buffering=1)
    if sys.stderr is None or sys.stderr.closed:
        sys.stderr = sys.__stderr__ = open(2, 'w', encoding='utf-8', closefd=False, buffering=1)

def _webterm_run(mode, target, argv, cwd, env):
    _webterm_reopen_streams()
    os.environ.clear()
    os.environ.update(env.to_py())
    try:
        os.chdir(cwd)
    except OSError:
        pass
    sys.argv = list(argv)
    g = {'__name__': '__main__'}
    saved_path = list(sys.path)
    try:
        if mode == 'file':
            g['__file__'] = target
            sys.path.insert(0, os.path.dirname(target))
            with open(target, encoding='utf-8') as f:
                src = f.read()
            exec(compile(src, target, 'exec'), g)
        elif mode == 'code':
            sys.path.insert(0, '')
            exec(compile(target, '<string>', 'exec'), g)
        else:
            sys.path.insert(0, '')
            _code.interact(
                banner='Python %s (WebAssembly, Pyodide)\\nType "help", "copyright", "credits" or "license" for more information.'
                       % sys.version.split()[0],
                local=g, exitmsg='')
        return 0
    except SystemExit as e:
        c = e.code
        if c is None:
            return 0
        if isinstance(c, int):
            return c & 0xff
        print(c, file=sys.stderr)
        return 1
    except BaseException as e:
        tb = e.__traceback__.tb_next if e.__traceback__ else None  # hide this function
        traceback.print_exception(type(e), e, tb)
        return 130 if isinstance(e, KeyboardInterrupt) else 1
    finally:
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        sys.path[:] = saved_path
        # forget the user's own modules so edited files are reloaded next time
        for name, mod in list(sys.modules.items()):
            f = getattr(mod, '__file__', None) or ''
            if f.startswith('/home/') or f.startswith('/tmp/'):
                del sys.modules[name]
`;

const ready = (async () => {
  const py = await loadPyodide({ indexURL: INDEX_URL });
  const writer = (type) => {
    const dec = new TextDecoder();
    return {
      isatty: true,
      write(buf) { post({ type, data: dec.decode(buf, { stream: true }) }); return buf.length; },
    };
  };
  py.setStdout(writer('out'));
  py.setStderr(writer('err'));
  py.setStdin({
    isatty: false,
    stdin() {
      const r = readStdin();
      if (r === INTERRUPT) { py.checkInterrupt(); return null; }
      return r;
    },
  });
  py.runPython(RUNNER);
  makeReadOnly(py.FS);
  return py;
})();

ready.then(
  () => post({ type: 'ready' }),
  (e) => post({ type: 'failed', error: String(e?.message || e) }),
);

// ---- read-only /var
// Emscripten's file system has no read-only mode, but it asks
// FS.nodePermissions() before every change (create, write, delete, rename...).
// Answering EROFS for anything below /var (and the other read-only mounts)
// makes Python raise OSError: Read-only file system, as it would on Linux.

let readOnly = true;          // lifted while we copy the files in
let readOnlyRoots = ['/var']; // sent with each run
let previousRoots = [];
const EROFS = 69;             // Emscripten's number for EROFS

function makeReadOnly(FS) {
  const inside = (p) => readOnlyRoots.some((root) => p === root || p.startsWith(root + '/'));
  const nodeInside = (node) => { try { return inside(FS.getPath(node)); } catch { return false; } };
  const deny = () => { throw new FS.ErrnoError(EROFS); };
  const permissions = FS.nodePermissions;
  FS.nodePermissions = (node, perms) =>
    (readOnly && perms.includes('w') && nodeInside(node) ? EROFS : permissions(node, perms));
  // changes that do not ask for permission: chmod, truncate, attributes, times
  for (const name of ['doChmod', 'doTruncate', 'doSetAttr']) {
    const f = FS[name];
    if (f) FS[name] = (...args) => {
      const node = args.find((a) => a && typeof a === 'object' && 'mode' in a);
      if (readOnly && node && nodeInside(node)) deny();
      return f(...args);
    };
  }
  const utime = FS.utime;
  FS.utime = (path, ...rest) => {
    if (readOnly && typeof path === 'string' && inside(path)) deny();
    return utime(path, ...rest);
  };
}

// ---- file synchronisation between the virtual file system and Pyodide's

function clearDir(FS, dir) {
  if (!FS.analyzePath(dir).exists) return;
  for (const name of FS.readdir(dir)) {
    if (name === '.' || name === '..') continue;
    const p = dir + '/' + name;
    if (FS.isDir(FS.stat(p).mode)) { clearDir(FS, p); FS.rmdir(p); }
    else FS.unlink(p);
  }
}

function collect(FS, dir, files, dirs) {
  if (!FS.analyzePath(dir).exists) return;
  dirs.push(dir);
  for (const name of FS.readdir(dir)) {
    if (name === '.' || name === '..') continue;
    const p = dir + '/' + name;
    if (FS.isDir(FS.stat(p).mode)) collect(FS, p, files, dirs);
    else files.push([p, FS.readFile(p)]);
  }
}

onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    ctrl = new Int32Array(m.ctrl);
    data = new Uint8Array(m.data);
    interruptBuf = new Uint8Array(m.interrupt);
    const py = await ready;
    py.setInterruptBuffer(interruptBuf);
    return;
  }
  if (m.type !== 'run') return;

  let py;
  try { py = await ready; } catch { return; }
  const FS = py.FS;

  let synced = true;
  readOnly = false;
  try {
    FS.chdir('/'); // a directory in use cannot be removed
    if (m.readOnly) readOnlyRoots = m.readOnly;
    // what the previous run had (e.g. a folder unmounted since) goes away too
    for (const root of new Set([...(m.roots ?? ['/home', '/tmp', '/var']), ...previousRoots])) { clearDir(FS, root); }
    previousRoots = m.roots ?? [];
    for (const root of previousRoots) FS.mkdirTree(root);
    for (const d of m.dirs) FS.mkdirTree(d);
    for (const [p, bytes] of m.files) {
      FS.mkdirTree(p.slice(0, p.lastIndexOf('/')) || '/');
      FS.writeFile(p, bytes);
    }
    FS.mkdirTree(m.cwd);
  } catch (err) {
    synced = false;
    post({ type: 'err', data: `python: could not copy your files: ${err.message || err.name || err}\n` });
  } finally {
    readOnly = true;
  }

  let code;
  let run;
  try {
    run = py.globals.get('_webterm_run');
    code = run(m.mode, m.target, m.argv, m.cwd, m.env);
  } catch (err) {
    post({ type: 'err', data: String(err?.message || err) + '\n' });
    code = 1;
  } finally {
    run?.destroy();
  }

  // Send the files back, so that what the program wrote is saved.
  // (Never after a failed copy: missing files would be taken as deleted.)
  const files = [], dirs = [];
  try {
    if (synced) for (const root of m.back ?? ['/home', '/tmp']) collect(FS, root, files, dirs);
  } catch (err) {
    synced = false;
  }
  post(synced ? { type: 'exit', code, files, dirs } : { type: 'exit', code });
};
