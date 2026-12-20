// The computer: its files (disk image, saving in the browser, /var, folders of
// the real computer), its user, its command history. Terminals (webterm.js)
// attach to it like TTYs to a Unix machine: in one page, all the terminals
// with the same storageKey use the same Machine, and the browser tabs that
// show it keep their copies in step (BroadcastChannel): a file created in one
// appears at once in the others.
//
// Sync between tabs: every change made through the VFS methods reports the
// path it touched (vfs.onEdit). At the end of the current task the new state
// of those paths is sent to the other tabs, which apply it (vfs.applyEdits).
// Each tab saves the whole file system after each change, so the saved copy
// is the latest one, whichever tab wrote it last.
import { VFS, base64ToBytes, bytesToData, dirname, normalize } from './vfs.js';
import * as storage from './storage.js';
import * as hostfs from './hostfs.js';

const DEFAULT_USER = 'student';   // the disk image has /home/student
const SYSTEM_DIRS = /^\/(bin|usr|etc|dev|mnt)(\/|$)/; // updated when the site has a new image

/** localStorage that does nothing when the computer is not saved. */
const noStorage = { getItem: () => null, setItem() {}, removeItem() {} };

/** rootfs.json (built by tools/build.mjs from the rootfs/ folder) -> VFS */
function imageToVfs(image) {
  const vfs = new VFS();
  for (const e of image.entries) {
    if (e.type === 'dir') vfs.mkdir(e.path, { parents: true, mode: e.mode });
    else vfs.writeFile(e.path, e.text ?? base64ToBytes(e.base64), { mode: e.mode, immutable: !!e.immutable, force: true });
  }
  return vfs;
}

/** The storage prefix of a storageKey option (null: not saved). */
export function storagePrefix(storageKey) {
  if (storageKey === undefined) {
    // one per page folder: two copies of WebTerm on one site do not share their files
    const folder = new URL('.', location.href).pathname;
    return folder === '/' ? 'webterm:' : `webterm:${folder}:`;
  }
  if (storageKey === null || storageKey === false) return null;
  return `webterm:${storageKey}:`;
}

const machines = new Map(); // storage prefix -> Promise<Machine>

/**
 * The Machine of these options: the one already running in this page for the
 * same storageKey, or a new one. Not saved (storageKey null): always a new one.
 */
export function getMachine(options) {
  const prefix = storagePrefix(options.storageKey);
  if (prefix === null) return Machine.boot(options, null);
  if (!machines.has(prefix)) {
    const p = Machine.boot(options, prefix);
    machines.set(prefix, p);
    p.catch(() => machines.delete(prefix));
  }
  return machines.get(prefix);
}

export class Machine {
  static async boot(options, prefix) {
    const m = new Machine(options, prefix);
    await m.start();
    return m;
  }

  constructor(options, prefix) {
    const { base = new URL('../', import.meta.url), standalone = false, user = DEFAULT_USER, var: withVar = true } = options;
    this.base = new URL(base, location.href);
    if (!this.base.href.endsWith('/')) this.base.href += '/';
    this.standalone = standalone;
    this.defaultUser = user;
    this.withVar = withVar;
    this.prefix = prefix;
    this.persist = prefix !== null;
    this.local = this.persist ? localStorage : noStorage;
    this.keys = { fs: prefix + 'fs', history: prefix + 'history', user: prefix + 'user', mounts: prefix + 'mounts' };
    this.user = this.local.getItem(this.keys.user) || user;
    this.terminals = new Set();
    this.listeners = new Set();  // terminals: fn({ type, ... })
    this.cleanups = [];
    this.messages = [];          // shown by the first terminal (problems at start)
    this.id = Math.random().toString(36).slice(2);
  }

  get home() { return `/home/${this.user}`; }
  url(p) { return new URL(p, this.base).href; }

  /** Tell the terminals: { type: 'user' | 'reset' | 'factory' | 'warn', ... } */
  notify(event) {
    for (const fn of [...this.listeners]) {
      try { fn(event); } catch (e) { console.error(e); }
    }
  }
  warn(text) { this.notify({ type: 'warn', text }); }

  // ---------------------------------------------------------------- start

