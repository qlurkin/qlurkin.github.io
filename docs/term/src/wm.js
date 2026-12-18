// A small window system over the terminal: windows that programs open to show
// graphics (matplotlib figures, and later turtle drawings). They can be moved
// by their title bar, resized by their bottom-right corner, and closed with ×.
// The keyboard stays with the terminal.
//
// Programs reach it through sys.gui (see kernel.js); Python sends its figures
// as messages from its worker (see runtime.js and workers/webterm_mpl.py).

export class WindowManager {
  /** focusTerminal(): give the keyboard back to the terminal. */
  constructor({ focusTerminal = () => {}, parent = document.body } = {}) {
    this.focusTerminal = focusTerminal;
    this.windows = new Set();
    this.top = 20; // z-index of the window in front
    this.layer = document.createElement('div');
    this.layer.className = 'wm-layer';
    parent.appendChild(this.layer);
  }

  /** Remove the windows (the terminal is going away). */
  dispose() { this.closeAll(); this.layer.remove(); }

  /** Follow the terminal's color scheme. */
  setTheme(theme) {
    const s = this.layer.style; // the windows inherit these variables
    s.setProperty('--wm-bg', theme.background ?? '#1e1e2e');
    s.setProperty('--wm-fg', theme.foreground ?? '#cdd6f4');
    s.setProperty('--wm-accent', theme.blue ?? theme.brightBlue ?? '#89b4fa');
    s.setProperty('--wm-dim', theme.brightBlack ?? '#585b70');
  }

  /**
   * Open a window whose content area is width x height pixels (made smaller to
   * fit the page). With a `key`, a window already open with the same key is
   * reused. Returns { body, setTitle(t), close(), onClose(fn), closed }.
   */
  open({ title = 'Window', width = 480, height = 360, key = null } = {}) {
    if (key) {
      for (const w of this.windows) {
        if (w.key === key) { w.setTitle(title); w.body.replaceChildren(); this.raise(w); return w; }
      }
    }
    const el = document.createElement('div');
    el.className = 'wm-window';
    el.innerHTML = '<div class="wm-title"><span class="wm-name"></span><button class="wm-close" title="Close">×</button></div>' +
      '<div class="wm-body"></div><div class="wm-resize" title="Resize"></div>';
    const bar = el.querySelector('.wm-title');
    const name = el.querySelector('.wm-name');
    const body = el.querySelector('.wm-body');
    const closers = new Set();
    const win = {
      key, el, body, closed: false,
      setTitle(t) { name.textContent = t; },
      onClose(fn) { closers.add(fn); return () => closers.delete(fn); },
      close: () => {
        if (win.closed) return;
        win.closed = true;
        el.remove();
        this.windows.delete(win);
        for (const fn of closers) { try { fn(); } catch (e) { console.error(e); } }
        this.focusTerminal();
      },
    };
    win.setTitle(title);

    // size and place: cascade from the top-right corner, inside the page
    const maxW = Math.max(160, window.innerWidth - 40);
    const maxH = Math.max(120, window.innerHeight - 80);
    const scale = Math.min(1, maxW / width, maxH / height);
    body.style.width = `${Math.round(width * scale)}px`;
    body.style.height = `${Math.round(height * scale)}px`;
    this.layer.appendChild(el);
    const n = this.windows.size % 8;
    el.style.left = `${Math.max(10, window.innerWidth - el.offsetWidth - 30 - n * 28)}px`;
    el.style.top = `${20 + n * 28}px`;
    this.windows.add(win);
    this.raise(win);

    el.querySelector('.wm-close').addEventListener('click', win.close);
    el.addEventListener('pointerdown', () => this.raise(win));
    el.addEventListener('pointerup', () => this.focusTerminal());
    this.dragging(bar, (dx, dy, start) => {
      // keep the title bar reachable
      const x = Math.min(Math.max(start.left + dx, 60 - el.offsetWidth), window.innerWidth - 60);
      const y = Math.min(Math.max(start.top + dy, 0), window.innerHeight - 30);
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
    }, () => ({ left: el.offsetLeft, top: el.offsetTop }));
    this.dragging(el.querySelector('.wm-resize'), (dx, dy, start) => {
      body.style.width = `${Math.max(120, start.w + dx)}px`;
      body.style.height = `${Math.max(80, start.h + dy)}px`;
    }, () => ({ w: body.offsetWidth, h: body.offsetHeight }));
    return win;
  }

  /** Open a window showing an image (a URL, e.g. data:image/png;base64,...). */
  showImage({ title, src, width, height, key }) {
    const win = this.open({ title, width, height, key });
    const img = document.createElement('img');
    img.className = 'wm-image';
    img.src = src;
    img.alt = title;
    win.body.appendChild(img);
    return win;
  }

  raise(win) { win.el.style.zIndex = String(++this.top); }

  closeAll() { for (const w of [...this.windows]) w.close(); }

  dragging(handle, move, start) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.wm-close')) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const x0 = e.clientX, y0 = e.clientY, s = start();
      const onMove = (ev) => move(ev.clientX - x0, ev.clientY - y0, s);
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  }
}
