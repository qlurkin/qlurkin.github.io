// Runs CPython (compiled to WebAssembly by the Pyodide project) in a Web Worker.
// To update Python, change this version (see "Updating Python" in the README).
const PYODIDE_VERSION = '314.0.8';
const INDEX_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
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
import sys, os, io, gc, traceback, importlib, warnings, code as _code

def _webterm_terminal_size(fd=1):
    # os.get_terminal_size() (used by shutil.get_terminal_size()) asks the page
    import webterm, json
    return os.terminal_size(json.loads(webterm.terminal_size()))
os.get_terminal_size = _webterm_terminal_size

import time as _time
_webterm_sleep = _time.sleep
def _webterm_sliced_sleep(secs):
    # A long time.sleep() would not notice Ctrl+C: sleep in short slices,
    # Python checks for Ctrl+C between them (KeyboardInterrupt).
    if secs < 0:
        raise ValueError('sleep length must be non-negative')
    end = _time.monotonic() + secs
    while (left := end - _time.monotonic()) > 0:
        _webterm_sleep(min(left, 0.05))
_webterm_sliced_sleep.__doc__ = _webterm_sleep.__doc__
_time.sleep = _webterm_sliced_sleep

# libraries of the simulated computer (pure Python modules, like stge)
sys.path.append('/usr/lib/python3')

# matplotlib 3.10 warns about its own code when it draws text (backend_agg calls
# its renderer with float coordinates): not the student's business.
warnings.filterwarnings('ignore', message=r'The [xy] parameter as float was deprecated')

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

def _webterm_close_files():
    # When a program ends, Linux closes the files it left open, and what was
    # still in their buffers gets written. This interpreter stays alive for the
    # next run, so do it here: the user's files only (not Python's, in /lib,
    # nor the terminal's <stdin>...). Text layers first, then their buffers,
    # then the raw files: closing a raw file first would lose the buffer.
    files = [o for o in gc.get_objects() if isinstance(o, io.IOBase)
             and isinstance(getattr(o, 'name', None), str)
             and not o.name.startswith(('<', '/lib/', '/dev/'))]
    for layer in (io.TextIOBase, io.BufferedIOBase, io.RawIOBase):
        for o in files:
            try:
                if isinstance(o, layer) and not o.closed:
                    o.close()
            except Exception:
                pass

_webterm = {}

def _webterm_exit_status(e):
    c = e.code
    if c is None:
        return 0
    if isinstance(c, int):
        return c & 0xff
    print(c, file=sys.stderr)
    return 1

def _webterm_guard(fn):
    # Run fn() like a program: its exit status, and a traceback if it fails.
    try:
        fn()
        return 0
    except SystemExit as e:
        return _webterm_exit_status(e)
    except BaseException as e:
        if type(e).__name__ == 'Terminator' and type(e).__module__ == 'turtle':
            print('turtle: the window was closed, the program stops', file=sys.stderr)
            return 1
        tb = e.__traceback__.tb_next.tb_next if e.__traceback__ and e.__traceback__.tb_next else None  # hide this file
        if sys.excepthook is not sys.__excepthook__:
            # the program installed its own handler (e.g. to restore the terminal first)
            try:
                sys.excepthook(type(e), e, tb)
            except BaseException:
                traceback.print_exc()
            return 130 if isinstance(e, KeyboardInterrupt) else 1
        if isinstance(e, KeyboardInterrupt):
            # Ctrl+C: only the lines of the program, not those of Python's modules it was in
            frames = [f for f in traceback.extract_tb(tb) if not f.filename.startswith('/lib/') and f.filename != '<exec>']
            if frames:
                print('Traceback (most recent call last):', file=sys.stderr)
                print(''.join(traceback.format_list(frames)), end='', file=sys.stderr)
            print('KeyboardInterrupt', file=sys.stderr)
            return 130
        traceback.print_exception(type(e), e, tb)
        return 1

def _webterm_begin(mode, target, argv, cwd, env, cols, rows, tty, dpr):
    _webterm_reopen_streams()
    os.environ.clear()
    os.environ.update(env.to_py())
    os.environ.setdefault('MPLBACKEND', 'module://webterm_mpl')  # plt.show() opens a window
    sys._webterm_term = (int(cols), int(rows), bool(tty))
    sys._webterm_dpr = min(float(dpr), 3.0)  # images sharp on high-resolution screens
    try:
        os.chdir(cwd)
    except OSError:
        pass
    sys.argv = list(argv)
    importlib.invalidate_caches()  # files may have changed since the last run
    _webterm['g'] = {'__name__': '__main__'}
    _webterm['path'] = list(sys.path)
    if mode == 'file':
        _webterm['g']['__file__'] = target
        sys.path.insert(0, os.path.dirname(target))
    else:
        sys.path.insert(0, '')

