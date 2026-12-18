// Boot sequence: create the terminal, load the disk image, start the shell.
import { Terminal } from 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.mjs';
import { FitAddon } from 'https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.mjs';
import { VFS, base64ToBytes, bytesToData, dirname } from './vfs.js';
import { Tty } from './tty.js';
import { Kernel, TtyInput, TtyOutput } from './kernel.js';
import { Shell } from './shell.js';
import { Config } from './config.js';
import { setupDrop } from './drop.js';
import * as storage from './storage.js';
import * as hostfs from './hostfs.js';
import { WindowManager } from './wm.js';
import { TurtleHost } from './turtle.js';

// The files are saved in the browser's IndexedDB (see storage.js); the history
// and the user name, which are small, in its localStorage. Both are shared by
// all the pages of a web site, so the keys include the folder of this page:
// two copies of WebTerm on the same site (e.g. /webterm/ and /test/webterm/) do
// not share their files. (At the root of a site the keys are simply "webterm:...".)
const FOLDER = new URL('.', location.href).pathname;
const PREFIX = FOLDER === '/' ? 'webterm:' : `webterm:${FOLDER}:`;
const FS_KEY = PREFIX + 'fs';
const HISTORY_KEY = PREFIX + 'history';
const USER_KEY = PREFIX + 'user';
const MOUNTS_KEY = PREFIX + 'mounts';
const DEFAULT_USER = 'student';   // the disk image has /home/student

// The user name (changed with the chuser command) and the home directory.
let USER = localStorage.getItem(USER_KEY) || DEFAULT_USER;
let HOME = `/home/${USER}`;

// Colors, font and cursor come from ~/.config/webterm.toml (see config.js).
const term = new Terminal({
  convertEol: true,
  scrollback: 5000,
  theme: { background: '#1e1e2e' },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById('terminal'));
fit.fit();
window.addEventListener('resize', () => fit.fit());
term.focus();

// ---------------------------------------------------------------- disk image

/** rootfs.json (built by tools/build.mjs from the rootfs/ folder) -> VFS */
function imageToVfs(image) {
  const vfs = new VFS();
  for (const e of image.entries) {
    if (e.type === 'dir') vfs.mkdir(e.path, { parents: true, mode: e.mode });
    else vfs.writeFile(e.path, e.text ?? base64ToBytes(e.base64), { mode: e.mode, immutable: !!e.immutable, force: true });
  }
  return vfs;
}

const image = await fetch('rootfs.json', { cache: 'no-cache' }).then((r) => r.json());

// IndexedDB, or localStorage if the browser refuses it (some private windows)
const useIdb = await storage.available();
let saved = null;
try {
  saved = useIdb ? await storage.get(FS_KEY) : null;
  // Sessions from before IndexedDB were in localStorage: move them (once).
  saved ??= JSON.parse(localStorage.getItem(FS_KEY));
} catch (e) {
  console.warn('Could not read the saved file system', e);
}

function loadSaved() {
  try {
    if (!saved) return null;
    const vfs = VFS.fromJSON(saved.root);
    // A newer version of the site: update the system files, keep the user's.
    if (saved.version !== image.version) {
      for (const e of image.entries) {
        if (!/^\/(bin|usr|etc|dev|mnt)(\/|$)/.test(e.path)) continue;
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

let vfs = loadSaved() ?? imageToVfs(image);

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
    const r = await fetch('var/index.txt', { cache: 'no-cache' });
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
      const r = await fetch('var/' + p.split('/').map(encodeURIComponent).join('/'), { cache: 'no-cache' });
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

const varMount = await loadVar();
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
  dirty = true;
  saving ??= writeLoop();
}
vfs.onChange(save);
save();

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
  /**
   * Mount a folder of the computer at `target` (default: /mnt/NAME).
   * Returns { path, readonly, copy }, or null if the user cancelled.
   */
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
        const base = '/mnt/' + (handle.name.replace(/[\s/]+/g, '-') || 'folder');
        path = base;
        for (let i = 2; vfs.mounts.has(path) || (vfs.lookup(path) && (vfs.lookup(path).type !== 'dir' || vfs.lookup(path).children.size)); i++) path = `${base}-${i}`;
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
window.addEventListener('focus', refreshHost);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshHost(); });
// closing the page while a change is being written to the computer: ask first
window.addEventListener('beforeunload', (e) => {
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

const wm = new WindowManager({ focusTerminal: () => term.focus() });
const turtle = new TurtleHost(wm); // Python's turtle draws there (see turtle.js)

const config = new Config(vfs, {
  home: HOME,
  apply(settings, theme) {
    term.options.theme = theme;
    term.options.fontSize = settings.font_size;
    term.options.fontFamily = settings.font_family;
    term.options.cursorBlink = settings.cursor_blink;
    term.options.cursorStyle = settings.cursor_style;
    document.documentElement.style.background = theme.background;
    document.body.style.background = theme.background;
    wm.setTheme(theme);
    fit.fit();
  },
});
config.load();
vfs.onChange(() => config.schedule());

// ---------------------------------------------------------------- start

const tty = new Tty(term);
const kernel = new Kernel({
  vfs, tty,
  hooks: {
    host,
    wm,
    turtle,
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
      localStorage.setItem(USER_KEY, name);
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
      vfs.listeners.clear(); // do not save the current files again before the reload
      dirty = false;
      await saving;          // a write in progress must not come back after the removal
      await Promise.all([...hostMounts.values()].map((hm) => hm.flush())); // and the folders of the computer
      if (useIdb) await storage.remove(FS_KEY).catch(() => {});
      if (useIdb) await storage.remove(MOUNTS_KEY).catch(() => {});
      localStorage.removeItem(FS_KEY);
      localStorage.removeItem(HISTORY_KEY);
      localStorage.removeItem(USER_KEY);
      location.reload();
    },
  },
});

let history = [];
try { history = JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { /* ignore */ }

const shell = new Shell(kernel, {
  env: {
    HOME, USER, PATH: '/bin', PWD: HOME,
    SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8',
  },
  cwd: HOME,
  stdin: new TtyInput(tty),
  stdout: new TtyOutput(tty),
  stderr: new TtyOutput(tty),
  history,
  onHistory: (h) => localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(-500))),
  interactive: true,
  prompt: () => config.prompt({ env: shell.env, cwd: shell.cwd, status: shell.status }),
  messages: () => { config.load(); return config.takeMessages(); }, // re-read the configuration if it changed
});

if (vfs.isFile('/etc/motd')) term.write(vfs.readText('/etc/motd'));
for (const e of varMount?.errors ?? []) term.write(`\x1b[33mwarning: could not load ${e}\x1b[0m\r\n`);
for (const m of hostMessages) term.write(`\x1b[2m${m}\x1b[0m\r\n`);
document.getElementById('terminal').addEventListener('click', () => term.focus());
// Files dropped on the terminal are copied into the current directory.
setupDrop({
  element: document.body,
  vfs,
  cwd: () => shell.cwd,
  prettyPath: (p) => (p === HOME || p.startsWith(HOME + '/') ? '~' + p.slice(HOME.length) : p),
});

// When a program uses the mouse (e.g. minesweeper), the right button belongs to it.
document.getElementById('terminal').addEventListener('contextmenu', (e) => {
  if (term.modes.mouseTrackingMode !== 'none') e.preventDefault();
});
shell.repl();

// handy for debugging from the browser console
window.webterm = { term, vfs, kernel, shell, config, wm };
