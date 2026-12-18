// User configuration: ~/.config/webterm.toml
//
//   [terminal]  colorscheme, font_size, font_family, cursor_blink, cursor_style
//   [prompt]    format
//
// Color schemes are TOML files in ~/.config/colorschemes/ or /etc/colorschemes/.
// The configuration is read again whenever one of these files changes, so a
// change saved with nano is visible immediately.

import { parseToml } from './toml.js';

export const DEFAULTS = {
  colorscheme: 'catppuccin-mocha',
  font_size: 15,
  font_family: "ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
  cursor_blink: true,
  cursor_style: 'block',
  prompt: '{bold}{green}\\u@\\h{reset}:{bold}{blue}\\w{reset}\\$ ',
};

// Used when no color scheme can be loaded.
const FALLBACK_THEME = {
  background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', selectionBackground: '#585b70',
};

const COLOR_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const HEX = /^#[0-9a-fA-F]{6}$/;

export class Config {
  constructor(vfs, { home, apply }) {
    this.vfs = vfs;
    this.home = home;
    this.applyFn = apply;  // apply(settings, theme) updates the terminal
    this.settings = { ...DEFAULTS };
    this.signature = null; // the text of the files last read
    this.messages = [];    // errors to show before the next prompt
    this.timer = null;
  }

  get path() { return `${this.home}/.config/webterm.toml`; }

  schemePath(name) {
    for (const dir of [`${this.home}/.config/colorschemes`, '/etc/colorschemes']) {
      const p = `${dir}/${name}.toml`;
      if (this.vfs.isFile(p)) return p;
    }
    return null;
  }

  read(p) {
    try { return this.vfs.isFile(p) ? this.vfs.readText(p) : null; } catch { return null; }
  }

  /** Called after any change to the file system: reload if our files changed. */
  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.load(), 50);
  }

  load() {
    const text = this.read(this.path);
    // Which scheme does the file ask for? (cheap check before parsing)
    const wanted = text?.match(/^\s*colorscheme\s*=\s*["']([^"']*)["']/m)?.[1] ?? DEFAULTS.colorscheme;
    const schemeFile = this.schemePath(wanted);
    const schemeText = schemeFile ? this.read(schemeFile) : null;
    const signature = `${text}\u0000${schemeFile}\u0000${schemeText}`;
    if (signature === this.signature) return;
    this.signature = signature;

    const settings = { ...DEFAULTS };
    if (text !== null) {
      try {
        const cfg = parseToml(text);
        const known = { terminal: ['colorscheme', 'font_size', 'font_family', 'cursor_blink', 'cursor_style'], prompt: ['format'] };
        for (const [k, v] of Object.entries(cfg)) {
          if (!known[k]) {
            const section = Object.keys(known).find((sec) => known[sec].includes(k));
            this.warn(section ? `"${k}" must be in the [${section}] section` : `unknown setting "${k}"`);
          } else if (typeof v === 'object' && !Array.isArray(v)) {
            for (const key of Object.keys(v)) if (!known[k].includes(key)) this.warn(`[${k}] unknown setting "${key}"`);
          }
        }
        const t = cfg.terminal ?? {};
        const check = (key, type, ok = () => true) => {
          if (t[key] === undefined) return;
          if (typeof t[key] === type && ok(t[key])) settings[key] = t[key];
          else this.warn(`[terminal] ${key}: invalid value ${JSON.stringify(t[key])}`);
        };
        check('colorscheme', 'string');
        check('font_size', 'number', (v) => v >= 6 && v <= 48);
        check('font_family', 'string');
        check('cursor_blink', 'boolean');
        check('cursor_style', 'string', (v) => ['block', 'underline', 'bar'].includes(v));
        const p = cfg.prompt?.format;
        if (p !== undefined) {
          if (typeof p === 'string') settings.prompt = p;
          else this.warn('[prompt] format must be a string');
        }
      } catch (e) {
        this.warn(`${e.message} (using the default settings)`);
      }
    }

    let theme = FALLBACK_THEME;
    const path = this.schemePath(settings.colorscheme);
    if (!path) {
      this.warn(`color scheme "${settings.colorscheme}" not found (see: colorscheme)`);
    } else {
      try {
        theme = schemeToTheme(parseToml(this.read(path)));
      } catch (e) {
        this.warn(`${path}: ${e.message}`);
      }
    }
    this.settings = settings;
    this.applyFn(settings, theme);
  }

  warn(msg) { this.messages.push(`webterm.toml: ${msg}`); }

  takeMessages() {
    const m = this.messages;
    this.messages = [];
    return m;
  }

  /** Build the prompt text from the format, like bash's PS1. */
  prompt({ env, cwd, status }) {
    const home = env.HOME || '';
    let w = cwd;
    if (home && (w === home || w.startsWith(home + '/'))) w = '~' + w.slice(home.length);
    const host = (this.read('/etc/hostname') ?? 'webterm').trim() || 'webterm';
    const now = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const escapes = {
      u: env.USER || 'user',
      h: host,
      w,
      W: cwd === '/' ? '/' : w === '~' ? '~' : cwd.split('/').pop(),
      $: '$',
      t: `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`,
      d: now.toDateString().slice(0, 10),
      '?': String(status),
      n: '\n',
      '\\': '\\',
    };
    return this.settings.prompt
      .replace(/\\([uhwW$td?n\\])/g, (_, c) => escapes[c])
      .replace(/\{([#\w]+)\}/g, (m, name) => style(name) ?? m);
  }
}

const STYLES = {
  reset: 0, bold: 1, dim: 2, italic: 3, underline: 4,
  black: 30, red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, white: 37,
  bright_black: 90, bright_red: 91, bright_green: 92, bright_yellow: 93,
  bright_blue: 94, bright_magenta: 95, bright_cyan: 96, bright_white: 97,
};

function style(name) {
  if (STYLES[name] !== undefined) return `\x1b[${STYLES[name]}m`;
  if (HEX.test(name)) {
    const v = parseInt(name.slice(1), 16);
    return `\x1b[38;2;${v >> 16};${(v >> 8) & 255};${v & 255}m`;
  }
  return null;
}

/** Color scheme file -> xterm.js theme object. */
export function schemeToTheme(s) {
  const color = (v, where) => {
    if (typeof v !== 'string' || !HEX.test(v)) throw new Error(`${where}: expected a color like "#1e1e2e", got ${JSON.stringify(v)}`);
    return v;
  };
  const theme = {
    background: color(s.background, 'background'),
    foreground: color(s.foreground, 'foreground'),
    cursor: color(s.cursor ?? s.foreground, 'cursor'),
    cursorAccent: color(s.background, 'background'),
    selectionBackground: color(s.selection ?? s.foreground, 'selection'),
  };
  for (const c of COLOR_NAMES) {
    theme[c] = color(s.normal?.[c], `[normal] ${c}`);
    theme['bright' + c[0].toUpperCase() + c.slice(1)] = color(s.bright?.[c] ?? s.normal?.[c], `[bright] ${c}`);
  }
  return theme;
}
