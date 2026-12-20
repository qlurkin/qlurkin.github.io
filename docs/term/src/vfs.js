// Virtual file system: an in-memory tree of directories and files.
//
// A node is either
//   { type: 'dir',  mode, mtime, children: Map<name, node> }
//   { type: 'file', mode, mtime, data: string | Uint8Array }
// Text files hold a string, binary files (e.g. WebAssembly) a Uint8Array.
// A node with `immutable: true` is protected (like Linux's "chattr +i"): it
// cannot be removed, replaced, renamed or chmod-ed, nor can a directory that
// contains it be removed or moved. It keeps the repair commands always usable.
//
// A "mount" (see mount()) attaches a tree from elsewhere at a path: files
// downloaded from the web server (read-only: nothing below it can change), or a
// folder of the real computer (see hostfs.js). Mounted trees are not saved with
// the rest of the file system, and a mount point cannot be removed or moved.

export class FsError extends Error {
  constructor(code, path) {
    super(`${path}: ${FsError.messages[code] || code}`);
    this.code = code;
    this.path = path;
    this.reason = FsError.messages[code] || code;
  }
  static messages = {
    ENOENT: 'No such file or directory',
    ENOTDIR: 'Not a directory',
    EISDIR: 'Is a directory',
    EEXIST: 'File exists',
    ENOTEMPTY: 'Directory not empty',
    EINVAL: 'Invalid argument',
    EACCES: 'Permission denied',
    EBUSY: 'Device or resource busy',
    EPERM: 'Operation not permitted (protected file)',
    EROFS: 'Read-only file system',
  };
}

const now = () => Date.now();
const newDir = (mode = 0o755) => ({ type: 'dir', mode, mtime: now(), children: new Map() });
const newFile = (data = '', mode = 0o644) => ({ type: 'file', mode, mtime: now(), data });

