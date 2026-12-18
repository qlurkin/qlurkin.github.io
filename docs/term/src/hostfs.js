// Folders of the real computer, mounted in the virtual file system (mount -p).
//
// The browser gives access to a folder the user picks (File System Access API,
// Chrome and Edge), but only asynchronously, while the virtual file system is
// synchronous. So a mounted folder is read into memory when it is mounted, and
// every change made in the terminal is then written back to the real folder,
// right away (sync). Changes made on the computer (e.g. with another editor)
// are read again when the page gets the focus back (refresh).
//
// A "shadow" remembers what the real folder holds, as far as we know:
//   relative path -> { kind: 'dir' } or { kind: 'file', data, lastModified, size }
// where `data` is the very object stored in the virtual file. Comparing the
// tree with the shadow tells what to write (data is a new object after every
// change) and what to remove; comparing the real folder with it tells what was
// changed on the computer.
//
// Browsers without that API (Firefox, Safari) can only give a copy of a folder
// (<input webkitdirectory>): it is mounted read-only, and never written back.

import { bytesToData } from './vfs.js';

export const MAX_FILES = 5000;
export const MAX_BYTES = 200 * 1024 * 1024;

export const canWrite = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
export const canCopy = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;

export class MountError extends Error {}

const join = (rel, name) => (rel ? rel + '/' + name : name);
const parentOf = (rel) => { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); };
const nameOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
const isExecutable = (b) => (b[0] === 0x23 && b[1] === 0x21) || // #! script
  (b[0] === 0 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d); // \0asm
const newDir = (mtime = Date.now()) => ({ type: 'dir', mode: 0o755, mtime, children: new Map() });

async function fileNode(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { type: 'file', mode: isExecutable(bytes) ? 0o755 : 0o644, mtime: file.lastModified, data: bytesToData(bytes) };
}

function tooBig(count) {
  if (count.files > MAX_FILES) throw new MountError(`this folder has more than ${MAX_FILES} files: choose a smaller one`);
  if (count.bytes > MAX_BYTES) throw new MountError(`this folder holds more than ${MAX_BYTES / 1024 / 1024} MB: choose a smaller one`);
}

/** Ask the browser for a folder. Returns a directory handle, or null if the user cancelled. */
export async function pickFolder({ readonly, startIn }) {
  try {
    return await window.showDirectoryPicker({ id: 'webterm-mount', mode: readonly ? 'read' : 'readwrite', ...(startIn ? { startIn } : {}) });
  } catch (e) {
    if (e.name === 'AbortError') return null;
    if (e.name === 'SecurityError' || e.name === 'NotAllowedError') {
      throw new MountError('the browser refused to open the folder dialog: type the command again and press Enter');
    }
    throw e;
  }
}

/** Ask for permission again (after a reload). Needs a key press or a click just before. */
export async function allowed(handle, readonly, ask) {
  const opts = { mode: readonly ? 'read' : 'readwrite' };
  if (!handle.queryPermission) return true;
  if (await handle.queryPermission(opts) === 'granted') return true;
  if (!ask) return false;
  try { return await handle.requestPermission(opts) === 'granted'; } catch { return false; }
}

/** Browsers without showDirectoryPicker: copy a folder with a file input. Returns { name, node } or null. */
export function copyFolder() {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = true;
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    const finish = () => input.remove();
    input.addEventListener('cancel', () => { finish(); resolve(null); });
    input.addEventListener('change', async () => {
      try {
        const files = [...input.files];
        finish();
        if (!files.length) { resolve(null); return; }
        const count = { files: files.length, bytes: files.reduce((s, f) => s + f.size, 0) };
        tooBig(count);
        const root = newDir();
        let name = '';
        for (const f of files) {
          const parts = f.webkitRelativePath.split('/'); // "folder/sub/file.txt"
          name = parts.shift();
          let dir = root;
          for (const p of parts.slice(0, -1)) {
            if (!dir.children.has(p)) dir.children.set(p, newDir());
            dir = dir.children.get(p);
          }
          dir.children.set(parts[parts.length - 1], await fileNode(f));
        }
        resolve({ name, node: root });
      } catch (e) { reject(e); }
    });
    input.click();
  });
}

export class HostMount {
  /**
   * vfs: the virtual file system; path: where it is mounted; handle: the folder;
   * readonly: never write; warn(text): show a problem to the user.
   */
  constructor({ vfs, path, handle, readonly = false, warn }) {
    Object.assign(this, { vfs, path, handle, readonly, warn });
    this.shadow = new Map();
    this.dirs = new Map([['', handle]]); // handles of the real directories, by relative path
    this.queue = Promise.resolve();      // syncs and refreshes run one at a time
    this.pending = false;
    this.failed = new Set();             // paths already reported as failing
  }

  /** Read the whole folder. Returns the tree to mount. */
  async load() {
    const count = { files: 0, bytes: 0 };
    const read = async (dh, rel) => {
      const dir = newDir();
      const entries = [];
      for await (const entry of dh.values()) entries.push(entry);
      await Promise.all(entries.map(async (h) => {
        const r = join(rel, h.name);
        if (h.kind === 'directory') {
          this.dirs.set(r, h);
          dir.children.set(h.name, await read(h, r));
          return;
        }
        const file = await h.getFile();
        count.files++; count.bytes += file.size;
        tooBig(count);
        const n = await fileNode(file);
        dir.children.set(h.name, n);
        this.shadow.set(r, { kind: 'file', data: n.data, lastModified: file.lastModified, size: file.size });
      }));
      this.shadow.set(rel, { kind: 'dir' });
      return dir;
    };
    this.root = await read(this.handle, '');
    return this.root;
  }

