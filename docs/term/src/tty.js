// The terminal device. It sits between xterm.js (the screen + keyboard) and the
// programs, and works in one of four modes:
//   line   - the shell is reading a command line (full line editor, history, completion)
//   cooked - a program reads stdin: simple echo + backspace, Enter sends the line,
//            Ctrl+D = end of file, Ctrl+C = interrupt
//   raw    - a full-screen program (nano) receives every key press itself
//   busy   - a program runs without reading: keys are kept as type-ahead,
//            Ctrl+C interrupts the program

export class InterruptError extends Error {
  constructor() { super('Interrupted'); this.name = 'InterruptError'; }
}

/** Split terminal input into single keys / escape sequences. */
export function splitKeys(data) {
  const keys = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i];
    if (c === '\x1b' && (data[i + 1] === '[' || data[i + 1] === 'O')) {
      let j = i + 2;
      while (j < data.length && !/[@-~]/.test(data[j])) j++;
      keys.push(data.slice(i, j + 1));
      i = j + 1;
    } else if (c === '\x1b' && i + 1 < data.length) {
      keys.push(data.slice(i, i + 2)); // Alt+key
      i += 2;
    } else {
      const cp = data.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      keys.push(ch);
      i += ch.length;
    }
  }
  return keys;
}

export const visibleLength = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').length;
const isPrintable = (k) => k.length >= 1 && k[0] !== '\x1b' && k.codePointAt(0) >= 32 && k !== '\x7f';

export class Tty {
  constructor(term) {
    this.term = term;
    this.handler = null;     // current key consumer
    this.pending = '';       // type-ahead typed while a program was busy
    this.onInterrupt = null; // set by the kernel while a program is running
    this.onWrite = null;     // sees everything written (WebTerm's "output" event)
    term.onData((d) => this.input(d));
  }

  get cols() { return this.term.cols; }
  get rows() { return this.term.rows; }
  write(s) { this.term.write(s); this.onWrite?.(s); }

  /** Resolves once everything written so far has been displayed. */
  flush() { return new Promise((r) => this.term.write('', r)); }

  /** Current cursor column (only exact after flush()). */
  cursorX() { return this.term.buffer.active.cursorX; }

  input(data) {
    if (this.handler) { this.handler(data); return; }
    // busy mode
    const i = data.indexOf('\x03');
    if (i >= 0) {
      this.pending = '';
      this.write('^C');
      this.onInterrupt?.();
    } else {
      this.pending += data;
    }
  }

  takePending() { const p = this.pending; this.pending = ''; return p; }

  /** Give every key press to `handler` until the returned function is called. */
  setRaw(handler) {
    this.pending = '';
    this.handler = handler;
    return () => { if (this.handler === handler) this.handler = null; };
  }