def _webterm_source(mode, target):
    if mode == 'file':
        with open(target, encoding='utf-8') as f:
            return f.read()
    return target

def _webterm_imports(mode, target):
    # What the program imports, and what its own modules (files next to it)
    # import: the page then downloads the packages needed (numpy...).
    from pyodide.code import find_imports
    try:
        todo = [_webterm_source(mode, target)]
    except Exception:
        return ''
    names, seen = set(), set()
    while todo and len(seen) < 100:
        try:
            found = find_imports(todo.pop())
        except Exception:
            continue
        for name in found:
            if name in names:
                continue
            names.add(name)
            for d in {sys.path[0] or '.', '.'}:
                base = os.path.join(d, name)
                for p in (base + '.py', os.path.join(base, '__init__.py')):
                    if p not in seen and os.path.isfile(p):
                        seen.add(p)
                        try:
                            with open(p, encoding='utf-8') as f:
                                todo.append(f.read())
                        except Exception:
                            pass
    return '\\n'.join('import ' + n for n in sorted(names))

def _webterm_exec(mode, target):
    def run():
        src = _webterm_source(mode, target)
        exec(compile(src, target if mode == 'file' else '<string>', 'exec'), _webterm['g'])
    return _webterm_guard(run)

# The interactive interpreter, one line at a time, so that the page can
# download a package between two lines (import numpy).
def _webterm_repl_start():
    con = _webterm['con'] = _code.InteractiveConsole(_webterm['g'])
    _webterm['more'] = False
    con.write('Python %s (WebAssembly, Pyodide)\\nType "help", "copyright", "credits" or "license" for more information.\\n'
              % sys.version.split()[0])

def _webterm_repl_read():
    # a line from the keyboard, or None at the end (Ctrl+D)
    con = _webterm['con']
    try:
        return input(getattr(sys, 'ps2', '... ') if _webterm['more'] else getattr(sys, 'ps1', '>>> '))
    except EOFError:
        con.write('\\n')
        return None
    except KeyboardInterrupt:
        con.write('\\nKeyboardInterrupt\\n')
        con.resetbuffer()
        _webterm['more'] = False
        return ''

def _webterm_repl_push(line):
    # run a line; returns the exit status if it called exit()
    try:
        _webterm['more'] = _webterm['con'].push(line)
        return None
    except SystemExit as e:
        return _webterm_exit_status(e)

def _webterm_end():
    # what Python does when a program exits: functions registered with atexit
    import atexit
    try:
        atexit._run_exitfuncs()
    except BaseException:
        pass
    atexit._clear()
    sys.excepthook = sys.__excepthook__
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    _webterm_close_files()
    turtle = sys.modules.get('turtle')
    if turtle and hasattr(turtle, '_webterm_reset'):
        turtle._webterm_reset()  # the next program starts with a new screen
    plt = sys.modules.get('matplotlib.pyplot')
    if plt:
        try:
            plt.close('all')  # figures not shown are not kept for the next program
        except Exception:
            pass
    sys.path[:] = _webterm.get('path', sys.path)
    _webterm.clear()
    # forget the user's own modules (all but Python's, in /lib) so edited files are reloaded next time
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, '__file__', None) or ''
        if f.startswith('/') and not f.startswith('/lib/'):
            del sys.modules[name]
