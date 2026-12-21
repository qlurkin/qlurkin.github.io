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
//
// Like on Linux, the user is a line of /etc/passwd (simplified here to
// NAME:ID:FULL NAME:HOME, without passwords or groups), and the shells add
// the commands typed to ~/.bash_history. Both are ordinary files: shared by
// the tabs, saved, restored like the others.
import { VFS, base64ToBytes, bytesToData, dirname, normalize } from './vfs.js';
import * as storage from './storage.js';
import * as hostfs from './hostfs.js';

const DEFAULT_USER = 'student';   // the disk image has /home/student
const PASSWD = '/etc/passwd';
const UID = 1000;                 // the id of the student's account in /etc/passwd
const HISTFILESIZE = 500;         // lines kept in ~/.bash_history
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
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
    // until /etc/passwd is read (older versions saved the name in localStorage)
    const name = this.local.getItem(this.keys.user) || user;
    this.account = { name, uid: UID, fullName: '', home: `/home/${name}` };
    this.terminals = new Set();
    this.listeners = new Set();  // terminals: fn({ type, ... })
    this.cleanups = [];
    this.messages = [];          // shown by the first terminal (problems at start)
    this.id = Math.random().toString(36).slice(2);
  }

  get user() { return this.account.name; }
  get home() { return this.account.home; }
  url(p) { return new URL(p, this.base).href; }

  /** Tell the terminals: { type: 'user' | 'reset' | 'restore' | 'factory' | 'warn', ... } */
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
    const loaded = this.loadSaved(saved);
    this.vfs = loaded ?? imageToVfs(this.image);
    this.setupAccount(!loaded);
    this.migrateHistory();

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
          if (e.path === PASSWD && vfs.exists(PASSWD)) continue; // the user's account
          if (e.type === 'dir') { if (!vfs.isDir(e.path)) vfs.mkdir(e.path, { parents: true, mode: e.mode }); }
          else vfs.writeFile(e.path, e.text ?? base64ToBytes(e.base64), { mode: e.mode, immutable: !!e.immutable, force: true });
        }
        // Protected files the new image no longer has (old commands) cannot be
        // deleted by the user: remove them.
        const inImage = new Set(image.entries.map((e) => e.path));
        const drop = (dir, path) => {
          for (const [name, n] of [...dir.children]) {
            const p = path === '/' ? '/' + name : `${path}/${name}`;
            if (n.type === 'dir') drop(n, p);
            else if (n.immutable && !inImage.has(p)) dir.children.delete(name);
          }
        };
        drop(vfs.root, '/');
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

  // ---------------------------------------------------------------- the user (/etc/passwd)

  /** The student's account: the line of /etc/passwd with id 1000, or null if there is none. */
  readAccount() {
    const vfs = this.vfs;
    if (!vfs.isFile(PASSWD)) return null;
    let text;
    try { text = vfs.readText(PASSWD); } catch { return null; }
    for (const line of text.split('\n')) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const [name, uid, fullName = '', home = ''] = line.split(':');
      if (Number(uid) !== UID) continue;
      if (!USER_NAME.test(name) || !home.startsWith('/')) return null;
      return { name, uid: UID, fullName, home: normalize(home) };
    }
    return null;
  }

  /** /etc/passwd with the student's line set to `account` (the other lines are kept). */
  passwdText(account) {
    const line = `${account.name}:${UID}:${account.fullName}:${account.home}`;
    let text = '';
    try { if (this.vfs.isFile(PASSWD)) text = this.vfs.readText(PASSWD); } catch { /* rewritten */ }
    const lines = text.split('\n').filter((l, i, all) => l || i < all.length - 1);
    const i = lines.findIndex((l) => !l.trimStart().startsWith('#') && Number(l.split(':')[1]) === UID);
    if (i >= 0) lines[i] = line;
    else { if (!lines.length) lines.push('# NAME:ID:FULL NAME:HOME DIRECTORY'); lines.push(line); }
    return lines.join('\n') + '\n';
  }

  writeAccount(account) {
    this.vfs.writeFile(PASSWD, this.passwdText(account), { mode: 0o644, force: true });
  }

  /** At start (and after a reset): read the account, migrate older saves, make the home. */
  setupAccount(fresh) {
    const old = this.local.getItem(this.keys.user); // older versions kept the name there
    let account = this.readAccount() ?? { name: DEFAULT_USER, uid: UID, fullName: 'Student', home: `/home/${DEFAULT_USER}` };
    const name = old || (fresh ? this.defaultUser : null);
    if (name && name !== account.name) {
      account = { ...account, name, home: `/home/${name}` };
      this.writeAccount(account);
    }
    if (old) this.local.removeItem(this.keys.user);
    this.account = account;
    this.passwdData = this.vfs.lookup(PASSWD)?.data;
    this.passwdBroken = false;
    this.ensureHome();
  }

  /**
   * /etc/passwd changed (chuser, an editor, another tab): the user follows it.
   * If it has no valid line for id 1000, the last good one is kept.
   */
  syncAccount() {
    if (this.resetting) return;
    const data = this.vfs.lookup(PASSWD)?.data;
    if (data === this.passwdData) return;
    this.passwdData = data;
    const account = this.readAccount();
    if (!account) {
      if (!this.passwdBroken) this.warn(`${PASSWD} has no valid line for user ID ${UID}: you stay ${this.user} ("restore system" repairs it)`);
      this.passwdBroken = true;
      return;
    }
    this.passwdBroken = false;
    const old = this.account;
    this.account = account;
    if (account.name === old.name && account.home === old.home) return;
    // chuser renamed the home directory; after an edit by hand, a missing home is created
    const moved = old.home !== account.home && !this.vfs.exists(old.home) && this.vfs.isDir(account.home);
    if (!this.vfs.isDir(account.home)) {
      try { this.vfs.mkdir(account.home, { parents: true }); } catch (e) { this.warn(`cannot create ${account.home}: ${e.message}`); }
    }
    this.notify({ type: 'user', name: account.name, oldHome: old.home, newHome: account.home, moved });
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
    this.vfs.onChange(() => this.syncAccount());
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
  // Each shell has its own history (↑ shows its own commands), and adds each
  // command to ~/.bash_history, which new shells start with (like bash with
  // histappend). $HISTFILE chooses another file; empty, nothing is written.

  historyFile(env = {}) {
    if (!('HISTFILE' in env)) return `${this.home}/.bash_history`;
    return env.HISTFILE ? this.resolve(env.HISTFILE) : null;
  }

  loadHistory(file = this.historyFile()) {
    try {
      if (!file || !this.vfs.isFile(file)) return [];
      return this.vfs.readText(file).split('\n').filter((l) => l.trim()).slice(-HISTFILESIZE);
    } catch { return []; }
  }

  appendHistory(line, file = this.historyFile()) {
    if (!file || !line) return;
    try {
      const vfs = this.vfs;
      const text = vfs.isFile(file) ? vfs.readText(file) : '';
      const lines = text.split('\n').filter((l) => l);
      if (lines[lines.length - 1] === line) return;
      if (lines.length >= HISTFILESIZE) vfs.writeFile(file, [...lines.slice(-(HISTFILESIZE - 1)), line].join('\n') + '\n');
      else vfs.writeFile(file, (text && !text.endsWith('\n') ? '\n' : '') + line + '\n', { append: true });
    } catch { /* read-only, a directory...: like bash, the history is not saved */ }
  }

  /** Older versions kept the history in localStorage: move it to ~/.bash_history (once). */
  migrateHistory() {
    let old = null;
    try { old = JSON.parse(this.local.getItem(this.keys.history)); } catch { /* ignored */ }
    this.local.removeItem(this.keys.history);
    const file = this.historyFile();
    if (!Array.isArray(old) || !old.length || this.vfs.exists(file)) return;
    try { this.vfs.writeFile(file, old.slice(-HISTFILESIZE).join('\n') + '\n'); } catch { /* ignored */ }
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
    else if (msg.type === 'resetfs') this.resetFs({ remote: true });
    else if (msg.type === 'factory') this.factoryReset({ remote: true });
  }

  // ---------------------------------------------------------------- system calls (restore, chuser; reset() of the API)

  /** reset() of the API: the files of a new computer, the user's are erased; the user keeps their name. */
  resetFs({ remote = false, by = null } = {}) {
    if (!remote) this.post({ type: 'resetfs' });
    const vfs = this.vfs;
    vfs.quiet++; // each tab does the same: nothing to send
    this.resetting = true;
    try {
      vfs.root = imageToVfs(this.image).root;
      this.writeAccount(this.account); // the user keeps their name
      this.passwdData = vfs.lookup(PASSWD)?.data;
      this.ensureHome(); // /home/student becomes the user's home again
      this.mountVar();
      for (const hm of this.hostMounts.values()) this.attachHost(hm); // the folders of the computer stay
    } finally {
      vfs.quiet--;
      this.resetting = false;
    }
    vfs.changed();
    this.notify({ type: 'reset', by });
  }

  /**
   * The image entries restored by `restore WHAT` ('system': all but the home
   * directory, 'home', 'all'), with their path in this computer (the image's
   * /home/student is the user's home). What is mounted (/var, folders of the
   * computer) is not touched.
   */
  restoreEntries(what) {
    const imageHome = `/home/${DEFAULT_USER}`;
    const out = [];
    for (const e of this.image.entries) {
      const inHome = e.path === imageHome || e.path.startsWith(imageHome + '/');
      if (inHome ? what === 'system' : what === 'home') continue;
      const path = inHome ? this.home + e.path.slice(imageHome.length) : e.path;
      if (this.vfs.inMount(path)) continue;
      out.push({ ...e, path });
    }
    return out;
  }

  /**
   * What `restore WHAT` would do, without doing it: [{ path, type, action, to }]
   * action: 'create' (missing), 'replace' (content changed), 'mode' (only the
   * permissions changed), 'move' (something else is in the way: it is renamed
   * `to`, then the original is created). Files that are not in the image are kept.
   */
  restorePlan(what) {
    const vfs = this.vfs;
    const plan = [];
    const gone = [];          // paths moved aside: what was below them is gone too
    const taken = new Set();  // names chosen for what is moved aside
    const asideName = (path) => {
      for (let i = 1; ; i++) {
        const p = `${path}.saved${i > 1 ? '-' + i : ''}`;
        if (!vfs.lookup(p) && !taken.has(p)) { taken.add(p); return p; }
      }
    };
    for (let e of this.restoreEntries(what)) {
      if (e.path === PASSWD) {
        // the account is the user's: only a missing or broken /etc/passwd is rewritten, with the current user
        if (this.readAccount()) continue;
        e = { ...e, text: this.passwdText(this.account), base64: undefined };
      }
      const item = { path: e.path, type: e.type, entry: e };
      const n = gone.some((g) => e.path.startsWith(g + '/')) ? null : vfs.lookup(e.path);
      if (!n) item.action = 'create';
      else if (n.type !== e.type) { item.action = 'move'; item.to = asideName(e.path); gone.push(e.path); }
      else if (e.type === 'file' && !sameData(n.data, e)) item.action = 'replace';
      else if ((n.mode & 0o777) !== e.mode) item.action = 'mode';
      else continue;
      plan.push(item);
    }
    return plan;
  }

  /**
   * restore system | home | all: put back the files of a new computer that
   * were deleted or changed; the files the user added are kept. The other tabs
   * get the changes as edits. Returns { plan, errors }.
   */
  restore(what) {
    const vfs = this.vfs;
    const plan = this.restorePlan(what);
    const errors = [];
    for (const { path, type, action, to, entry: e } of plan) {
      try {
        if (action === 'move') vfs.rename(path, to);
        if (type === 'dir') {
          if (action === 'mode') vfs.chmod(path, e.mode);
          else vfs.mkdir(path, { mode: e.mode });
        } else {
          vfs.writeFile(path, e.text ?? base64ToBytes(e.base64), { mode: e.mode, immutable: !!e.immutable, force: true });
        }
      } catch (err) {
        errors.push(`${path}: ${err.message || err}`);
      }
    }
    this.notify({ type: 'restore' });
    return { plan: plan.map(({ entry, ...item }) => item), errors };
  }

  /**
   * chuser: like usermod -l NAME -d /home/NAME -m: the home directory is
   * renamed, then /etc/passwd is changed, and syncAccount() tells the
   * terminals (the other tabs get both changes as edits, and do the same).
   */
  setUser(name) {
    const oldHome = this.home;
    const newHome = `/home/${name}`;
    if (this.vfs.isDir(oldHome)) this.vfs.rename(oldHome, newHome);
    else this.vfs.mkdir(newHome, { parents: true });
    this.writeAccount({ ...this.account, name, home: newHome });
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
    this.resetting = true;
    try {
      for (const path of [...this.hostMounts.keys()]) { this.hostMounts.delete(path); vfs.unmount(path); }
      this.forgetHost();
      vfs.root = imageToVfs(this.image).root;
      this.setupAccount(true);
      this.mountVar();
    } finally {
      vfs.quiet--;
      this.resetting = false;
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

/** True if the data of a file node is the content of image entry `e`. */
function sameData(data, e) {
  if (e.text !== undefined && typeof data === 'string') return data === e.text;
  const a = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const b = e.text !== undefined ? new TextEncoder().encode(e.text) : base64ToBytes(e.base64);
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