  /**
   * Line editor used by the shell.
   * Resolves to the line, or null if the user pressed Ctrl+C.
   */
  readLine({ prompt = '', history = [], complete = null } = {}) {
    return new Promise((resolve) => {
      const t = this;
      // A prompt on several lines: print the first lines once, edit after the last one.
      const nl = prompt.lastIndexOf('\n');
      if (nl >= 0) { t.write(prompt.slice(0, nl + 1)); prompt = prompt.slice(nl + 1); }
      const plen = visibleLength(prompt);
      let buf = '';
      let pos = 0;
      let shown = 0;              // cursor index (in buf) currently displayed
      let hIndex = history.length;
      let draft = '';
      let busy = false;           // waiting for async completion
      let queue = '';

      const render = () => {
        const cols = t.cols;
        let s = '';
        const up = Math.floor((plen + shown) / cols);
        if (up) s += `\x1b[${up}A`;
        s += '\r\x1b[J' + prompt + buf;
        const end = plen + buf.length;
        if (end > 0 && end % cols === 0) s += ' \r';
        const target = plen + pos;
        const dy = Math.floor(end / cols) - Math.floor(target / cols);
        if (dy) s += `\x1b[${dy}A`;
        s += '\r';
        if (target % cols) s += `\x1b[${target % cols}C`;
        shown = pos;
        t.write(s);
      };

      const finish = (value, rest) => {
        pos = buf.length; render();
        t.write('\r\n');
        t.handler = null;
        t.pending = rest + t.pending;
        resolve(value);
      };

      const insert = (s) => { buf = buf.slice(0, pos) + s + buf.slice(pos); pos += s.length; };

      const doComplete = async () => {
        if (!complete) return;
        busy = true;
        try {
          const res = await complete(buf.slice(0, pos));
          if (!res) return;
          if (res.insert) insert(res.insert);
          if (res.list && res.list.length) {
            pos = buf.length; render();
            t.write('\r\n' + formatColumns(res.list, t.cols) + '\r\n');
            shown = 0;
          }
          render();
        } finally {
          busy = false;
          if (queue) { const q = queue; queue = ''; handle(q); }
        }
      };

      const handle = (data) => {
        if (busy) { queue += data; return; }
        const keys = splitKeys(data);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const rest = () => keys.slice(i + 1).join('');
          switch (k) {
            case '\r': case '\n':
              finish(buf, rest()); return;
            case '\x03':
              pos = buf.length; render();
              t.write('^C\r\n'); t.handler = null; resolve(null); return;
            case '\x7f': case '\b':
              if (pos > 0) { buf = buf.slice(0, pos - 1) + buf.slice(pos); pos--; }
              break;
            case '\x1b[3~':
              buf = buf.slice(0, pos) + buf.slice(pos + 1);
              break;
            case '\x1b[D': case '\x02': if (pos > 0) pos--; break;
            case '\x1b[C': case '\x06': if (pos < buf.length) pos++; break;
            case '\x1b[H': case '\x1bOH': case '\x1b[1~': case '\x01': pos = 0; break;
            case '\x1b[F': case '\x1bOF': case '\x1b[4~': case '\x05': pos = buf.length; break;
            case '\x1b[A':
              if (hIndex > 0) {
                if (hIndex === history.length) draft = buf;
                buf = history[--hIndex]; pos = buf.length;
              }
              break;
            case '\x1b[B':
              if (hIndex < history.length) {
                hIndex++;
                buf = hIndex === history.length ? draft : history[hIndex];
                pos = buf.length;
              }
              break;
            case '\x15': buf = buf.slice(pos); pos = 0; break;          // Ctrl+U
            case '\x0b': buf = buf.slice(0, pos); break;                // Ctrl+K
            case '\x17': {                                              // Ctrl+W
              const m = buf.slice(0, pos).match(/\S*\s*$/);
              const start = pos - m[0].length;
              buf = buf.slice(0, start) + buf.slice(pos); pos = start;
              break;
            }
            case '\x0c':                                                // Ctrl+L
              t.write('\x1b[2J\x1b[3J\x1b[H'); shown = 0; break;
            case '\t':
              queue = rest();
              doComplete();
              return;
            default:
              if (isPrintable(k)) insert(k);
          }
        }
        render();
      };

      t.write(prompt);
      t.handler = handle;
      const p = t.takePending();
      if (p) handle(p);
    });
  }

  /**
   * Canonical ("cooked") input for programs reading stdin.
   * Resolves to a line ending with "\n", or to null at end of file (Ctrl+D).
   * Rejects with InterruptError on Ctrl+C.
   */
  readCooked() {
    return new Promise((resolve, reject) => {
      const t = this;
      let line = '';
      const handle = (data) => {
        const keys = splitKeys(data);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (k === '\r' || k === '\n') {
            t.write('\r\n');
            t.handler = null;
            t.pending = keys.slice(i + 1).join('') + t.pending;
            resolve(line + '\n');
            return;
          }
          if (k === '\x04') {
            t.handler = null;
            t.pending = keys.slice(i + 1).join('') + t.pending;
            resolve(line === '' ? null : line);
            return;
          }
          if (k === '\x03') {
            t.write('^C\r\n');
            t.handler = null;
            t.pending = '';
            t.onInterrupt?.();
            reject(new InterruptError());
            return;
          }
          if (k === '\x7f' || k === '\b') {
            if (line) {
              const chars = [...line];
              chars.pop();
              line = chars.join('');
              t.write('\b \b');
            }
          } else if (isPrintable(k)) {
            line += k;
            t.write(k);
          }
        }
      };
      t.handler = handle;
      const p = t.takePending();
      if (p) handle(p);
    });
  }
}

/** Lay out names in columns like `ls` does. */
export function formatColumns(items, width, colorize = (s) => s) {
  if (!items.length) return '';
  const w = Math.max(...items.map((s) => s.length)) + 2;
  const perRow = Math.max(1, Math.floor(width / w));
  const rows = Math.ceil(items.length / perRow);
  const lines = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < perRow; c++) {
      const i = c * rows + r;
      if (i >= items.length) continue;
      const last = c === perRow - 1 || (c + 1) * rows + r >= items.length;
      line += colorize(items[i]) + (last ? '' : ' '.repeat(w - items[i].length));
    }
    lines.push(line);
  }
  return lines.join('\r\n');
}
