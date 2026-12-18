// WebTerm as a component: createWebTerm(element, options) boots the simulated
// computer inside `element` and returns an object to control it and to watch
// what the student does. It does not depend on any framework: index.html uses
// it for the full-page terminal (see main.js), and a web site (Solid, React,
// plain HTML...) can embed it (see embed/ and the README).
//
//   const wt = await createWebTerm(document.querySelector('#term'), { storageKey: 'course-1' });
//   wt.on('command', ({ line, status }) => console.log(line, status));
//   wt.fs.isFile('~/hello.py');
//   await wt.waitFor(() => wt.fs.exists('~/projects'));
//   wt.dispose();
import { Terminal } from 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.mjs';
import { FitAddon } from 'https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.mjs';
import { VFS, base64ToBytes, bytesToData, dirname, normalize } from './vfs.js';
import { Tty } from './tty.js';
import { Kernel, TtyInput, TtyOutput, BufferInput, BufferOutput } from './kernel.js';
import { Shell } from './shell.js';
import { Config } from './config.js';
import { setupDrop } from './drop.js';
import * as storage from './storage.js';
import * as hostfs from './hostfs.js';
import { WindowManager } from './wm.js';
import { TurtleHost } from './turtle.js';
import { stopPython } from './runtime.js';

const XTERM_CSS = 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css';
const DEFAULT_USER = 'student';   // the disk image has /home/student
const SYSTEM_DIRS = /^\/(bin|usr|etc|dev|mnt)(\/|$)/; // updated when the site has a new image

/** Add a stylesheet to the page once. */
function addStyle(href) {
  const url = new URL(href, document.baseURI).href;
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => l.href === url)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url;
  if (!url.startsWith(location.origin)) link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
}

/** rootfs.json (built by tools/build.mjs from the rootfs/ folder) -> VFS */
function imageToVfs(image) {
  const vfs = new VFS();
  for (const e of image.entries) {
    if (e.type === 'dir') vfs.mkdir(e.path, { parents: true, mode: e.mode });
    else vfs.writeFile(e.path, e.text ?? base64ToBytes(e.base64), { mode: e.mode, immutable: !!e.immutable, force: true });
  }
  return vfs;
}

/** localStorage that does nothing when the terminal is not saved. */
const noStorage = { getItem: () => null, setItem() {}, removeItem() {} };

/**
 * Boot a WebTerm inside `element`. Resolves once the shell prompt is shown.
 *
 * Options (all optional):
 *  - base: URL of the WebTerm folder (the one with rootfs.json and var/).
 *    Default: the folder above src/, where this file is.
 *  - storageKey: name under which the files, history and user name are saved
 *    in the browser. Terminals with the same key share them. null: nothing is
 *    saved (a fresh computer each time). Default: one per page folder (what the
 *    standalone page has always used).
 *  - user: user name for a new computer (default "student").
 *  - files: { path: text or Uint8Array } written at start (paths can start with ~).
 *    Existing files are kept, unless overwrite: true.
 *  - env: extra environment variables.
 *  - motd: false to hide the welcome message, or a text to show instead.
 *  - var: false to not mount the server's var/ folder at /var.
 *  - autofocus: give the keyboard to the terminal at start (default: standalone).
 *  - standalone: the terminal is the whole page (page background follows the
 *    color scheme, factory-reset reloads the page, window.webterm is set).
 */