`;

const ready = (async () => {
  const { loadPyodide } = await import(`${INDEX_URL}pyodide.mjs`);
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
  // what Python programs can ask the page: import webterm (used by webterm_mpl.py)
  py.registerJsModule('webterm', {
    /** Show an image (a data: URL) in a window over the terminal. */
    show_image: (title, src, width, height, key) => post({ type: 'image', title, src, width, height, key }),
    /** turtle.py: a drawing command (JSON), and one to wait for (answered when drawn). */
    turtle_post: (json) => post({ type: 'turtle', data: json }),
    turtle_call: (json) => JSON.stringify(call('turtle', { data: json })[0]),
    /** Raw keyboard (for games): every key press is kept for read_keys(), nothing is echoed. */
    raw_mode: (on) => { call('page', { what: 'raw', on: !!on }); },
    /** The keys pressed since the last call (raw mode), as the terminal sends them: '\x1b[A' is Up. */
    read_keys: () => call('page', { what: 'keys' })[0].keys,
    /** The size of the terminal now: '[columns, rows]'. */
    terminal_size: () => JSON.stringify(call('page', { what: 'size' })[0]),
  });
  py.runPython(RUNNER);
  // our modules: the matplotlib backend (figures in windows) and turtle
  const site = py.runPython("import sysconfig; sysconfig.get_paths()['purelib']");
  for (const name of ['webterm_mpl.py', 'turtle.py']) {
    py.FS.writeFile(`${site}/${name}`, await (await fetch(new URL(`./${name}`, import.meta.url))).text());
  }
  return py;
})();

ready.then(
  () => post({ type: 'ready' }),
  (e) => post({ type: 'failed', error: String(e?.message || e) }),
);

// ---- WEBTERM_FS: the page's file system, seen from Python
//
// Emscripten (which compiled Python to WebAssembly) lets JavaScript define new
// kinds of file systems and mount them, like Linux does. WEBTERM_FS answers
// Python's file operations by asking the page (a "system call": see call()),
// so Python works on the real files of the simulated computer: nothing is
// copied in advance, and the page applies its rules (read-only /var,
// protected files). A file's content is fetched when it is opened, kept in
// the worker while it is open, and sent back when it is closed.
// Emscripten's own MEMFS (in pyodide.asm.mjs) is the model followed here.

let FS = null;
let cctrl, cdata;
const dec = new TextDecoder();
const dirty = new Set(); // files written to but not sent to the page yet
let mounted = [];        // where WEBTERM_FS is mounted for the current run

/** A system call: ask the page and sleep until it answers. Returns [value, bytes]. */
function call(name, args, bytes) {
  const parts = [];
  let msg = { type: 'call', call: name, args, bytes };
  for (;;) {
    Atomics.store(cctrl, 0, 0);
    post(msg);
    Atomics.wait(cctrl, 0, 0);
    const n = Atomics.load(cctrl, 1);
    parts.push(cdata.slice(0, n & 0x3fffffff));
    if (!(n & 0x40000000)) break;
    msg = { type: 'more' }; // a big answer comes in several parts
  }
  let all = parts[0];
  if (parts.length > 1) {
    all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
  }
  const jl = new DataView(all.buffer, all.byteOffset).getUint32(0, true);
  return [JSON.parse(dec.decode(all.subarray(4, 4 + jl))), all.subarray(4 + jl)];
}

// Emscripten's error numbers are WASI's, which the page answers with
const EINVAL = 28, ENODEV = 43, EPERM = 63;
const S_IFDIR = 0o040000, S_IFREG = 0o100000;
const fail = (errno) => { throw new FS.ErrnoError(errno); };
/** A system call that throws the error the page answered (Python sees an OSError). */
function ask(name, args, bytes) {
  const r = call(name, args, bytes);
  if (r[0]?.errno) fail(r[0].errno);
  return r;
}
const pathOf = (node) => FS.getPath(node);
const childPath = (parent, name) => { const p = pathOf(parent); return p === '/' ? '/' + name : p + '/' + name; };

/** Fetch the content of a file (`write`: the page checks that it may change). */
function load(node, write) {
  if (node.contents && (!write || node.writeOk)) return;
  const [info, bytes] = ask('open', { path: pathOf(node), write });
  if (write) node.writeOk = true;
  if (dirty.has(node)) return; // what Python wrote is newer
  node.contents = bytes.slice();
  node.usedBytes = bytes.length;
  node.info = { size: info.size, mtime: info.mtime };
}

/** Send what Python wrote in a file to the page. */
function flush(node) {
  if (!dirty.has(node)) return;
  dirty.delete(node);
  if (node.deleted) return;
  ask('write', { path: pathOf(node) }, node.contents.slice(0, node.usedBytes));
  node.info.size = node.usedBytes;
}

function reserve(node, size) {
  if (node.contents.length >= size) return;
  const bigger = new Uint8Array(Math.max(size, node.contents.length * 2, 256));
  bigger.set(node.contents.subarray(0, node.usedBytes));
  node.contents = bigger;
}

const WEBTERM_FS = {
  mount(mount) {
    const [info] = call('stat', { path: mount.mountpoint });
    return WEBTERM_FS.createNode(null, '/', info.errno ? { type: 'dir' } : info);
  },

  createNode(parent, name, info) {
    const dir = info.type === 'dir';
    const node = FS.createNode(parent, name, (dir ? S_IFDIR : S_IFREG) | ((info.mode ?? (dir ? 0o755 : 0o644)) & 0o777), 0);
    node.node_ops = WEBTERM_FS.node_ops;
    node.stream_ops = WEBTERM_FS.stream_ops;
    node.info = { size: info.size ?? 0, mtime: info.mtime || Date.now() };
    node.contents = null; // the bytes of a file, once opened
    node.usedBytes = 0;
    return node;
  },

  node_ops: {
    getattr(node) {
      const size = FS.isDir(node.mode) ? 4096 : node.contents ? node.usedBytes : node.info.size;
      const t = new Date(node.info.mtime);
      return { dev: 1, ino: node.id, mode: node.mode, nlink: 1, uid: 0, gid: 0, rdev: 0, size,
        atime: t, mtime: t, ctime: t, blksize: 4096, blocks: Math.ceil(size / 4096) };
    },
    setattr(node, attr) {
      if (attr.mode != null) {
        // open() of a new file sets its mode just after creating it: the page chose already
        if (node.created) node.created = false;
        else {
          ask('chmod', { path: pathOf(node), mode: attr.mode & 0o777 });
          node.mode = (node.mode & ~0o777) | (attr.mode & 0o777);
        }
      }
      if (attr.mtime != null) node.info.mtime = +attr.mtime;
      if (attr.size !== undefined && FS.isFile(node.mode)) {
        if (attr.size === 0 && !dirty.has(node)) {
          // open(..., 'w'): the page empties the file (and refuses if it may not)
          ask('open', { path: pathOf(node), write: true, trunc: true });
          node.contents = new Uint8Array(0);
          node.usedBytes = 0;
          node.writeOk = true;
          node.info.size = 0;
          return;
        }
        load(node, true);
        reserve(node, attr.size);
        node.contents.fill(0, Math.min(attr.size, node.usedBytes), attr.size);
        node.usedBytes = attr.size;
        dirty.add(node);
      }
    },
    lookup(parent, name) {
      const [info] = call('stat', { path: childPath(parent, name) });
      if (info.errno) fail(info.errno);
      return WEBTERM_FS.createNode(parent, name, info);
    },
    mknod(parent, name, mode) {
      const path = childPath(parent, name);
      if (FS.isDir(mode)) {
        ask('mkdir', { path });
        return WEBTERM_FS.createNode(parent, name, { type: 'dir' });
      }
      if (!FS.isFile(mode)) fail(EPERM); // no devices, fifos...
      const [info] = ask('open', { path, create: true, excl: true, write: true });
      const node = WEBTERM_FS.createNode(parent, name, info);
      node.contents = new Uint8Array(0);
      node.writeOk = true;
      node.created = true;
      return node;
    },
    rename(node, newDir, newName) {
      let old = null;
      try { old = FS.lookupNode(newDir, newName); } catch { /* no file there */ }
      ask('rename', { from: pathOf(node), to: childPath(newDir, newName) });
      if (old) { FS.hashRemoveNode(old); old.deleted = true; dirty.delete(old); }
      node.name = newName; // Emscripten then sets node.parent = newDir
    },
    unlink(parent, name) {
      const node = FS.lookupNode(parent, name);
      ask('unlink', { path: childPath(parent, name) });
      node.deleted = true; // still open somewhere: its content must not come back
      dirty.delete(node);
    },
    rmdir(parent, name) {
      ask('rmdir', { path: childPath(parent, name) });
    },
    readdir(node) {
      const [r] = ask('readdir', { path: pathOf(node) });
      return ['.', '..', ...r.entries.map((e) => e[0])];
    },
    symlink() { fail(EPERM); },
    readlink() { fail(EINVAL); },
  },

  stream_ops: {
    open(stream) {
      if (FS.isFile(stream.node.mode)) load(stream.node, (stream.flags & 3) !== 0); // 3: O_WRONLY | O_RDWR
    },
    close(stream) { flush(stream.node); },
    fsync(stream) { flush(stream.node); },
    read(stream, buffer, offset, length, position) {
      const node = stream.node;
      load(node, false);
      if (position >= node.usedBytes) return 0;
      const size = Math.min(node.usedBytes - position, length);
      buffer.set(node.contents.subarray(position, position + size), offset);
      return size;
    },
    write(stream, buffer, offset, length, position) {
      if (!length) return 0;
      const node = stream.node;
      load(node, true);
      reserve(node, position + length);
      node.contents.set(buffer.subarray(offset, offset + length), position);
      node.usedBytes = Math.max(node.usedBytes, position + length);
      node.info.mtime = Date.now();
      dirty.add(node);
      return length;
    },
    llseek(stream, offset, whence) {
      let position = offset;
      if (whence === 1) position += stream.position;
      else if (whence === 2 && FS.isFile(stream.node.mode)) {
        position += stream.node.contents ? stream.node.usedBytes : stream.node.info.size;
      }
      if (position < 0) fail(EINVAL);
      return position;
    },
    mmap() { fail(ENODEV); },
  },
};

// ---- packages (numpy, scipy, sympy, matplotlib...)
//
// Pyodide has hundreds of packages compiled to WebAssembly, downloaded from
// the CDN when needed. Python's import cannot wait for a download, so the
// imports of a program are looked for before it runs (see _webterm_imports),
// and those of each line typed in the interactive interpreter.

async function loadPackages(py, source) {
  let shown = false;
  try {
    await py.loadPackagesFromImports(source, {
      messageCallback: (msg) => {
        if (!msg.startsWith('Loading ')) return;
        post({ type: 'status', data: `${msg} (downloading, the first time)…` });
        shown = true;
      },
      errorCallback: (msg) => post({ type: 'err', data: `python: ${msg}\n` }),
    });
  } catch (err) {
    post({ type: 'err', data: `python: could not download a package: ${err.message || err}\n` });
  }
  if (shown) post({ type: 'status', data: '' });
}

/** Mount WEBTERM_FS again on each directory: what Emscripten remembers from the last run is forgotten. */
function mountAll(roots) {
  FS.chdir('/'); // a directory in use cannot be unmounted
  for (const p of mounted) { try { FS.unmount(p); } catch { /* already gone */ } }
  mounted = [];
  dirty.clear();
  for (const p of roots) {
    try {
      if (!FS.analyzePath(p).exists) FS.mkdirTree(p);
      FS.mount(WEBTERM_FS, {}, p);
      mounted.push(p);
    } catch (err) {
      post({ type: 'err', data: `python: cannot show ${p}: ${err.message || err}\n` });
    }
  }
}

onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    ctrl = new Int32Array(m.ctrl);
    data = new Uint8Array(m.data);
    interruptBuf = new Uint8Array(m.interrupt);
    cctrl = new Int32Array(m.callCtrl);
    cdata = new Uint8Array(m.callData);
    const py = await ready;
    py.setInterruptBuffer(interruptBuf);
    return;
  }
  if (m.type !== 'run') return;

  let py;
  try { py = await ready; } catch { return; }
  FS = py.FS;
  mountAll(m.roots);

  /** Call a function of RUNNER. */
  const callPy = (name, ...args) => {
    const f = py.globals.get(name);
    try { return f(...args); } finally { f.destroy(); }
  };
  const interrupted = () => {
    if (interruptBuf[0] !== 2) return false;
    interruptBuf[0] = 0;
    return true;
  };

  let code;
  try {
    callPy('_webterm_begin', m.mode, m.target, m.argv, m.cwd, m.env, m.term.cols, m.term.rows, m.term.tty, m.term.dpr);
    if (m.mode === 'repl') {
      callPy('_webterm_repl_start');
      for (;;) {
        const line = callPy('_webterm_repl_read');
        if (line == null) { code = 0; break; }
        if (/\b(import|from)\b/.test(line)) await loadPackages(py, line.trim());
        if (interrupted()) { post({ type: 'err', data: 'KeyboardInterrupt\n' }); continue; }
        const status = callPy('_webterm_repl_push', line);
        if (status != null) { code = status; break; }
      }
    } else {
      const imports = callPy('_webterm_imports', m.mode, m.target);
      if (imports) await loadPackages(py, imports);
      code = interrupted() ? 130 : callPy('_webterm_exec', m.mode, m.target);
    }
  } catch (err) {
    post({ type: 'err', data: String(err?.message || err) + '\n' });
    code = 1;
  } finally {
    try { callPy('_webterm_end'); } catch (err) { console.error(err); }
  }
  // files still open at the end: send what was written in them
  for (const node of [...dirty]) {
    try { flush(node); } catch (err) { post({ type: 'err', data: `python: ${pathOf(node)}: could not be saved\n` }); }
  }
  post({ type: 'exit', code });
};
