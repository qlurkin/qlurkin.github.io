// The page side of Python's turtle module (see workers/turtle.py): a window
// with a canvas, where the commands sent by Python are drawn one after the
// other, each move or turn animated over the time Python asked for.
//
// Python waits for the commands that take time (a "call", answered when the
// drawing has caught up); the others arrive as plain messages. Coordinates are
// turtle coordinates: (0, 0) in the middle, y going up, headings in degrees
// counterclockwise from east.
//
// Drawings are kept as a list of items (lines, fills, dots, texts, stamps),
// so that one turtle's drawings can be cleared, and are "baked" into an
// offscreen canvas as they come. A fill must appear below the lines drawn
// after its begin_fill, so while one is open, the next items wait unbaked.

const circle = Array.from({ length: 20 }, (_, i) => [10 * Math.sin(i * Math.PI / 10), 10 * Math.cos(i * Math.PI / 10)]);
// CPython's turtle shapes; their front is towards +y
const SHAPES = {
  classic: [[0, 0], [-5, -9], [0, -7], [5, -9]],
  arrow: [[-10, 0], [10, 0], [0, 10]],
  turtle: [[0, 16], [-2, 14], [-1, 10], [-4, 7], [-7, 9], [-9, 8], [-6, 5], [-7, 1], [-5, -3], [-8, -6],
    [-6, -8], [-4, -5], [0, -7], [4, -5], [6, -8], [8, -6], [5, -3], [7, 1], [6, 5], [9, 8], [7, 9],
    [4, 7], [1, 10], [2, 14]],
  circle,
  square: [[10, -10], [10, 10], [-10, 10], [-10, -10]],
  triangle: [[10, -5.77], [0, 11.55], [-10, -5.77]],
  blank: [],
};

export class TurtleHost {
  constructor(wm) {
    this.wm = wm;
    this.win = null;
    this.queue = [];     // commands not drawn yet
    this.waiters = [];   // { seq, resolve }: answered when the command `seq` is drawn
    this.seq = 0;        // number of the last command received
    this.done = 0;       // number of the last command drawn
    this.anim = null;    // the command being animated: { cmd, start }
    this.scheduled = false;
    this.alive = false;  // a window is open, or about to be (its 'open' is queued)
  }

  /** A command that needs no answer. */
  post(cmd) {
    if (cmd.op === 'open') this.alive = true;
    else if (!this.alive) return; // the window was closed
    this.queue.push({ ...cmd, seq: ++this.seq });
    this.schedule();
  }

  /** A command Python waits for: the answer comes when it is drawn. */
  call(cmd) {
    if (!this.alive) return Promise.resolve({ closed: true });
    if (cmd.op === 'now') return Promise.resolve({ now: performance.now() });
    return new Promise((resolve) => {
      if (cmd.op === 'click') {
        // exitonclick(): wait for a click on the drawing, then close the window
        this.post({ op: 'click' });
        this.waiters.push({ seq: Infinity, resolve }); // answered when the window is closed
        return;
      }
      this.post(cmd);
      this.waiters.push({ seq: this.seq, resolve, cmd });
    });
  }

  /** Ctrl+C: draw everything at once and let Python go (it then stops). */
  interrupt() {
    while (this.queue.length) this.apply(this.queue.shift(), 1);
    this.anim = null;
    this.done = this.seq;
    this.render();
    for (const w of this.waiters) w.resolve({});
    this.waiters = [];
  }

  schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    // a hidden tab gets no animation frames: go on with timers
    if (document.hidden) setTimeout(() => this.frame(), 16);
    else requestAnimationFrame(() => this.frame());
  }

  frame() {
    this.scheduled = false;
    const now = performance.now();
    let count = 0;
    while (this.queue.length && count++ < 20000) {
      const cmd = this.queue[0];
      const length = cmd.op === 'sleep' ? Math.max(0, cmd.until - now) : (cmd.dur || 0);
      if (length > 0 && !document.hidden) {
        if (!this.anim || this.anim.cmd !== cmd) this.anim = { cmd, start: now };
        const p = (now - this.anim.start) / length;
        if (p < 1) { this.apply(cmd, p); break; }
      }
      this.anim = null;
      this.queue.shift();
      this.apply(cmd, 1);
      this.done = cmd.seq;
    }
    if (this.dirty) this.render();
    this.answer();
    if (this.queue.length) this.schedule();
  }

  answer() {
    this.waiters = this.waiters.filter((w) => {
      if (w.seq > this.done && this.queue.length) return true;
      if (w.seq === Infinity && this.win) return true;
      let r = {};
      if (w.cmd?.op === 'setup') r = { width: this.width, height: this.height };
      w.resolve(r);
      return false;
    });
  }

  // ---------------------------------------------------------------- commands

  /** Do a command; p < 1: only a part of it (animation). */
  apply(cmd, p) {
    const t = this.turtles?.get(cmd.id);
    switch (cmd.op) {
      case 'open': this.open(cmd); break;
      case 'setup': this.resize(cmd.width, cmd.height); break;
      case 'bg': this.bg = cmd.color; break;
      case 'title': this.win?.setTitle(cmd.text); break;
      case 'tracer': this.tracing = cmd.on; break;
      case 'update': this.forced = true; break;
      case 'close': this.win?.close(); return;
      case 'click': // exitonclick(): a click on the drawing closes the window
        this.canvas.addEventListener('click', () => this.win?.close(), { once: true });
        break;
      case 'shape': this.shapes[cmd.name] = cmd.points; break;
      case 'turtle': {
        const { op, seq, id, ...props } = cmd;
        this.turtles.set(id, { ...this.turtles.get(id), ...props });
        break;
      }
      case 'line':
        if (!t) break;
        if (p < 1) {
          t.x = cmd.x0 + (cmd.x1 - cmd.x0) * p;
          t.y = cmd.y0 + (cmd.y1 - cmd.y0) * p;
          this.partial = cmd.color ? { ...cmd, x1: t.x, y1: t.y } : null;
        } else {
          t.x = cmd.x1; t.y = cmd.y1; t.heading = cmd.heading;
          this.partial = null;
          if (cmd.color && (cmd.x0 !== cmd.x1 || cmd.y0 !== cmd.y1)) this.add({ kind: 'line', ...cmd });
        }
        break;
      case 'turn':
        if (t) t.heading = cmd.from + (cmd.to - cmd.from) * p;
        break;
      case 'dot': this.add({ kind: 'dot', ...cmd }); break;
      case 'text': this.add({ kind: 'text', ...cmd }); break;
      case 'stamp': if (t) this.add({ kind: 'stamp', id: cmd.id, stamp: cmd.stamp, sprite: { ...t, visible: true } }); break;
      case 'clearstamp': this.remove((it) => it.stamp === cmd.stamp); break;
      case 'clearstamps': {
        const mine = this.items.filter((it) => it.kind === 'stamp' && it.id === cmd.id);
        const gone = new Set(cmd.n == null ? mine : cmd.n >= 0 ? mine.slice(0, cmd.n) : mine.slice(cmd.n));
        this.remove((it) => gone.has(it));
        break;
      }
      case 'begin_fill': {
        const item = { kind: 'fill', id: cmd.id, points: null };
        this.fills.set(cmd.id, item);
        this.add(item);
        break;
      }
      case 'end_fill': {
        const item = this.fills.get(cmd.id);
        if (!item) break;
        item.points = cmd.points;
        item.color = cmd.color;
        this.fills.delete(cmd.id);
        if (!this.fills.size) { for (const it of this.pending) this.draw(this.bctx, it); this.pending = []; }
        break;
      }
      case 'clear':
        if (cmd.id == null) { this.items = []; this.turtles.clear(); this.fills.clear(); }
        else { this.fills.delete(cmd.id); }
        this.remove((it) => cmd.id == null || it.id === cmd.id);
        break;
      default: break; // wait, sleep: nothing to draw
    }
    this.dirty = true;
  }

  add(item) {
    this.items.push(item);
    if (this.fills.size) this.pending.push(item);
    else this.draw(this.bctx, item);
  }

  /** Remove items, and draw the others again. */
  remove(test) {
    this.items = this.items.filter((it) => !test(it));
    this.bake();
  }

  bake() {
    this.bctx.save();
    this.bctx.setTransform(1, 0, 0, 1, 0, 0);
    this.bctx.clearRect(0, 0, this.baked.width, this.baked.height);
    this.bctx.restore();
    this.pending = [];
    let open = false;
    for (const it of this.items) {
      if (it.kind === 'fill' && !it.points) open = true;
      if (open) this.pending.push(it); else this.draw(this.bctx, it);
    }
  }

  // ---------------------------------------------------------------- the window

  open({ width, height, title, bg }) {
    const reuse = this.win && !this.win.closed;
    const size = this.size(width, height);
    this.width = size.width; this.height = size.height;
    if (!reuse) {
      this.win = this.wm.open({ title, width: this.width, height: this.height, key: 'turtle' });
      this.win.onClose(() => this.closed());
    } else {
      this.win.setTitle(title);
    }
    this.bg = bg;
    this.tracing = true;
    this.items = []; this.pending = []; this.fills = new Map();
    this.turtles = new Map();
    this.shapes = { ...SHAPES };
    this.partial = null;
    this.makeCanvas();
  }

  size(width, height) {
    // like CPython's setup(): a float up to 1 is a part of the screen
    const w = width <= 1 ? Math.round(window.innerWidth * width) : Math.round(width);
    const h = height <= 1 ? Math.round(window.innerHeight * height) : Math.round(height);
    return { width: Math.max(50, w), height: Math.max(50, h) };
  }

  resize(width, height) {
    const size = this.size(width, height);
    this.width = size.width; this.height = size.height;
    const body = this.win.body;
    const scale = Math.min(1, (window.innerWidth - 40) / this.width, (window.innerHeight - 80) / this.height);
    body.style.width = `${Math.round(this.width * scale)}px`;
    body.style.height = `${Math.round(this.height * scale)}px`;
    this.makeCanvas();
    this.bake();
  }

  makeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const make = () => {
      const c = document.createElement('canvas');
      c.width = Math.round(this.width * dpr);
      c.height = Math.round(this.height * dpr);
      const ctx = c.getContext('2d');
      ctx.setTransform(dpr, 0, 0, -dpr, c.width / 2, c.height / 2); // turtle coordinates
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      return [c, ctx];
    };
    [this.canvas, this.ctx] = make();
    [this.baked, this.bctx] = make();
    this.canvas.className = 'wm-canvas';
    this.win.body.replaceChildren(this.canvas);
    this.dirty = true;
  }

  closed() {
    this.win = null;
    this.alive = false;
    this.queue = [];
    this.anim = null;
    for (const w of this.waiters) w.resolve({ closed: true });
    this.waiters = [];
  }

  // ---------------------------------------------------------------- drawing

  render() {
    if (!this.win || (!this.tracing && !this.forced)) return;
    this.forced = false;
    this.dirty = false;
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.fillStyle = this.bg;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.baked, 0, 0);
    ctx.restore();
    for (const it of this.pending) this.draw(ctx, it);
    if (this.partial) this.draw(ctx, { kind: 'line', ...this.partial });
    for (const t of this.turtles.values()) if (t.visible) this.sprite(ctx, t);
  }

  draw(ctx, it) {
    switch (it.kind) {
      case 'line':
        ctx.strokeStyle = it.color;
        ctx.lineWidth = Math.max(it.width, 0.5);
        ctx.beginPath();
        ctx.moveTo(it.x0, it.y0);
        ctx.lineTo(it.x1, it.y1);
        ctx.stroke();
        break;
      case 'fill':
        if (!it.points || it.points.length < 3) break;
        ctx.fillStyle = it.color;
        ctx.beginPath();
        it.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
        ctx.fill('evenodd');
        break;
      case 'dot':
        ctx.fillStyle = it.color;
        ctx.beginPath();
        ctx.arc(it.x, it.y, it.size / 2, 0, 2 * Math.PI);
        ctx.fill();
        break;
      case 'text':
        ctx.save();
        ctx.translate(it.x, it.y);
        ctx.scale(1, -1);
        ctx.font = it.font;
        ctx.fillStyle = it.color;
        ctx.textAlign = it.align === 'center' ? 'center' : it.align === 'right' ? 'right' : 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(it.text, 0, 0);
        ctx.restore();
        break;
      case 'stamp':
        this.sprite(ctx, it.sprite);
        break;
      default: break;
    }
  }

  /** The turtle itself: its shape, turned towards its heading. */
  sprite(ctx, t) {
    const poly = this.shapes[t.shape] ?? SHAPES.classic;
    if (!poly.length) return;
    const [wid, len, outline] = t.stretch ?? [1, 1, 1];
    const h = (t.heading * Math.PI) / 180;
    const e0 = Math.cos(h), e1 = Math.sin(h);
    ctx.beginPath();
    poly.forEach(([px, py], i) => {
      const x = px * wid, y = py * len;
      const X = t.x + e1 * x + e0 * y, Y = t.y - e0 * x + e1 * y;
      if (i) ctx.lineTo(X, Y); else ctx.moveTo(X, Y);
    });
    ctx.closePath();
    ctx.fillStyle = t.fill;
    ctx.fill();
    ctx.strokeStyle = t.pen;
    ctx.lineWidth = outline;
    ctx.stroke();
  }
}