  async start() {
    // Listen to the other tabs first: changes made while this one loads are kept.
    const early = [];
    if (this.persist && 'BroadcastChannel' in globalThis) {
      this.channel = new BroadcastChannel(`webterm-sync:${this.prefix}`);
      this.channel.onmessage = (e) => (this.vfs ? this.receive(e.data) : early.push(e.data));
      this.cleanups.push(() => this.channel.close());
    }

    this.image = await fetch(this.url('rootfs.json'), { cache: 'no-cache' }).then((r) => {
      if (!r.ok) throw new Error(`WebTerm: cannot load ${this.url('rootfs.json')}: ${r.status}`);
      return r.json();
    });

    // IndexedDB, or localStorage if the browser refuses it (some private windows)
    this.useIdb = this.persist && await storage.available();
    let saved = null;
    if (this.persist) {
      try {
        saved = this.useIdb ? await storage.get(this.keys.fs) : null;
        // Sessions from before IndexedDB were in localStorage: move them (once).
        saved ??= JSON.parse(localStorage.getItem(this.keys.fs));
      } catch (e) {
        console.warn('Could not read the saved file system', e);
      }
    }
    this.vfs = this.loadSaved(saved) ?? imageToVfs(this.image);
    this.ensureHome();

    this.varMount = this.withVar ? await this.loadVar() : null;
    this.mountVar();
    for (const e of this.varMount?.errors ?? []) this.messages.push(`\x1b[33mwarning: could not load ${e}\x1b[0m`);

    this.setupSaving();
    await this.setupHost();

    // changes for the other tabs
    this.pending = new Map(); // path -> deep
    this.vfs.onEdit = (path, deep) => {
      if (!this.channel) return;
      if (!this.pending.size) queueMicrotask(() => this.sendEdits());
      this.pending.set(path, this.pending.get(path) || deep);
    };
    for (const msg of early) this.receive(msg);
  }