/** Turn `path` (absolute or relative to `cwd`) into a normalized absolute path. */
export function normalize(path, cwd = '/') {
  if (!path.startsWith('/')) path = (cwd.endsWith('/') ? cwd : cwd + '/') + path;
  const out = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

export const dirname = (p) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
export const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
export const joinPath = (a, b) => (a === '/' ? '/' + b : a + '/' + b);

export class VFS {
  constructor(root = newDir()) {
    this.root = root;
    this.listeners = new Set();
    this.mounts = new Map(); // path -> { description, readonly }
    // onEdit(path, deep) is told about each change made through the methods
    // below (not inside mounts): WebTerm sends them to its other tabs.
    // deep: a whole directory tree changed, not only the directory itself.
    this.onEdit = null;
    this.quiet = 0; // > 0: changes are not reported (mounting, applying edits)
  }

  /** True if `abs` is a mount point or inside one. */
  inMount(abs) {
    for (const m of this.mounts.keys()) if (abs === m || abs.startsWith(m + '/')) return true;
    return false;
  }

  edited(abs, deep = false) {
    if (this.onEdit && !this.quiet && !this.inMount(abs)) this.onEdit(abs, deep);
  }

  /**
   * The current state of `abs`, to send to another copy of this file system:
   * { path, del } if it does not exist, { path, node } (a serialized tree) or,
   * for a directory whose content did not change, { path, dir, mode, mtime }.
   */
  snapshot(abs, deep) {
    const n = this.lookup(abs);
    if (!n) return { path: abs, del: true };
    if (n.type === 'dir' && !deep) return { path: abs, dir: true, mode: n.mode, mtime: n.mtime };
    return { path: abs, node: serialize(n, abs, this.mounts, true) };
  }

  /** Apply snapshots made by another copy (see snapshot()): it is the authority. */
  applyEdits(edits) {
    this.quiet++;
    try {
      for (const e of edits) {
        if (e.path === '/' || this.inMount(e.path)) continue;
        const parentPath = dirname(e.path);
        let parent = this.lookup(parentPath);
        if (e.del) {
          if (parent?.type === 'dir' && parent.children.delete(basename(e.path))) parent.mtime = now();
          continue;
        }
        if (!parent || parent.type !== 'dir') {
          // the parent directories are created (a file in the way is replaced)
          let cur = this.root;
          for (const part of parentPath.split('/').filter(Boolean)) {
            let next = cur.children.get(part);
            if (!next || next.type !== 'dir') { next = newDir(); cur.children.set(part, next); }
            cur = next;
          }
          parent = cur;
        }
        const name = basename(e.path);
        if (e.node) {
          parent.children.set(name, deserialize(e.node));
        } else if (e.dir) {
          let d = parent.children.get(name);
          if (!d || d.type !== 'dir') { d = newDir(e.mode); parent.children.set(name, d); }
          d.mode = e.mode;
          d.mtime = e.mtime;
        }
      }
    } finally {
      this.quiet--;
    }
    this.changed();
  }

  /** True if `abs` is inside a read-only mount. */
  readOnly(abs) {
    for (const [m, { readonly }] of this.mounts) if (readonly && (abs === m || abs.startsWith(m + '/'))) return true;
    return false;
  }

  /** Throw EROFS if `abs` is inside a read-only mount. */
  writable(abs) {
    if (this.readOnly(abs)) throw new FsError('EROFS', abs);
  }

  /** Throw EBUSY if a mount point is at `abs` or below: it cannot be removed or moved. */
  notMountPoint(abs) {
    for (const m of this.mounts.keys()) {
      if (m === abs || m.startsWith(abs === '/' ? '/' : abs + '/')) throw new FsError('EBUSY', m);
    }
  }

  /** Attach the directory tree `node` at `abs` (read-only unless told otherwise). */
  mount(abs, node, description = '', { readonly = true } = {}) {
    this.mounts.delete(abs);
    this.quiet++; // the directory under it only exists in this tab
    try {
      if (this.lookup(abs)) this.rm(abs, { recursive: true });
      this.mkdir(dirname(abs), { parents: true });
    } finally {
      this.quiet--;
    }
    const { parent, name } = this.parentOf(abs);
    parent.children.set(name, node);
    this.mounts.set(abs, { description, readonly });
    this.changed();
  }

  /** Detach the tree mounted at `abs`: an empty directory stays, as on Linux. */
  unmount(abs) {
    if (!this.mounts.delete(abs)) throw new FsError('EINVAL', abs);
    const n = this.lookup(abs);
    if (n) this.parentOf(abs).parent.children.set(basename(abs), newDir());
    this.changed();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed() { for (const fn of this.listeners) fn(); }

  /** Return the node at absolute path `abs`, or null. */
  lookup(abs) {
    let node = this.root;
    for (const part of abs.split('/')) {
      if (!part) continue;
      if (node.type !== 'dir') return null;
      node = node.children.get(part);
      if (!node) return null;
    }
    return node;
  }

  /** Like lookup, but throws a meaningful FsError. */
  get(abs) {
    let node = this.root;
    let walked = '';
    for (const part of abs.split('/')) {
      if (!part) continue;
      if (node.type !== 'dir') throw new FsError('ENOTDIR', walked);
      walked += '/' + part;
      node = node.children.get(part);
      if (!node) throw new FsError('ENOENT', abs);
    }
    return node;
  }

  parentOf(abs) {
    if (abs === '/') throw new FsError('EBUSY', abs);
    const parent = this.get(dirname(abs));
    if (parent.type !== 'dir') throw new FsError('ENOTDIR', dirname(abs));
    return { parent, name: basename(abs) };
  }

  exists(abs) { return this.lookup(abs) !== null; }
  isDir(abs) { return this.lookup(abs)?.type === 'dir'; }
  isFile(abs) { return this.lookup(abs)?.type === 'file'; }

  stat(abs) {
    const n = this.get(abs);
    return {
      type: n.type,
      mode: n.mode,
      mtime: n.mtime,
      size: n.type === 'dir' ? n.children.size : sizeOf(n.data),
      binary: n.type === 'file' && typeof n.data !== 'string',
      readonly: this.readOnly(abs),
      executable: (n.mode & 0o111) !== 0,
      immutable: !!n.immutable,
    };
  }

  readdir(abs) {
    const n = this.get(abs);
    if (n.type !== 'dir') throw new FsError('ENOTDIR', abs);
    return [...n.children.keys()].sort();
  }

  readFile(abs) {
    const n = this.get(abs);
    if (n.type === 'dir') throw new FsError('EISDIR', abs);
    return n.data;
  }

  /** Read a file as text (binary files are decoded leniently). */
  readText(abs) {
    const d = this.readFile(abs);
    return typeof d === 'string' ? d : new TextDecoder().decode(d);
  }

  /** `force` and `immutable` are for the system only (loading the disk image). */
  writeFile(abs, data, { mode, append = false, immutable, force = false } = {}) {
    if (abs === '/dev/null' && !force) return; // the bottomless bin: what is written there disappears
    if (!force) this.writable(abs);
    const { parent, name } = this.parentOf(abs);
    let n = parent.children.get(name);
    if (n && n.type === 'dir') throw new FsError('EISDIR', abs);
    if (n && n.immutable && !force) throw new FsError('EPERM', abs);
    if (!n) {
      n = newFile('', mode ?? 0o644);
      parent.children.set(name, n);
      parent.mtime = now();
    } else if (mode !== undefined) {
      n.mode = mode;
    }
    if (append) {
      const old = n.data;
      n.data = typeof old === 'string' && typeof data === 'string'
        ? old + data
        : concatBytes(toBytes(old), toBytes(data));
    } else {
      n.data = data;
    }
    if (immutable !== undefined) n.immutable = immutable;
    n.mtime = now();
    this.edited(abs);
    this.changed();
  }

  touch(abs) {
    this.writable(abs);
    const n = this.lookup(abs);
    if (n) { n.mtime = now(); this.edited(abs); this.changed(); }
    else this.writeFile(abs, '');
  }

  mkdir(abs, { parents = false, mode = 0o755 } = {}) {
    if (parents) {
      let cur = '/';
      for (const part of abs.split('/').filter(Boolean)) {
        cur = joinPath(cur, part);
        const n = this.lookup(cur);
        if (!n) this.mkdir(cur, { mode });
        else if (n.type !== 'dir') throw new FsError('ENOTDIR', cur);
      }
      return;
    }
    const { parent, name } = this.parentOf(abs);
    if (parent.children.has(name)) throw new FsError('EEXIST', abs);
    this.writable(abs);
    parent.children.set(name, newDir(mode));
    parent.mtime = now();
    this.edited(abs);
    this.changed();
  }

  rm(abs, { recursive = false, dirOnly = false } = {}) {
    this.writable(abs);
    if (this.exists(abs)) this.notMountPoint(abs);
    const { parent, name } = this.parentOf(abs);
    const n = parent.children.get(name);
    if (!n) throw new FsError('ENOENT', abs);
    if (dirOnly && n.type !== 'dir') throw new FsError('ENOTDIR', abs);
    if (n.type === 'dir' && !recursive && !dirOnly) throw new FsError('EISDIR', abs);
    if (n.type === 'dir' && dirOnly && n.children.size) throw new FsError('ENOTEMPTY', abs);
    if (n.immutable) throw new FsError('EPERM', abs);
    if (n.type === 'dir') {
      // remove what can be removed; protected files (and their directories) stay
      const blocked = removeContents(n, abs);
      if (blocked) { this.edited(abs, true); this.changed(); throw new FsError('EPERM', blocked); }
    }
    parent.children.delete(name);
    parent.mtime = now();
    this.edited(abs);
    this.changed();
  }

  rename(src, dst) {
    const node = this.get(src);
    if (dst === src) return;
    if (dst.startsWith(src + '/')) throw new FsError('EINVAL', dst);
    this.writable(src);
    this.notMountPoint(src);
    const locked = findImmutable(node, src);
    if (locked) throw new FsError('EPERM', locked);
    const target = this.lookup(dst);
    if (target && target.type === 'dir') dst = joinPath(dst, basename(src));
    this.writable(dst);
    const { parent: dp, name: dn } = this.parentOf(dst);
    const existing = dp.children.get(dn);
    if (existing && existing.type === 'dir') throw new FsError('EISDIR', dst);
    if (existing && existing.immutable) throw new FsError('EPERM', dst);
    const { parent: sp, name: sn } = this.parentOf(src);
    sp.children.delete(sn);
    dp.children.set(dn, node);
    sp.mtime = dp.mtime = now();
    this.edited(src);
    this.edited(dst, true);
    this.changed();
  }

  copy(src, dst, { recursive = false } = {}) {
    const node = this.get(src);
    if (node.type === 'dir' && !recursive) throw new FsError('EISDIR', src);
    const target = this.lookup(dst);
    if (target && target.type === 'dir') dst = joinPath(dst, basename(src));
    if (dst === src || dst.startsWith(src + '/')) throw new FsError('EINVAL', dst);
    this.writable(dst);
    const { parent, name } = this.parentOf(dst);
    const existing = parent.children.get(name);
    if (existing && existing.type === 'dir' && node.type !== 'dir') throw new FsError('EISDIR', dst);
    const locked = existing && findImmutable(existing, dst);
    if (locked) throw new FsError('EPERM', locked);
    parent.children.set(name, cloneNode(node, false)); // a copy is not protected
    parent.mtime = now();
    this.edited(dst, true);
    this.changed();
  }

  chmod(abs, mode) {
    this.writable(abs);
    const n = this.get(abs);
    if (n.immutable) throw new FsError('EPERM', abs);
    n.mode = mode & 0o777;
    this.edited(abs);
    this.changed();
  }

  /** Replace (or create) the subtree at `abs` with a deep copy of `node`. */
  graft(abs, node) {
    if (abs === '/') { this.root = cloneNode(node); this.changed(); return; }
    this.mkdir(dirname(abs), { parents: true });
    const { parent, name } = this.parentOf(abs);
    parent.children.set(name, cloneNode(node));
    this.edited(abs, true);
    this.changed();
  }

  /** Walk all nodes below `abs`; calls fn(path, node). */
  walk(abs, fn) {
    const n = this.lookup(abs);
    if (!n) return;
    fn(abs, n);
    if (n.type === 'dir') for (const [name, child] of n.children) {
      this.walk(joinPath(abs, name), fn);
    }
  }

  // ----- serialization (mounts are not saved) -----
  /** A plain object for JSON: binary files become base64 text. */
  toJSON() { return serialize(this.root, '/', this.mounts, false); }
  /** A plain object for IndexedDB: binary files stay bytes (Uint8Array). */
  toObject() { return serialize(this.root, '/', this.mounts, true); }
  /** Rebuild from toJSON() or toObject(). */
  static fromJSON(obj) { return new VFS(deserialize(obj)); }
}

function cloneNode(n, keepImmutable = true) {
  let c;
  if (n.type === 'file') {
    c = { ...n, data: typeof n.data === 'string' ? n.data : n.data.slice() };
  } else {
    c = { ...n, children: new Map() };
    for (const [k, v] of n.children) c.children.set(k, cloneNode(v, keepImmutable));
  }
  if (!keepImmutable) delete c.immutable;
  return c;
}

/** Path of the first protected node at or below `n`, or null. */
function findImmutable(n, path) {
  if (n.immutable) return path;
  if (n.type === 'dir') {
    for (const [name, child] of n.children) {
      const p = findImmutable(child, joinPath(path, name));
      if (p) return p;
    }
  }
  return null;
}

/** Empty directory `dir`, except protected nodes. Returns the first protected path, or null. */
function removeContents(dir, path) {
  let blocked = null;
  for (const [name, child] of [...dir.children]) {
    const p = joinPath(path, name);
    if (child.immutable) { blocked ??= p; continue; }
    if (child.type === 'dir') {
      const b = removeContents(child, p);
      if (b) { blocked ??= b; continue; }
    }
    dir.children.delete(name);
  }
  if (blocked) dir.mtime = now();
  return blocked;
}

function serialize(n, path, skip, raw) {
  if (n.type === 'file') {
    const out = { t: 'f', m: n.mode, at: n.mtime };
    if (n.immutable) out.i = 1;
    if (typeof n.data === 'string') out.s = n.data;
    else if (raw) out.u = n.data;
    else out.b = bytesToBase64(n.data);
    return out;
  }
  const c = {};
  for (const [k, v] of n.children) {
    const p = joinPath(path, k);
    if (!skip.has(p)) c[k] = serialize(v, p, skip, raw);
  }
  return { t: 'd', m: n.mode, at: n.mtime, c };
}

function deserialize(o) {
  if (o.t === 'f') {
    const f = { type: 'file', mode: o.m, mtime: o.at, data: o.s ?? (o.u ? new Uint8Array(o.u) : base64ToBytes(o.b)) };
    if (o.i) f.immutable = true;
    return f;
  }
  const d = { type: 'dir', mode: o.m, mtime: o.at, children: new Map() };
  for (const k of Object.keys(o.c)) d.children.set(k, deserialize(o.c[k]));
  return d;
}

export function sizeOf(data) {
  return typeof data === 'string' ? new TextEncoder().encode(data).length : data.length;
}
export function toBytes(data) {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}
function concatBytes(a, b) {
  const r = new Uint8Array(a.length + b.length);
  r.set(a, 0); r.set(b, a.length);
  return r;
}
export function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
export function base64ToBytes(b64) {
  const s = atob(b64);
  const r = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) r[i] = s.charCodeAt(i);
  return r;
}

/** Decode bytes to a string if they are valid UTF-8 text, else return the bytes. */
export function bytesToData(bytes) {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!s.includes('\0')) return s;
  } catch { /* binary */ }
  return bytes;
}