export async function createWebTerm(element, options = {}) {
  const {
    base = new URL('../', import.meta.url),
    standalone = false,
    user: defaultUser = DEFAULT_USER,
    files = null,
    overwrite = false,
    env: extraEnv = {},
    motd = true,
    var: withVar = true,
    autofocus = standalone,
  } = options;
  const BASE = new URL(base, location.href);
  if (!BASE.href.endsWith('/')) BASE.href += '/';
  const at = (p) => new URL(p, BASE).href;

  // Saved state. IndexedDB (storage.js) for the files, localStorage for the
  // history and the user name. The default key includes the folder of the
  // page: two copies of WebTerm on one site do not share their files.
  let PREFIX = null;
  if (options.storageKey === undefined) {
    const folder = new URL('.', location.href).pathname;
    PREFIX = folder === '/' ? 'webterm:' : `webterm:${folder}:`;
  } else if (options.storageKey !== null && options.storageKey !== false) {
    PREFIX = `webterm:${options.storageKey}:`;
  }
  const persist = PREFIX !== null;
  const local = persist ? localStorage : noStorage;
  const FS_KEY = PREFIX + 'fs';
  const HISTORY_KEY = PREFIX + 'history';
  const USER_KEY = PREFIX + 'user';
  const MOUNTS_KEY = PREFIX + 'mounts';

  let USER = local.getItem(USER_KEY) || defaultUser;
  let HOME = `/home/${USER}`;

  addStyle(XTERM_CSS);
  addStyle(at('src/webterm.css'));
  element.classList.add('webterm');

  // Everything to undo in dispose().
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  let disposed = false;

  // Colors, font and cursor come from ~/.config/webterm.toml (see config.js).
  const term = new Terminal({
    convertEol: true,
    scrollback: 5000,
    theme: { background: '#1e1e2e' },
    fontFamily: "ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
    fontWeight: 'normal',
    fontWeightBold: 'bold',
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  // xterm.js goes in an inner box: the margins around the text are its
  // position (see webterm.css), the element itself can have any style.
  const screenBox = document.createElement('div');
  screenBox.className = 'webterm-screen';
  element.appendChild(screenBox);
  cleanups.push(() => screenBox.remove());
  term.open(screenBox);
  const refit = () => { if (!disposed && screenBox.clientWidth && screenBox.clientHeight) { try { fit.fit(); } catch { /* hidden */ } } };
  refit();
  let fitFrame = 0;
  const resizer = new ResizeObserver(() => { cancelAnimationFrame(fitFrame); fitFrame = requestAnimationFrame(refit); });
  resizer.observe(element);
  cleanups.push(() => { resizer.disconnect(); cancelAnimationFrame(fitFrame); });
  // the size of a character changes when a web font finishes loading
  if (document.fonts) {
    document.fonts.ready.then(refit);
    listen(document.fonts, 'loadingdone', refit);
  }
  if (autofocus) term.focus();

  // ---------------------------------------------------------------- events

  const handlers = new Map(); // event name -> Set of functions
  function emit(type, value) {
    for (const fn of [...(handlers.get(type) ?? [])]) {
      try { fn(value); } catch (e) { console.error(e); }
    }
  }

  // ---------------------------------------------------------------- disk image

  const image = await fetch(at('rootfs.json'), { cache: 'no-cache' }).then((r) => {
    if (!r.ok) throw new Error(`WebTerm: cannot load ${at('rootfs.json')}: ${r.status}`);
    return r.json();
  });

  // IndexedDB, or localStorage if the browser refuses it (some private windows)
  const useIdb = persist && await storage.available();
  let saved = null;
  if (persist) {
    try {
      saved = useIdb ? await storage.get(FS_KEY) : null;
      // Sessions from before IndexedDB were in localStorage: move them (once).
      saved ??= JSON.parse(localStorage.getItem(FS_KEY));
    } catch (e) {
      console.warn('Could not read the saved file system', e);
    }
  }

  function loadSaved() {
    try {
      if (!saved) return null;
      const vfs = VFS.fromJSON(saved.root);
      // A newer version of the site: update the system files, keep the user's.
      if (saved.version !== image.version) {
        for (const e of image.entries) {
          if (!SYSTEM_DIRS.test(e.path)) continue;
          if (e.type === 'dir') { if (!vfs.isDir(e.path)) vfs.mkdir(e.path, { parents: true, mode: e.mode }); }
          else vfs.writeFile(e.path, e.text ?? base64ToBytes(e.base64), { mode: e.mode, immutable: !!e.immutable, force: true });
        }
      }
      // Sessions saved before ~/.config existed get the default configuration.
      const imageHome = `/home/${DEFAULT_USER}`;
      if (vfs.isDir(HOME) && !vfs.exists(`${HOME}/.config`)) {
        for (const e of image.entries) {
          if (!e.path.startsWith(`${imageHome}/.config`)) continue;
          const path = HOME + e.path.slice(imageHome.length);
          if (e.type === 'dir') vfs.mkdir(path, { parents: true, mode: e.mode });
          else vfs.writeFile(path, e.text ?? base64ToBytes(e.base64), { mode: e.mode });
        }
      }
      return vfs;
    } catch (e) {
      console.warn('Could not restore the saved file system', e);
      return null;
    }
  }

  const vfs = loadSaved() ?? imageToVfs(image);

  /** Make sure the home directory of the current user exists. */
  function ensureHome() {
    if (vfs.isDir(HOME)) return;
    const imageHome = `/home/${DEFAULT_USER}`;
    if (HOME !== imageHome && vfs.isDir(imageHome)) vfs.rename(imageHome, HOME); // fresh image
    else vfs.mkdir(HOME, { parents: true });
  }
  ensureHome();

  // ---------------------------------------------------------------- /var
  // The files of the server's var/ folder, listed in var/index.txt, are
  // downloaded at each start and mounted read-only at /var. They are not saved
  // in the browser, so they do not use its limited storage.

  async function loadVar() {
    let list;
    try {
      const r = await fetch(at('var/index.txt'), { cache: 'no-cache' });
      if (!r.ok) return null;
      list = await r.text();
    } catch {
      return null;
    }
    const tree = new VFS();
    const errors = [];
    const paths = list.split('\n').map((l) => l.trim().replace(/^\/+/, ''))
      .filter((l) => l && !l.startsWith('#') && !l.split('/').includes('..'));
    await Promise.all(paths.map(async (p) => {
      try {
        if (p.endsWith('/')) { tree.mkdir('/' + p.slice(0, -1), { parents: true }); return; }
        const r = await fetch(at('var/' + p.split('/').map(encodeURIComponent).join('/')), { cache: 'no-cache' });
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        const bytes = new Uint8Array(await r.arrayBuffer());
        // scripts (#!) and WebAssembly programs (\0asm) are executable
        const exec = (bytes[0] === 0x23 && bytes[1] === 0x21) ||
          (bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d);
        tree.mkdir(dirname('/' + p), { parents: true });
        tree.writeFile('/' + p, bytesToData(bytes), { mode: exec ? 0o755 : 0o644 });
      } catch (e) {
        errors.push(`/var/${p}: ${e.message}`);
      }
    }));
    return { node: tree.root, errors };
  }

  const varMount = withVar ? await loadVar() : null;
  const mountVar = () => { if (varMount) vfs.mount('/var', varMount.node, 'files from the web server (var/)'); };
  mountVar();

  // Saving: right after a change, the whole file system is written. Only one
  // write runs at a time; changes made meanwhile are saved by the next one.
  let dirty = false;
  let saving = null;   // the running write loop, or null
  let warned = false;
  function diskFull() {
    if (!warned) { warned = true; term.write('\r\n\x1b[33mwarning: the disk is full, changes are no longer saved\x1b[0m\r\n'); }
  }
  async function writeLoop() {
    await null; // let the changes made in the same moment arrive first
    while (dirty) {
      dirty = false;
      try {
        if (useIdb) {
          await storage.set(FS_KEY, { version: image.version, root: vfs.toObject() });
          if (localStorage.getItem(FS_KEY)) localStorage.removeItem(FS_KEY); // moved to IndexedDB
        } else {
          localStorage.setItem(FS_KEY, JSON.stringify({ version: image.version, root: vfs.toJSON() }));
        }
      } catch (e) {
        console.warn(e);
        diskFull();
      }
    }
    saving = null;
  }
  function save() {
    if (!persist) return;
    dirty = true;
    saving ??= writeLoop();
  }
  vfs.onChange(save);

  // ---------------------------------------------------------------- folders of the computer

  // Folders of the real computer mounted with `mount -p` (see hostfs.js). The
  // browser lets a page keep the "handle" of a folder in IndexedDB: after a
  // reload, the folder is mounted again if the permission is still granted,
  // otherwise `mount DIR` asks for it again.
  const hostMounts = new Map(); // path -> HostMount
  let remembered = [];          // [{ path, handle, readonly }], saved in IndexedDB
  try { if (useIdb) remembered = (await storage.get(MOUNTS_KEY)) ?? []; } catch { remembered = []; }
  const rememberMounts = () => { if (useIdb) storage.set(MOUNTS_KEY, remembered).catch((e) => console.warn(e)); };
  const warnHost = (text) => term.write(`\r\n\x1b[33mwarning: ${text}\x1b[0m\r\n`);

  function attach(hm) {
    vfs.mount(hm.path, hm.root, hm.description, { readonly: hm.readonly });
    hostMounts.set(hm.path, hm);
  }

  async function mountHandle(path, handle, readonly) {
    const hm = new hostfs.HostMount({ vfs, path, handle, readonly, warn: warnHost });
    hm.description = `folder "${handle.name}" of your computer`;
    await hm.load();
    attach(hm);
    return hm;
  }

  const host = {
    canWrite: hostfs.canWrite,
    canCopy: hostfs.canCopy,
    /** Remembered folders that are not mounted now. */
    remembered: () => remembered.filter((r) => !hostMounts.has(r.path)).map((r) => ({ path: r.path, name: r.handle.name, readonly: r.readonly })),
    isHost: (path) => hostMounts.has(path),
    /** Throw a MountError if nothing can be mounted at `path`. */
    check(path) {
      if (path === '/') throw new hostfs.MountError('/: cannot mount on the root directory');
      if (vfs.mounts.has(path)) throw new hostfs.MountError(`${path}: something is already mounted there`);
      for (const m of vfs.mounts.keys()) {
        if (path.startsWith(m + '/') || m.startsWith(path + '/')) throw new hostfs.MountError(`${path}: inside or around ${m}, which is mounted`);
      }
      const n = vfs.lookup(path);
      if (n && (n.type !== 'dir' || n.children.size)) throw new hostfs.MountError(`${path}: not an empty directory`);
    },
    /**
     * Mount a folder of the computer at `target` (default: /mnt/NAME).
     * Returns { path, readonly, copy }, or null if the user cancelled.
     */
    async mount({ target = null, readonly = false, pick = true } = {}) {
      const check = (path) => host.check(path);
      if (target) check(target);
      const old = !pick && target && remembered.find((r) => r.path === target);
      if (old && hostfs.canWrite) {
        // mounted before this reload: ask for the permission again
        if (!await hostfs.allowed(old.handle, old.readonly, true)) throw new hostfs.MountError(`${target}: the browser did not allow access to "${old.handle.name}"`);
        await mountHandle(target, old.handle, old.readonly);
        return { path: target, readonly: old.readonly, copy: false };
      }
      if (hostfs.canWrite) {
        const handle = await hostfs.pickFolder({ readonly, startIn: remembered[remembered.length - 1]?.handle });
        if (!handle) return null;
        let path = target;
        if (!path) {
          // /mnt/NAME, or /mnt/NAME-2... if that is taken
          const name = '/mnt/' + (handle.name.replace(/[\s/]+/g, '-') || 'folder');
          path = name;
          for (let i = 2; vfs.mounts.has(path) || (vfs.lookup(path) && (vfs.lookup(path).type !== 'dir' || vfs.lookup(path).children.size)); i++) path = `${name}-${i}`;
        }
        check(path);
        await mountHandle(path, handle, readonly);
        remembered = [...remembered.filter((r) => r.path !== path), { path, handle, readonly }];
        rememberMounts();
        return { path, readonly, copy: false };
      }
      if (hostfs.canCopy) {
        const copy = await hostfs.copyFolder();
        if (!copy) return null;
        const path = target ?? '/mnt/' + (copy.name.replace(/[\s/]+/g, '-') || 'folder');
        check(path);
        const hm = new hostfs.HostMount({ vfs, path, handle: null, readonly: true, warn: warnHost });
        hm.root = copy.node;
        hm.description = `copy of the folder "${copy.name}" of your computer`;
        attach(hm);
        return { path, readonly: true, copy: true };
      }
      throw new hostfs.MountError('this browser cannot open the folders of your computer');
    },
    /** Unmount (and forget) a folder of the computer. Returns false if `path` is not one. */
    async unmount(path) {
      const known = remembered.some((r) => r.path === path);
      if (known) { remembered = remembered.filter((r) => r.path !== path); rememberMounts(); }
      const hm = hostMounts.get(path);
      if (!hm) return known;
      await hm.flush(); // the last changes are written first
      hostMounts.delete(path);
      vfs.unmount(path);
      return true;
    },
  };

  vfs.onChange(() => { for (const hm of hostMounts.values()) hm.changed(); });
  // back to the page: read what was changed on the computer meanwhile
  const refreshHost = () => { for (const hm of hostMounts.values()) hm.refresh(); };
  listen(window, 'focus', refreshHost);
  listen(document, 'visibilitychange', () => { if (document.visibilityState === 'visible') refreshHost(); });
  // closing the page while a change is being written to the computer: ask first
  listen(window, 'beforeunload', (e) => {
    if ([...hostMounts.values()].some((hm) => hm.busy)) e.preventDefault();
  });

  const hostMessages = [];
  for (const r of remembered) {
    try {
      if (!hostfs.canWrite || !await hostfs.allowed(r.handle, r.readonly, false)) {
        hostMessages.push(`${r.path}: type "mount ${r.path}" to open your folder "${r.handle.name}" again`);
        continue;
      }
      await mountHandle(r.path, r.handle, r.readonly);
    } catch (e) {
      hostMessages.push(`${r.path}: could not open your folder "${r.handle?.name}" again: ${e.message || e}`);
    }
  }

  // ---------------------------------------------------------------- configuration

  const wm = new WindowManager({ focusTerminal: () => term.focus(), parent: element });
  const turtle = new TurtleHost(wm); // Python's turtle draws there (see turtle.js)

  const config = new Config(vfs, {
    home: HOME,
    apply(settings, theme) {
      term.options.theme = theme;
      term.options.fontSize = settings.font_size;
      term.options.fontFamily = settings.font_family;
      term.options.cursorBlink = settings.cursor_blink;
      term.options.cursorStyle = settings.cursor_style;
      element.style.background = theme.background;
      if (standalone) {
        document.documentElement.style.background = theme.background;
        document.body.style.background = theme.background;
      }
      wm.setTheme(theme);
      refit();
    },
  });
  config.load();
  vfs.onChange(() => config.schedule());
  cleanups.push(() => clearTimeout(config.timer));

  // ---------------------------------------------------------------- start

  /** Write the files given in the options (or to api.fs.writeFiles). */
  function writeFiles(map, { overwrite: replace = false } = {}) {
    for (const [p, data] of Object.entries(map ?? {})) {
      const path = abs(p);
      if (!replace && vfs.exists(path)) continue;
      vfs.mkdir(dirname(path), { parents: true });
      vfs.writeFile(path, data);
    }
  }

  function freshShellState() {
    shell.env = {
      HOME, USER, PATH: '/bin', PWD: HOME,
      SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', ...extraEnv,
    };
    shell.cwd = HOME;
  }

  function welcome() {
    if (motd === true && vfs.isFile('/etc/motd')) term.write(vfs.readText('/etc/motd'));
    else if (typeof motd === 'string') term.write(motd.replace(/\r?\n/g, '\r\n'));
  }

  const tty = new Tty(term);
  tty.onWrite = (s) => { if (handlers.get('output')?.size) emit('output', s); };
  const kernel = new Kernel({
    vfs, tty,
    hooks: {
      host,
      wm,
      turtle,
      onExec: (e) => emit('exec', e),
      resetFs() {
        const fresh = imageToVfs(image);
        vfs.root = fresh.root;
        ensureHome(); // the user keeps their name: /home/student becomes their home again
        mountVar();
        for (const hm of hostMounts.values()) attach(hm); // the folders of the computer stay
        vfs.changed();
        shell.cwd = HOME; shell.env.PWD = HOME;
      },
      renameUser(name) {
        const oldHome = HOME;
        const newHome = `/home/${name}`;
        if (vfs.isDir(oldHome)) vfs.rename(oldHome, newHome);
        else vfs.mkdir(newHome, { parents: true });
        USER = name;
        HOME = newHome;
        local.setItem(USER_KEY, name);
        // update the shell: variables and directories inside the old home
        const move = (p) => (p === oldHome || p?.startsWith(oldHome + '/') ? newHome + p.slice(oldHome.length) : p);
        shell.env.USER = name;
        shell.env.HOME = newHome;
        shell.cwd = move(shell.cwd);
        shell.env.PWD = shell.cwd;
        if (shell.env.OLDPWD) shell.env.OLDPWD = move(shell.env.OLDPWD);
        shell.env.PATH = (shell.env.PATH || '').split(':').map(move).join(':');
        config.home = newHome;
        config.load();
      },
      async factoryReset() {
        // Forget everything saved in this browser and restart the computer.
        const listeners = [...vfs.listeners];
        vfs.listeners.clear(); // do not save the current files again before the reset
        dirty = false;
        await saving;          // a write in progress must not come back after the removal
        await Promise.all([...hostMounts.values()].map((hm) => hm.flush())); // and the folders of the computer
        if (useIdb) await storage.remove(FS_KEY).catch(() => {});
        if (useIdb) await storage.remove(MOUNTS_KEY).catch(() => {});
        local.removeItem(FS_KEY);
        local.removeItem(HISTORY_KEY);
        local.removeItem(USER_KEY);
        if (standalone) { location.reload(); return new Promise(() => {}); }
        // Embedded: restart in place, without reloading the page that contains us.
        for (const path of [...hostMounts.keys()]) { hostMounts.delete(path); vfs.unmount(path); }
        remembered = [];
        vfs.root = imageToVfs(image).root;
        USER = defaultUser;
        HOME = `/home/${USER}`;
        ensureHome();
        mountVar();
        writeFiles(files);
        for (const fn of listeners) vfs.listeners.add(fn);
        shell.clearHistory();
        freshShellState();
        config.home = HOME;
        config.load();
        term.reset();
        welcome();
        vfs.changed();
        emit('reset', { factory: true });
      },
    },
  });

  // Paths given to the API: relative to the shell's directory, ~ is the home.
  const abs = (p) => {
    p = String(p);
    if (p === '~' || p.startsWith('~/')) p = HOME + p.slice(1);
    return normalize(p, shell?.cwd ?? HOME);
  };

  let history = [];
  try { history = JSON.parse(local.getItem(HISTORY_KEY)) || []; } catch { /* ignore */ }

  let lastCwd = HOME;
  const shell = new Shell(kernel, {
    env: {},
    cwd: HOME,
    stdin: new TtyInput(tty),
    stdout: new TtyOutput(tty),
    stderr: new TtyOutput(tty),
    history,
    onHistory: (h) => local.setItem(HISTORY_KEY, JSON.stringify(h.slice(-500))),
    interactive: true,
    prompt: () => config.prompt({ env: shell.env, cwd: shell.cwd, status: shell.status }),
    messages: () => { config.load(); return config.takeMessages(); }, // re-read the configuration if it changed
    onCommand: (c) => {
      emit('command', c);
      if (shell.cwd !== lastCwd) { lastCwd = shell.cwd; emit('cwd', shell.cwd); }
    },
  });
  freshShellState();
  writeFiles(files, { overwrite });
  save();

  welcome();
  for (const e of varMount?.errors ?? []) term.write(`\x1b[33mwarning: could not load ${e}\x1b[0m\r\n`);
  for (const m of hostMessages) term.write(`\x1b[2m${m}\x1b[0m\r\n`);
  listen(element, 'click', (e) => { if (!wm.layer.contains(e.target)) term.focus(); });
  // Files dropped on the terminal are copied into the current directory.
  cleanups.push(setupDrop({
    element,
    vfs,
    cwd: () => shell.cwd,
    prettyPath: (p) => (p === HOME || p.startsWith(HOME + '/') ? '~' + p.slice(HOME.length) : p),
    onCopied: (report) => emit('drop', report),
  }));
  // When a program uses the mouse (e.g. minesweeper), the right button belongs to it.
  listen(element, 'contextmenu', (e) => {
    if (term.modes.mouseTrackingMode !== 'none') e.preventDefault();
  });

  vfs.onChange(() => emit('change'));
  shell.repl().catch((e) => { if (!disposed) console.error(e); });

  // ---------------------------------------------------------------- the API

  const fsApi = {
    /** Absolute path of `p` (relative to the shell's directory, ~ allowed). */
    resolve: abs,
    exists: (p) => vfs.exists(abs(p)),
    isFile: (p) => vfs.isFile(abs(p)),
    isDir: (p) => vfs.isDir(abs(p)),
    /** { type: 'file'|'dir', size, mode, mtime, ... } (throws if missing) */
    stat: (p) => vfs.stat(abs(p)),
    /** Names in a directory. */
    readdir: (p = '.') => vfs.readdir(abs(p)),
    /** Text of a file (UTF-8). */
    readFile: (p) => vfs.readText(abs(p)),
    /** Text of a file, or null if it does not exist. */
    tryReadFile: (p) => (vfs.isFile(abs(p)) ? vfs.readText(abs(p)) : null),
    readBytes: (p) => { const d = vfs.readFile(abs(p)); return typeof d === 'string' ? new TextEncoder().encode(d) : d; },
    writeFile: (p, data, opts = {}) => { const a = abs(p); vfs.mkdir(dirname(a), { parents: true }); vfs.writeFile(a, data, opts); },
    /** Write several files: { path: content }. Existing files are kept unless overwrite: true. */
    writeFiles: (map, opts) => writeFiles(map, opts),
    mkdir: (p) => vfs.mkdir(abs(p), { parents: true }),
    rm: (p, opts = { recursive: true }) => vfs.rm(abs(p), opts),
    chmod: (p, mode) => vfs.chmod(abs(p), mode),
    /** All the paths under a directory: [{ path, type }] (no mounted folders unless asked). */
    find(p = '.', { mounts = false } = {}) {
      const out = [];
      const walk = (dir) => {
        for (const name of vfs.readdir(dir)) {
          const path = dir === '/' ? `/${name}` : `${dir}/${name}`;
          if (!mounts && vfs.mounts.has(path)) continue;
          const type = vfs.isDir(path) ? 'dir' : 'file';
          out.push({ path, type });
          if (type === 'dir') walk(path);
        }
      };
      const start = abs(p);
      if (vfs.isDir(start)) walk(start);
      return out;
    },
  };

  const api = {
    /** The xterm.js Terminal (for advanced uses). */
    term,
    fs: fsApi,
    /** The shell's current directory. */
    get cwd() { return shell.cwd; },
    /** The shell's environment variables (a copy). */
    get env() { return { ...shell.env }; },
    get user() { return USER; },
    get home() { return HOME; },
    /** Exit status of the last command line. */
    get status() { return shell.status; },
    /** The command lines typed so far (a copy, oldest first). */
    get history() { return [...shell.history]; },
    /** True while a command typed by the student runs (the prompt is not shown). */
    get busy() { return !!shell.running; },

    /**
     * Listen to an event. Returns a function that stops listening.
     *  command  { line, status, cwd, newCwd }  a command line typed by the user has finished
     *  exec     { argv, path, cwd, status, hidden }  any program has finished
     *  change   the file system has changed (any file)
     *  cwd      the shell's directory has changed (after a command)
     *  output   text written to the terminal (escape sequences included)
     *  drop     files dropped on the terminal were copied ({ files, dirs, errors })
     *  reset    factory-reset (or reset()) restored the computer
     */
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      return () => handlers.get(type)?.delete(fn);
    },

    /**
     * Resolve when check() returns something truthy (it is tried now, then after
     * every command, program and file change). Options: timeout (ms), signal (AbortSignal).
     */
    waitFor(check, { timeout = 0, signal = null } = {}) {
      return new Promise((resolve, reject) => {
        const offs = [];
        let timer = 0;
        const done = (fn, v) => { offs.forEach((off) => off()); clearTimeout(timer); fn(v); };
        const test = () => {
          let v;
          try { v = check(api); } catch { v = false; }
          if (v) { done(resolve, v); return true; }
          return false;
        };
        if (test()) return;
        for (const t of ['command', 'exec', 'change', 'reset']) offs.push(api.on(t, test));
        if (timeout) timer = setTimeout(() => done(reject, new Error('waitFor: timeout')), timeout);
        if (signal) {
          const abort = () => done(reject, signal.reason ?? new Error('aborted'));
          if (signal.aborted) abort(); else { signal.addEventListener('abort', abort, { once: true }); offs.push(() => signal.removeEventListener('abort', abort)); }
        }
      });
    },

    /**
     * Run a command line out of sight (not shown, not in the history), for
     * example to test the student's program. Resolves to { status, stdout, stderr }.
     * Its programs are reported by the "exec" event with hidden: true.
     */
    async exec(line, { stdin = '', cwd = shell.cwd, env = {} } = {}) {
      const out = new BufferOutput();
      const err = new BufferOutput();
      const sh = new Shell(kernel, {
        env: { ...shell.env, ...env }, cwd: abs(cwd),
        stdin: new BufferInput(stdin), stdout: out, stderr: err, hidden: true,
      });
      const status = await sh.runScript(String(line));
      return { status, stdout: out.text(), stderr: err.text() };
    },

    /** Type text as if on the keyboard ("\r" is Enter). */
    type(text) { tty.input(String(text)); },
    /** Type a command and press Enter (as if the student did it). */
    run(line) { tty.input(String(line).replace(/\n/g, '\r') + '\r'); },
    /** Stop the running program (Ctrl+C). */
    interrupt() { tty.input('\x03'); },

    /** The text on the screen (all: true for the scrollback too). */
    screen({ all = false } = {}) {
      const buf = term.buffer.active;
      const from = all ? 0 : buf.viewportY;
      const to = all ? buf.length : buf.viewportY + term.rows;
      const lines = [];
      for (let i = from; i < to; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
      while (lines.length && !lines[lines.length - 1]) lines.pop();
      return lines.join('\n');
    },

    /** Put the files back as in a new computer (like resetfs); the user name, history and variables stay. */
    reset() { kernel.hooks.resetFs(); writeFiles(files, { overwrite: true }); emit('reset', { factory: false }); },
    /** Erase everything saved (files, history, user name) and start again (like factory-reset). */
    factoryReset: () => kernel.hooks.factoryReset(),

    focus() { term.focus(); },
    /** Adapt to the size of the element (done automatically when it changes). */
    fit: refit,

    /** Stop everything and remove the terminal from the element. */
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const p of [...kernel.foreground]) { try { p.kill(130); } catch { /* gone */ } }
      stopPython(vfs);
      for (const fn of cleanups.reverse()) { try { fn(); } catch (e) { console.error(e); } }
      wm.dispose();
      handlers.clear();
      term.dispose();
      element.classList.remove('webterm');
      element.style.background = '';
      await saving; // the last changes are saved
      await Promise.all([...hostMounts.values()].map((hm) => hm.flush().catch(() => {})));
    },
    get disposed() { return disposed; },

    // the internals, for debugging from the browser console
    _internals: { vfs, kernel, shell, config, wm, tty },
  };
  // handy for debugging from the browser console
  if (standalone) window.webterm = { api, term, ...api._internals };
  return api;
}