  loadSaved(saved) {
    try {
      if (!saved) return null;
      const vfs = VFS.fromJSON(saved.root);
      const image = this.image;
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
      if (vfs.isDir(this.home) && !vfs.exists(`${this.home}/.config`)) {
        for (const e of image.entries) {
          if (!e.path.startsWith(`${imageHome}/.config`)) continue;
          const path = this.home + e.path.slice(imageHome.length);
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

  /** Make sure the home directory of the current user exists. */
  ensureHome() {
    const vfs = this.vfs;
    if (vfs.isDir(this.home)) return;
    const imageHome = `/home/${DEFAULT_USER}`;
    if (this.home !== imageHome && vfs.isDir(imageHome)) vfs.rename(imageHome, this.home); // fresh image
    else vfs.mkdir(this.home, { parents: true });
  }

  /** Write files given as { path: content } (paths may start with ~). */
  writeFiles(map, { overwrite = false } = {}) {
    for (const [p, data] of Object.entries(map ?? {})) {
      const path = this.resolve(p);
      if (!overwrite && this.vfs.exists(path)) continue;
      this.vfs.mkdir(dirname(path), { parents: true });
      this.vfs.writeFile(path, data);
    }
  }

  /** ~ is the home directory; relative paths are relative to `cwd`. */
  resolve(p, cwd = this.home) {
    p = String(p);
    if (p === '~' || p.startsWith('~/')) p = this.home + p.slice(1);
    return normalize(p, cwd);
  }

  // ---------------------------------------------------------------- /var
  // The files of the server's var/ folder, listed in var/index.txt, are
  // downloaded at each start and mounted read-only at /var. They are not saved
  // in the browser, so they do not use its limited storage.

  async loadVar() {
    let list;
    try {
      const r = await fetch(this.url('var/index.txt'), { cache: 'no-cache' });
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
        const r = await fetch(this.url('var/' + p.split('/').map(encodeURIComponent).join('/')), { cache: 'no-cache' });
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

  mountVar() {
    if (this.varMount) this.vfs.mount('/var', this.varMount.node, 'files from the web server (var/)');
  }

  // ---------------------------------------------------------------- saving
  // Right after a change, the whole file system is written. Only one write
  // runs at a time; changes made meanwhile are saved by the next one.

  setupSaving() {
    this.dirty = false;
    this.saving = null;
    this.warned = false;
    this.saveListener = () => this.save();
    this.vfs.onChange(this.saveListener);
    this.save();
  }

  save() {
    if (!this.persist) return;
    this.dirty = true;
    this.saving ??= this.writeLoop();
  }

  async writeLoop() {
    await null; // let the changes made in the same moment arrive first
    while (this.dirty) {
      this.dirty = false;
      try {
        if (this.useIdb) {
          await storage.set(this.keys.fs, { version: this.image.version, root: this.vfs.toObject() });
          if (localStorage.getItem(this.keys.fs)) localStorage.removeItem(this.keys.fs); // moved to IndexedDB
        } else {
          localStorage.setItem(this.keys.fs, JSON.stringify({ version: this.image.version, root: this.vfs.toJSON() }));
        }
      } catch (e) {
        console.warn(e);
        if (!this.warned) { this.warned = true; this.warn('the disk is full, changes are no longer saved'); }
      }
    }
    this.saving = null;
  }

  // ---------------------------------------------------------------- history
  // Each shell has its own history (↑ shows its own commands), and adds its
  // commands to the saved one, which new shells start with (like bash's histappend).

  loadHistory() {
    try { return JSON.parse(this.local.getItem(this.keys.history)) || []; } catch { return []; }
  }

  appendHistory(history) {
    if (!history.length) { this.local.setItem(this.keys.history, '[]'); return; } // history -c
    const line = history[history.length - 1];
    const saved = this.loadHistory();
    if (saved[saved.length - 1] !== line) saved.push(line);
    this.local.setItem(this.keys.history, JSON.stringify(saved.slice(-500)));
  }

  // ---------------------------------------------------------------- folders of the computer
  // Mounted with `mount -p` (see hostfs.js). The browser lets a page keep the
  // "handle" of a folder in IndexedDB: after a reload, the folder is mounted
  // again if the permission is still granted, otherwise `mount DIR` asks again.

  async setupHost() {
    const vfs = this.vfs;
    const hostMounts = this.hostMounts = new Map(); // path -> HostMount
    let remembered = [];                            // [{ path, handle, readonly }], saved in IndexedDB
    try { if (this.useIdb) remembered = (await storage.get(this.keys.mounts)) ?? []; } catch { remembered = []; }
    const rememberMounts = () => { if (this.useIdb) storage.set(this.keys.mounts, remembered).catch((e) => console.warn(e)); };
    const warnHost = (text) => this.warn(text);
    const attach = this.attachHost = (hm) => {
      vfs.mount(hm.path, hm.root, hm.description, { readonly: hm.readonly });
      hostMounts.set(hm.path, hm);
    };
    const mountHandle = async (path, handle, readonly) => {
      const hm = new hostfs.HostMount({ vfs, path, handle, readonly, warn: warnHost });
      hm.description = `folder "${handle.name}" of your computer`;
      await hm.load();
      attach(hm);
      return hm;
    };
    this.forgetHost = () => { remembered = []; };

    const host = this.host = {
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

    const onChange = () => { for (const hm of hostMounts.values()) hm.changed(); };
    vfs.onChange(onChange);
    this.cleanups.push(() => vfs.listeners.delete(onChange));
    // back to the page: read what was changed on the computer meanwhile
    const refresh = () => { for (const hm of hostMounts.values()) hm.refresh(); };
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    // closing the page while a change is being written to the computer: ask first
    const unload = (e) => { if ([...hostMounts.values()].some((hm) => hm.busy)) e.preventDefault(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('beforeunload', unload);
    this.cleanups.push(() => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('beforeunload', unload);
    });

    for (const r of remembered) {
      try {
        if (!hostfs.canWrite || !await hostfs.allowed(r.handle, r.readonly, false)) {
          this.messages.push(`\x1b[2m${r.path}: type "mount ${r.path}" to open your folder "${r.handle.name}" again\x1b[0m`);
          continue;
        }
        await mountHandle(r.path, r.handle, r.readonly);
      } catch (e) {
        this.messages.push(`\x1b[2m${r.path}: could not open your folder "${r.handle?.name}" again: ${e.message || e}\x1b[0m`);
      }
    }
  }

  // ---------------------------------------------------------------- the other tabs

  sendEdits() {
    const edits = [...this.pending].map(([path, deep]) => this.vfs.snapshot(path, deep));
    this.pending.clear();
    this.post({ type: 'edits', edits });
  }

  post(msg) {
    if (!this.channel) return;
    if (msg.type !== 'edits' && this.pending.size) this.sendEdits(); // keep the order
    try { this.channel.postMessage({ ...msg, from: this.id }); } catch (e) { console.warn('WebTerm: cannot send to the other tabs', e); }
  }

  receive(msg) {
    if (!msg || msg.from === this.id || this.disposed) return;
    if (msg.type === 'edits') this.vfs.applyEdits(msg.edits);
    else if (msg.type === 'user') this.setUser(msg.name, { remote: true });
    else if (msg.type === 'resetfs') this.resetFs({ remote: true });
    else if (msg.type === 'factory') this.factoryReset({ remote: true });
  }

  // ---------------------------------------------------------------- system calls (resetfs, chuser, factory-reset)

  /** Put back the files of a new computer; the user keeps their name. */
  resetFs({ remote = false, by = null } = {}) {
    if (!remote) this.post({ type: 'resetfs' });
    const vfs = this.vfs;
    vfs.quiet++; // each tab does the same: nothing to send
    try {
      vfs.root = imageToVfs(this.image).root;
      this.ensureHome(); // /home/student becomes the user's home again
      this.mountVar();
      for (const hm of this.hostMounts.values()) this.attachHost(hm); // the folders of the computer stay
    } finally {
      vfs.quiet--;
    }
    vfs.changed();
    this.notify({ type: 'reset', by });
  }

  /** chuser: the home directory is renamed (the other tabs get that change as an edit). */
  setUser(name, { remote = false } = {}) {
    const oldHome = this.home;
    const newHome = `/home/${name}`;
    if (!remote) {
      this.post({ type: 'user', name });
      if (this.vfs.isDir(oldHome)) this.vfs.rename(oldHome, newHome);
      else this.vfs.mkdir(newHome, { parents: true });
      this.local.setItem(this.keys.user, name);
    }
    this.user = name;
    this.notify({ type: 'user', name, oldHome, newHome });
  }

  /** Forget everything saved in this browser and start again (every tab of this computer). */
  async factoryReset({ remote = false } = {}) {
    if (!remote) this.post({ type: 'factory' });
    const vfs = this.vfs;
    vfs.listeners.delete(this.saveListener); // do not save the current files again
    this.dirty = false;
    await this.saving;                       // a write in progress must not come back after the removal
    await Promise.all([...this.hostMounts.values()].map((hm) => hm.flush())); // nor the folders of the computer
    if (!remote) {
      if (this.useIdb) await storage.remove(this.keys.fs).catch(() => {});
      if (this.useIdb) await storage.remove(this.keys.mounts).catch(() => {});
      this.local.removeItem(this.keys.fs);
      this.local.removeItem(this.keys.history);
      this.local.removeItem(this.keys.user);
    }
    if (this.standalone) { location.reload(); return new Promise(() => {}); }
    // Embedded: restart in place, without reloading the page that contains us.
    vfs.quiet++;
    try {
      for (const path of [...this.hostMounts.keys()]) { this.hostMounts.delete(path); vfs.unmount(path); }
      this.forgetHost();
      vfs.root = imageToVfs(this.image).root;
      this.user = this.defaultUser;
      this.ensureHome();
      this.mountVar();
    } finally {
      vfs.quiet--;
    }
    vfs.listeners.add(this.saveListener);
    this.notify({ type: 'factory' }); // the terminals write their files and start again
    vfs.changed();
  }

  // ---------------------------------------------------------------- terminals

  attach(terminal, listener) {
    this.terminals.add(terminal);
    this.listeners.add(listener);
    const messages = this.messages;
    this.messages = [];
    return messages; // the first terminal shows them
  }

  /** A terminal is removed; the last one stops the machine. */
  async detach(terminal, listener) {
    this.terminals.delete(terminal);
    this.listeners.delete(listener);
    if (this.terminals.size) return;
    this.disposed = true;
    if (this.prefix !== null && machines.get(this.prefix)) machines.delete(this.prefix);
    for (const fn of this.cleanups.reverse()) { try { fn(); } catch (e) { console.error(e); } }
    this.vfs.onEdit = null;
    await this.saving; // the last changes are saved
    await Promise.all([...this.hostMounts.values()].map((hm) => hm.flush().catch(() => {})));
  }
}
