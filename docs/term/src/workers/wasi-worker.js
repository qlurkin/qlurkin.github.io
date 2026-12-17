// Runs a WebAssembly binary that follows WASI ("WebAssembly System Interface",
// preview 1). WASI is to WebAssembly what system calls are to a native program:
// the binary imports functions such as fd_write (write bytes to a file
// descriptor) and this file provides them.
//
// File descriptors:
//   0, 1, 2   standard input, output, error (the terminal, a pipe or a file)
//   3         the root directory "/"            (a "preopened" directory)
//   4         the current directory "."         (another one)
//   5...      files and directories opened by the program
// A WASI program can only open files relative to a directory it already has:
// its C library turns "/etc/motd" into (3, "etc/motd") and "notes.txt" into
// (4, "notes.txt").
//
// When a file is opened, its whole content is copied here; reads and writes
// work on this copy, which goes back to the page's file system when the file is
// closed (or when the program ends). Other operations (stat, mkdir, unlink,
// rename, reading a directory) are asked to the page at once: see call().

import { normalize } from '../vfs.js';

const EMPTY = 0, DATA = 1, INTERRUPT = 3;
const E = { // WASI error numbers
  SUCCESS: 0, BADF: 8, EXIST: 20, FBIG: 22, INVAL: 28, IO: 29, ISDIR: 31,
  NOENT: 44, NOSYS: 52, NOTDIR: 54, SPIPE: 70,
};
const FILETYPE = { chardev: 2, dir: 3, file: 4 };
const OFLAGS = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 };
const FDFLAGS_APPEND = 1;
const RIGHT_FD_READ = 1n << 1n, RIGHT_FD_WRITE = 1n << 6n;
const ALL_RIGHTS = 0x1fffffffn;

class Exit { constructor(code) { this.code = code; } }