  /** True while it is still the tree mounted at its path. */
  get attached() { return this.vfs.lookup(this.path) === this.root; }

  /** Something changed in the virtual file system: write the changes, soon. */
  changed() {
    if (this.readonly || this.pending || !this.attached) return;
    this.pending = true;
    this.run(async () => { this.pending = false; await this.sync(); });
  }

  run(task) {
    this.active = (this.active || 0) + 1;
    this.queue = this.queue.then(task)
      .catch((e) => this.warn(`${this.path}: ${e.message || e}`))
      .finally(() => { this.active--; });
    return this.queue;
  }

  /** True while changes are waiting to be written (or being written). */
  get busy() { return this.active > 0; }

  /** Wait until every change is written. */
  flush() { return this.queue; }

  async dir(rel) {
    let h = this.dirs.get(rel);
    if (!h) {
      h = await (await this.dir(parentOf(rel))).getDirectoryHandle(nameOf(rel), { create: true });
      this.dirs.set(rel, h);
    }
    return h;
  }

  forget(rel) {
    for (const map of [this.shadow, this.dirs]) {
      for (const k of [...map.keys()]) if (k === rel || k.startsWith(rel + '/')) map.delete(k);
    }
  }

  problem(rel, e) {
    if (this.failed.has(rel)) return;
    this.failed.add(rel);
    this.warn(`${this.path}/${rel}: could not change it on your computer: ${e.message || e.name}`);
  }

  /** Make the real folder look like the virtual tree. */
  async sync() {
    if (!this.attached) return;
    const current = new Map();
    const walk = (n, rel) => {
      current.set(rel, n);
      if (n.type === 'dir') for (const [k, c] of n.children) walk(c, join(rel, k));
    };
    walk(this.root, '');
    const kind = (n) => (n.type === 'dir' ? 'dir' : 'file');

    // removed (or replaced by another kind): remove the topmost ones, with their contents
    const gone = [...this.shadow.keys()]
      .filter((rel) => rel && (!current.has(rel) || kind(current.get(rel)) !== this.shadow.get(rel).kind))
      .sort();
    let last = null;
    for (const rel of gone) {
      if (last !== null && rel.startsWith(last + '/')) continue;
      last = rel;
      try {
        await (await this.dir(parentOf(rel))).removeEntry(nameOf(rel), { recursive: true });
      } catch (e) {
        if (e.name !== 'NotFoundError') { this.problem(rel, e); continue; }
      }
      this.forget(rel);
      this.failed.delete(rel);
    }

    // new directories and new or changed files; parents come first in sorted order
    for (const [rel, n] of [...current].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (!rel) continue;
      const s = this.shadow.get(rel);
      try {
        if (n.type === 'dir') {
          if (!s) { await this.dir(rel); this.shadow.set(rel, { kind: 'dir' }); }
          continue;
        }
        if (s && s.data === n.data) continue;
        const data = n.data;
        const fh = await (await this.dir(parentOf(rel))).getFileHandle(nameOf(rel), { create: true });
        const w = await fh.createWritable();
        await w.write(data);
        await w.close();
        const file = await fh.getFile();
        this.shadow.set(rel, { kind: 'file', data, lastModified: file.lastModified, size: file.size });
        this.failed.delete(rel);
      } catch (e) {
        this.problem(rel, e);
      }
    }
  }

  /** Read the changes made on the computer since the last look. */
  refresh() {
    if (!this.handle) return this.queue; // a copy (Firefox, Safari): nothing to read again
    return this.run(async () => {
      if (!this.attached) return;
      let changed = false;
      const scan = async (dh, rel, vdir) => {
        const seen = new Set();
        for await (const h of dh.values()) {
          const r = join(rel, h.name);
          seen.add(h.name);
          const s = this.shadow.get(r);
          const cur = vdir.children.get(h.name);
          if (!cur && s) continue; // removed in the terminal, not written yet
          if (h.kind === 'directory') {
            this.dirs.set(r, h);
            if (!cur) { vdir.children.set(h.name, newDir()); this.shadow.set(r, { kind: 'dir' }); changed = true; }
            const n = vdir.children.get(h.name);
            if (n.type === 'dir') await scan(h, r, n);
            continue;
          }
          if (cur && cur.type !== 'file') continue;
          const file = await h.getFile();
          if (s && s.kind === 'file' && s.lastModified === file.lastModified && s.size === file.size) continue;
          if (cur && s?.data !== cur.data) continue; // also changed in the terminal: that version wins
          const n = await fileNode(file);
          if (cur) { cur.data = n.data; cur.mtime = n.mtime; } else vdir.children.set(h.name, n);
          this.shadow.set(r, { kind: 'file', data: n.data, lastModified: file.lastModified, size: file.size });
          changed = true;
        }
        // removed on the computer (and not changed in the terminal since)
        for (const [name, n] of [...vdir.children]) {
          const r = join(rel, name);
          const s = this.shadow.get(r);
          if (seen.has(name) || !s) continue; // new in the terminal, not written yet
          if (n.type === 'file' && s.data !== n.data) continue;
          vdir.children.delete(name);
          this.forget(r);
          changed = true;
        }
      };
      await scan(this.handle, '', this.root);
      if (changed) this.vfs.changed();
    });
  }
}
