// Runs a WebAssembly binary that follows WASI ("WebAssembly System Interface",
// preview 1). WASI is to WebAssembly what system calls are to a native program:
// the binary imports functions such as fd_write (write bytes to a file
// descriptor) and this file provides them.
//
// Implemented: arguments, environment, stdin/stdout/stderr, clocks, random,
// proc_exit. Not implemented (yet): access to files ("preopened directories").

const EMPTY = 0, DATA = 1, INTERRUPT = 3;
const ERRNO = { SUCCESS: 0, BADF: 8, INVAL: 28, NOSYS: 52, SPIPE: 70 };

class Exit { constructor(code) { this.code = code; } }

onmessage = async (e) => {
  const { bytes, argv, env, ctrl: ctrlBuf, data: dataBuf } = e.data;
  const ctrl = new Int32Array(ctrlBuf);
  const shared = new Uint8Array(dataBuf);
  const enc = new TextEncoder();
  const decoders = { 1: new TextDecoder(), 2: new TextDecoder() };
  let leftover = new Uint8Array(0);
  let memory;

  const args = argv.map((a) => enc.encode(a + '\0'));
  const envs = Object.entries(env).map(([k, v]) => enc.encode(`${k}=${v}\0`));
  const dv = () => new DataView(memory.buffer);
  const mem = () => new Uint8Array(memory.buffer);

  const readStdin = () => {
    Atomics.store(ctrl, 0, EMPTY);
    postMessage({ type: 'stdin' });
    Atomics.wait(ctrl, 0, EMPTY);
    const state = Atomics.load(ctrl, 0);
    if (state === DATA) return shared.slice(0, Atomics.load(ctrl, 1));
    if (state === INTERRUPT) throw new Exit(130);
    return null;
  };

  const writeStrings = (list, ptrs, buf) => {
    for (let i = 0; i < list.length; i++) {
      dv().setUint32(ptrs + 4 * i, buf, true);
      mem().set(list[i], buf);
      buf += list[i].length;
    }
    return ERRNO.SUCCESS;
  };
  const sizes = (list, pCount, pSize) => {
    dv().setUint32(pCount, list.length, true);
    dv().setUint32(pSize, list.reduce((n, a) => n + a.length, 0), true);
    return ERRNO.SUCCESS;
  };

  const wasi = {
    args_sizes_get: (c, s) => sizes(args, c, s),
    args_get: (p, b) => writeStrings(args, p, b),
    environ_sizes_get: (c, s) => sizes(envs, c, s),
    environ_get: (p, b) => writeStrings(envs, p, b),

    fd_write(fd, iovs, iovsLen, pWritten) {
      if (fd !== 1 && fd !== 2) return ERRNO.BADF;
      let total = 0, text = '';
      for (let i = 0; i < iovsLen; i++) {
        const ptr = dv().getUint32(iovs + 8 * i, true);
        const len = dv().getUint32(iovs + 8 * i + 4, true);
        text += decoders[fd].decode(mem().subarray(ptr, ptr + len), { stream: true });
        total += len;
      }
      if (text) postMessage({ type: fd === 1 ? 'out' : 'err', data: text });
      dv().setUint32(pWritten, total, true);
      return ERRNO.SUCCESS;
    },

    fd_read(fd, iovs, iovsLen, pRead) {
      if (fd !== 0) return ERRNO.BADF;
      if (!leftover.length) {
        const chunk = readStdin();
        if (chunk === null) { dv().setUint32(pRead, 0, true); return ERRNO.SUCCESS; } // end of file
        leftover = chunk;
      }
      let total = 0;
      for (let i = 0; i < iovsLen && leftover.length; i++) {
        const ptr = dv().getUint32(iovs + 8 * i, true);
        const len = dv().getUint32(iovs + 8 * i + 4, true);
        const n = Math.min(len, leftover.length);
        mem().set(leftover.subarray(0, n), ptr);
        leftover = leftover.subarray(n);
        total += n;
      }
      dv().setUint32(pRead, total, true);
      return ERRNO.SUCCESS;
    },

    fd_fdstat_get(fd, p) {
      if (fd > 2) return ERRNO.BADF;
      const v = dv();
      v.setUint8(p, 2);               // filetype: character device (a terminal)
      v.setUint16(p + 2, 0, true);    // flags
      v.setBigUint64(p + 8, 0xffffffffffffffffn, true);  // rights
      v.setBigUint64(p + 16, 0xffffffffffffffffn, true); // inherited rights
      return ERRNO.SUCCESS;
    },
    fd_close: () => ERRNO.SUCCESS,
    fd_seek: () => ERRNO.SPIPE,
    fd_prestat_get: () => ERRNO.BADF,       // no preopened directories
    fd_prestat_dir_name: () => ERRNO.BADF,

    proc_exit(code) { throw new Exit(code); },

    clock_res_get(id, p) { dv().setBigUint64(p, 1000n, true); return ERRNO.SUCCESS; },
    clock_time_get(id, precision, p) {
      const ms = id === 0 ? Date.now() : performance.now();
      dv().setBigUint64(p, BigInt(Math.round(ms * 1e6)), true);
      return ERRNO.SUCCESS;
    },
    random_get(p, len) {
      for (let off = 0; off < len; off += 65536) {
        crypto.getRandomValues(mem().subarray(p + off, p + Math.min(len, off + 65536)));
      }
      return ERRNO.SUCCESS;
    },
    sched_yield: () => ERRNO.SUCCESS,
  };

  // Any other WASI function answers "not implemented".
  const imports = {
    wasi_snapshot_preview1: new Proxy(wasi, {
      get: (t, name) => t[name] ?? (() => ERRNO.NOSYS),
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
  postMessage({ type: 'exit', code });
};