onmessage = async (e) => {
  const { bytes, argv, env, cwd, ctrl: ctrlBuf, data: dataBuf, callCtrl, callData } = e.data;
  const ctrl = new Int32Array(ctrlBuf);
  const shared = new Uint8Array(dataBuf);
  const cctrl = new Int32Array(callCtrl);
  const cdata = new Uint8Array(callData);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const decoders = { 1: new TextDecoder(), 2: new TextDecoder() };
  let leftover = new Uint8Array(0);
  let memory;

  const args = argv.map((a) => enc.encode(a + '\0'));
  const envs = Object.entries(env).map(([k, v]) => enc.encode(`${k}=${v}\0`));
  const dv = () => new DataView(memory.buffer);
  const mem = () => new Uint8Array(memory.buffer);
  const str = (ptr, len) => dec.decode(mem().slice(ptr, ptr + len));

  // ---- talking to the page

  const readStdin = () => {
    Atomics.store(ctrl, 0, EMPTY);
    postMessage({ type: 'stdin' });
    Atomics.wait(ctrl, 0, EMPTY);
    const state = Atomics.load(ctrl, 0);
    if (state === DATA) return shared.slice(0, Atomics.load(ctrl, 1));
    if (state === INTERRUPT) throw new Exit(130);
    return null;
  };

  /** A system call: ask the page and sleep until it answers. Returns [value, bytes]. */
  const call = (name, a, payload) => {
    const parts = [];
    let msg = { type: 'call', call: name, args: a, bytes: payload };
    for (;;) {
      Atomics.store(cctrl, 0, 0);
      postMessage(msg);
      Atomics.wait(cctrl, 0, 0);
      const n = Atomics.load(cctrl, 1);
      parts.push(cdata.slice(0, n & 0x3fffffff));
      if (!(n & 0x40000000)) break;
      msg = { type: 'more' };
    }
    const all = parts.length === 1 ? parts[0] : concat(parts);
    const jl = new DataView(all.buffer, all.byteOffset).getUint32(0, true);
    return [JSON.parse(dec.decode(all.subarray(4, 4 + jl))), all.subarray(4 + jl)];
  };

  // ---- file descriptors

  const fds = new Map([
    [0, { kind: 'std' }], [1, { kind: 'std' }], [2, { kind: 'std' }],
    [3, { kind: 'dir', path: '/', preopen: '/' }],
    [4, { kind: 'dir', path: cwd, preopen: '.' }],
  ]);
  let nextFd = 5;

  /** The absolute path of `path` (in the program's memory) relative to directory fd `dirfd`. */
  const resolve = (dirfd, ptr, len) => {
    const d = fds.get(dirfd);
    if (!d) return [E.BADF];
    if (d.kind !== 'dir') return [E.NOTDIR];
    return [E.SUCCESS, normalize(str(ptr, len), d.path)];
  };

  const flush = (f) => {
    if (f.kind !== 'file' || !f.dirty || f.deleted) return E.SUCCESS;
    const [r] = call('write', { path: f.path }, f.data.slice(0, f.size));
    f.dirty = false;
    return r.errno ?? E.SUCCESS;
  };

  const grow = (f, need) => {
    if (need <= f.data.length) return;
    const bigger = new Uint8Array(Math.max(need, f.data.length * 2, 1024));
    bigger.set(f.data.subarray(0, f.size));
    f.data = bigger;
  };

  /** Walk an iovec list: fn(pointer, length) for each buffer. */
  const iovecs = (iovs, count, fn) => {
    let total = 0;
    for (let i = 0; i < count; i++) {
      const ptr = dv().getUint32(iovs + 8 * i, true);
      const len = dv().getUint32(iovs + 8 * i + 4, true);
      const n = fn(ptr, len);
      total += n;
      if (n < len) break;
    }
    return total;
  };

  const writeFilestat = (p, type, size, mtimeMs) => {
    const v = dv();
    for (let i = 0; i < 64; i += 8) v.setBigUint64(p + i, 0n, true);
    v.setBigUint64(p + 8, 1n, true);                       // inode
    v.setUint8(p + 16, type);                              // file type
    v.setBigUint64(p + 24, 1n, true);                      // links
    v.setBigUint64(p + 32, BigInt(size), true);            // size
    const t = BigInt(Math.round(mtimeMs || 0)) * 1000000n; // nanoseconds
    v.setBigUint64(p + 40, t, true); v.setBigUint64(p + 48, t, true); v.setBigUint64(p + 56, t, true);
  };

  // ---- helpers for arguments and environment

  const writeStrings = (list, ptrs, buf) => {
    for (let i = 0; i < list.length; i++) {
      dv().setUint32(ptrs + 4 * i, buf, true);
      mem().set(list[i], buf);
      buf += list[i].length;
    }
    return E.SUCCESS;
  };
  const sizes = (list, pCount, pSize) => {
    dv().setUint32(pCount, list.length, true);
    dv().setUint32(pSize, list.reduce((n, a) => n + a.length, 0), true);
    return E.SUCCESS;
  };

  const wasi = {
    args_sizes_get: (c, s) => sizes(args, c, s),
    args_get: (p, b) => writeStrings(args, p, b),
    environ_sizes_get: (c, s) => sizes(envs, c, s),
    environ_get: (p, b) => writeStrings(envs, p, b),

    // ---- reading and writing

    fd_write(fd, iovs, count, pWritten) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      let total;
      if (fd === 1 || fd === 2) {
        let text = '';
        total = iovecs(iovs, count, (ptr, len) => {
          text += decoders[fd].decode(mem().subarray(ptr, ptr + len), { stream: true });
          return len;
        });
        if (text) postMessage({ type: fd === 1 ? 'out' : 'err', data: text });
      } else if (f.kind === 'file' && f.write) {
        if (f.append) f.pos = f.size;
        total = iovecs(iovs, count, (ptr, len) => {
          grow(f, f.pos + len);
          f.data.set(mem().subarray(ptr, ptr + len), f.pos);
          f.pos += len;
          f.size = Math.max(f.size, f.pos);
          return len;
        });
        if (total) f.dirty = true;
      } else return f.kind === 'dir' ? E.ISDIR : E.BADF;
      dv().setUint32(pWritten, total, true);
      return E.SUCCESS;
    },

    fd_read(fd, iovs, count, pRead) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      let total = 0;
      if (fd === 0) {
        if (!leftover.length) {
          const chunk = readStdin();
          if (chunk === null) { dv().setUint32(pRead, 0, true); return E.SUCCESS; } // end of file
          leftover = chunk;
        }
        total = iovecs(iovs, count, (ptr, len) => {
          const n = Math.min(len, leftover.length);
          mem().set(leftover.subarray(0, n), ptr);
          leftover = leftover.subarray(n);
          return n;
        });
      } else if (f.kind === 'file' && f.read) {
        total = iovecs(iovs, count, (ptr, len) => {
          const n = Math.max(0, Math.min(len, f.size - f.pos));
          mem().set(f.data.subarray(f.pos, f.pos + n), ptr);
          f.pos += n;
          return n;
        });
      } else return f.kind === 'dir' ? E.ISDIR : E.BADF;
      dv().setUint32(pRead, total, true);
      return E.SUCCESS;
    },

    fd_pread(fd, iovs, count, offset, pRead) {
      const f = fds.get(fd);
      if (!f || f.kind !== 'file' || !f.read) return f ? E.SPIPE : E.BADF;
      let pos = Number(offset);
      const total = iovecs(iovs, count, (ptr, len) => {
        const n = Math.max(0, Math.min(len, f.size - pos));
        mem().set(f.data.subarray(pos, pos + n), ptr);
        pos += n;
        return n;
      });
      dv().setUint32(pRead, total, true);
      return E.SUCCESS;
    },

    fd_seek(fd, offset, whence, pNew) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      if (f.kind !== 'file') return f.kind === 'dir' ? E.ISDIR : E.SPIPE;
      const base = whence === 0 ? 0 : whence === 1 ? f.pos : f.size;
      const pos = base + Number(offset);
      if (pos < 0) return E.INVAL;
      f.pos = pos;
      dv().setBigUint64(pNew, BigInt(pos), true);
      return E.SUCCESS;
    },
    fd_tell(fd, p) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      if (f.kind !== 'file') return E.SPIPE;
      dv().setBigUint64(p, BigInt(f.pos), true);
      return E.SUCCESS;
    },

    // ---- opening and closing

    fd_prestat_get(fd, p) {
      const f = fds.get(fd);
      if (!f?.preopen) return E.BADF;
      dv().setUint8(p, 0); // a directory
      dv().setUint32(p + 4, enc.encode(f.preopen).length, true);
      return E.SUCCESS;
    },
    fd_prestat_dir_name(fd, p, len) {
      const f = fds.get(fd);
      if (!f?.preopen) return E.BADF;
      mem().set(enc.encode(f.preopen).subarray(0, len), p);
      return E.SUCCESS;
    },

    path_open(dirfd, _dirflags, ptr, len, oflags, rightsBase, _rightsInh, fdflags, pFd) {
      const [err, path] = resolve(dirfd, ptr, len);
      if (err) return err;
      const trunc = !!(oflags & OFLAGS.TRUNC);
      const create = !!(oflags & OFLAGS.CREAT);
      const write = (BigInt(rightsBase) & RIGHT_FD_WRITE) !== 0n || trunc || !!(fdflags & FDFLAGS_APPEND);
      const read = (BigInt(rightsBase) & RIGHT_FD_READ) !== 0n || !write;
      const [r, content] = call('open', {
        path, create, trunc, write,
        excl: !!(oflags & OFLAGS.EXCL), directory: !!(oflags & OFLAGS.DIRECTORY),
      });
      if (r.errno) return r.errno;
      const fd = nextFd++;
      if (r.type === 'dir') fds.set(fd, { kind: 'dir', path });
      else {
        fds.set(fd, {
          kind: 'file', path, read, write, append: !!(fdflags & FDFLAGS_APPEND),
          data: new Uint8Array(content), size: content.length, pos: 0, dirty: false, mtime: r.mtime,
        });
      }
      dv().setUint32(pFd, fd, true);
      return E.SUCCESS;
    },

    fd_close(fd) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      const r = flush(f);
      if (fd > 2) fds.delete(fd);
      return r;
    },
    fd_sync: (fd) => (fds.has(fd) ? flush(fds.get(fd)) : E.BADF),
    fd_datasync: (fd) => (fds.has(fd) ? flush(fds.get(fd)) : E.BADF),
    fd_renumber(from, to) {
      if (!fds.has(from)) return E.BADF;
      if (fds.has(to)) wasi.fd_close(to);
      fds.set(to, fds.get(from));
      fds.delete(from);
      return E.SUCCESS;
    },

    // ---- information about files

    fd_fdstat_get(fd, p) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      const v = dv();
      v.setUint8(p, f.kind === 'std' ? FILETYPE.chardev : FILETYPE[f.kind]);
      v.setUint16(p + 2, f.append ? FDFLAGS_APPEND : 0, true);
      v.setBigUint64(p + 8, ALL_RIGHTS, true);
      v.setBigUint64(p + 16, ALL_RIGHTS, true);
      return E.SUCCESS;
    },
    fd_fdstat_set_flags: (fd) => (fds.has(fd) ? E.SUCCESS : E.BADF),

    fd_filestat_get(fd, p) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      if (f.kind === 'std') writeFilestat(p, FILETYPE.chardev, 0, 0);
      else if (f.kind === 'file') writeFilestat(p, FILETYPE.file, f.size, f.mtime);
      else {
        const [r] = call('stat', { path: f.path });
        if (r.errno) return r.errno;
        writeFilestat(p, FILETYPE.dir, 0, r.mtime);
      }
      return E.SUCCESS;
    },
    path_filestat_get(dirfd, _flags, ptr, len, p) {
      const [err, path] = resolve(dirfd, ptr, len);
      if (err) return err;
      const [r] = call('stat', { path });
      if (r.errno) return r.errno;
      writeFilestat(p, FILETYPE[r.type], r.size, r.mtime);
      return E.SUCCESS;
    },
    fd_filestat_set_size(fd, size) {
      const f = fds.get(fd);
      if (!f || f.kind !== 'file' || !f.write) return E.BADF;
      const n = Number(size);
      grow(f, n);
      if (n > f.size) f.data.fill(0, f.size, n);
      f.size = n;
      f.pos = Math.min(f.pos, n);
      f.dirty = true;
      return E.SUCCESS;
    },
    fd_filestat_set_times: () => E.SUCCESS,
    path_filestat_set_times: () => E.SUCCESS,
    fd_advise: () => E.SUCCESS,
    fd_allocate: () => E.SUCCESS,

    // ---- directories

    fd_readdir(fd, buf, bufLen, cookie, pUsed) {
      const f = fds.get(fd);
      if (!f) return E.BADF;
      if (f.kind !== 'dir') return E.NOTDIR;
      const [r] = call('readdir', { path: f.path });
      if (r.errno) return r.errno;
      const entries = [['.', 'dir'], ['..', 'dir'], ...r.entries];
      // each entry: next cookie (8 bytes), inode (8), name length (4), type (1), 3 unused, name
      const out = [];
      for (let i = Number(cookie); i < entries.length; i++) {
        const name = enc.encode(entries[i][0]);
        const d = new Uint8Array(24 + name.length);
        const v = new DataView(d.buffer);
        v.setBigUint64(0, BigInt(i + 1), true);
        v.setBigUint64(8, BigInt(i + 1), true);
        v.setUint32(16, name.length, true);
        v.setUint8(20, FILETYPE[entries[i][1]]);
        d.set(name, 24);
        out.push(d);
      }
      const all = concat(out);
      const n = Math.min(all.length, bufLen); // a full buffer tells the program to ask again
      mem().set(all.subarray(0, n), buf);
      dv().setUint32(pUsed, n, true);
      return E.SUCCESS;
    },

    path_create_directory(dirfd, ptr, len) {
      const [err, path] = resolve(dirfd, ptr, len);
      return err || (call('mkdir', { path })[0].errno ?? E.SUCCESS);
    },
    path_remove_directory(dirfd, ptr, len) {
      const [err, path] = resolve(dirfd, ptr, len);
      return err || (call('rmdir', { path })[0].errno ?? E.SUCCESS);
    },
    path_unlink_file(dirfd, ptr, len) {
      const [err, path] = resolve(dirfd, ptr, len);
      if (err) return err;
      const r = call('unlink', { path })[0].errno ?? E.SUCCESS;
      // A file deleted while open stays usable, but is not saved when closed
      // (compilers do this with their temporary files).
      if (!r) for (const f of fds.values()) if (f.kind === 'file' && f.path === path) f.deleted = true;
      return r;
    },
    path_rename(fd1, p1, l1, fd2, p2, l2) {
      const [e1, from] = resolve(fd1, p1, l1);
      const [e2, to] = resolve(fd2, p2, l2);
      if (e1 || e2) return e1 || e2;
      const r = call('rename', { from, to })[0].errno ?? E.SUCCESS;
      if (!r) for (const f of fds.values()) { // open files follow their new name
        if (f.path === from) f.path = to;
        else if (f.path?.startsWith(from + '/')) f.path = to + f.path.slice(from.length);
      }
      return r;
    },

    // ---- the rest

    proc_exit(code) { throw new Exit(code); },

    clock_res_get(_id, p) { dv().setBigUint64(p, 1000n, true); return E.SUCCESS; },
    clock_time_get(id, _precision, p) {
      const ms = id === 0 ? Date.now() : performance.now();
      dv().setBigUint64(p, BigInt(Math.round(ms * 1e6)), true);
      return E.SUCCESS;
    },
    random_get(p, len) {
      for (let off = 0; off < len; off += 65536) {
        crypto.getRandomValues(mem().subarray(p + off, p + Math.min(len, off + 65536)));
      }
      return E.SUCCESS;
    },
    sched_yield: () => E.SUCCESS,
  };

  // Any other WASI function answers "not implemented".
  const imports = {
    wasi_snapshot_preview1: new Proxy(wasi, {
      get: (t, name) => t[name] ?? (() => E.NOSYS),
    }),
  };

  let code = 0;
  try {
    const { instance } = await WebAssembly.instantiate(bytes, imports);
    memory = instance.exports.memory;
    if (typeof instance.exports._start !== 'function') {
      postMessage({ type: 'err', data: `${argv[0]}: not a WASI program (no _start function)\n` });
      code = 126;
    } else {
      instance.exports._start();
    }
  } catch (err) {
    if (err instanceof Exit) code = err.code;
    else {
      postMessage({ type: 'err', data: `${argv[0]}: ${err instanceof WebAssembly.RuntimeError ? 'crashed: ' : ''}${err.message}\n` });
      code = err instanceof WebAssembly.RuntimeError ? 134 : 126;
    }
  }
  // Like the operating system does when a program ends: save the files it left open.
  if (code !== 130) for (const f of fds.values()) flush(f);
  postMessage({ type: 'exit', code });
};

function concat(parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return all;
}
