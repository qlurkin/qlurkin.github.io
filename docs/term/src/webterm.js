// WebTerm as a component: createWebTerm(element, options) shows a terminal
// inside `element` and returns an object to control it and to watch what the
// student does. It does not depend on any framework: index.html uses it for
// the full-page terminal (see main.js), and a web site (Solid, React, plain
// HTML...) can embed it (see embed/ and the README).
//
// A terminal is a TTY of a computer (machine.js): terminals created with the
// same storageKey, in one page or in several tabs, share the same files, like
// several terminals on one Unix machine. Each has its own shell (directory,
// variables, history, running programs).
//
//   const wt = await createWebTerm(document.querySelector('#term'), { storageKey: 'course-1' });
//   wt.on('command', ({ line, status }) => console.log(line, status));
//   wt.fs.isFile('~/hello.py');
//   await wt.waitFor(() => wt.fs.exists('~/projects'));
//   wt.dispose();
import { Terminal } from 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.mjs';
import { FitAddon } from 'https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.mjs';
import { dirname } from './vfs.js';
import { Tty } from './tty.js';
import { Kernel, TtyInput, TtyOutput, BufferInput, BufferOutput } from './kernel.js';
import { Shell } from './shell.js';
import { Config } from './config.js';
import { setupDrop } from './drop.js';
import { WindowManager } from './wm.js';
import { TurtleHost } from './turtle.js';
import { stopPython } from './runtime.js';
import { getMachine, Machine } from './machine.js';

const XTERM_CSS = 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css';
const FONT = "ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, Consolas, 'DejaVu Sans Mono', monospace";

/** Add a stylesheet to the page once. */
function addStyle(href) {
  const url = new URL(href, document.baseURI).href;
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => l.href === url)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url;
  if (!url.startsWith(location.origin)) link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
}

/**
 * Show a WebTerm inside `element`. Resolves once the shell prompt is shown.
 *
 * Options of the computer (used by the first terminal of a computer, the
 * other terminals join it as it is):
 *  - storageKey: name under which the files (user name and history included) are saved
 *    in the browser. Terminals with the same key (in this page or in other
 *    tabs) are the same computer. null: nothing is saved (a fresh computer).
 *    Default: one per page folder (what the standalone page has always used).
 *  - sameComputerAs: another terminal (the object returned by createWebTerm):
 *    this one joins its computer (useful with storageKey: null).
 *  - base: URL of the WebTerm folder (the one with rootfs.json and var/).
 *    Default: the folder above src/, where this file is.
 *  - user: user name for a new computer (default "student").
 *  - var: false to not mount the server's var/ folder at /var.
 *  - standalone: the terminal is the whole page (page background follows the
 *    color scheme, restore factory reloads the page, window.webterm is set).
 * Options of this terminal:
 *  - files: { path: text or Uint8Array } written at start (paths can start with ~).
 *    Existing files are kept, unless overwrite: true.
 *  - env: extra environment variables.
 *  - motd: false to hide the welcome message, or a text to show instead.
 *  - autofocus: give the keyboard to the terminal at start (default: standalone).
 */
export async function createWebTerm(element, options = {}) {
  const {
    standalone = false,
    files = null,
    overwrite = false,
    env: extraEnv = {},
    motd = true,
    autofocus = standalone,
    sameComputerAs = null,
  } = options;

  // the computer: the one of this storageKey if it already runs in this page
  let machine = sameComputerAs?._machine ?? await getMachine(options);
  if (machine.disposed) machine = sameComputerAs ? await Machine.boot(options, null) : await getMachine(options);
  const vfs = machine.vfs;

  addStyle(XTERM_CSS);
  addStyle(machine.url('src/webterm.css'));
  element.classList.add('webterm');

  // Everything to undo in dispose().
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  const onFs = (fn) => { vfs.onChange(fn); cleanups.push(() => vfs.listeners.delete(fn)); };
  let disposed = false;

  // Colors, font and cursor come from ~/.config/webterm.toml (see config.js).
  const term = new Terminal({
    convertEol: true,
    scrollback: 5000,
    theme: { background: '#1e1e2e' },
    fontFamily: FONT,
    fontWeight: 'normal',
    fontWeightBold: 'bold',
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  // xterm.js goes in an inner box: the margins around the text are its
  // position (see webterm.css), the element itself can have any style.
  const screenBox = document.createElement('div');
  screenBox.className = 'webterm-screen';
  element.appendChild(screenBox);
  cleanups.push(() => screenBox.remove());
  term.open(screenBox);
  const refit = () => { if (!disposed && screenBox.clientWidth && screenBox.clientHeight) { try { fit.fit(); } catch { /* hidden */ } } };
  refit();
  let fitFrame = 0;
  const resizer = new ResizeObserver(() => { cancelAnimationFrame(fitFrame); fitFrame = requestAnimationFrame(refit); });
  resizer.observe(element);
  cleanups.push(() => { resizer.disconnect(); cancelAnimationFrame(fitFrame); });
  // the size of a character changes when a web font finishes loading
  if (document.fonts) {
    document.fonts.ready.then(refit);
    listen(document.fonts, 'loadingdone', refit);
  }
  if (autofocus) term.focus();

  // ---------------------------------------------------------------- events

  const handlers = new Map(); // event name -> Set of functions
  function emit(type, value) {
    for (const fn of [...(handlers.get(type) ?? [])]) {
      try { fn(value); } catch (e) { console.error(e); }
    }
  }

  // ---------------------------------------------------------------- configuration

  const wm = new WindowManager({ focusTerminal: () => term.focus(), parent: element });
  const turtle = new TurtleHost(wm); // Python's turtle draws there (see turtle.js)

  const config = new Config(vfs, {
    home: machine.home,
    apply(settings, theme) {
      term.options.theme = theme;
      term.options.fontSize = settings.font_size;
      term.options.fontFamily = settings.font_family;
      term.options.cursorBlink = settings.cursor_blink;
      term.options.cursorStyle = settings.cursor_style;
      element.style.background = theme.background;
      if (standalone) {
        document.documentElement.style.background = theme.background;
        document.body.style.background = theme.background;
      }
      wm.setTheme(theme);
      refit();
    },
  });
  config.load();
  onFs(() => config.schedule());
  cleanups.push(() => clearTimeout(config.timer));

  // ---------------------------------------------------------------- the shell

  // Paths given to the API: relative to the shell's directory, ~ is the home.
  const abs = (p) => machine.resolve(p, shell?.cwd ?? machine.home);
  const writeFiles = (map, opts) => machine.writeFiles(map, opts);

  function freshShellState() {
    shell.env = {
      HOME: machine.home, USER: machine.user, PATH: '/bin', PWD: machine.home,
      SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', ...extraEnv,
    };
    shell.cwd = machine.home;
  }

  function welcome() {
    if (motd === true && vfs.isFile('/etc/motd')) term.write(vfs.readText('/etc/motd'));
    else if (typeof motd === 'string') term.write(motd.replace(/\r?\n/g, '\r\n'));
  }

  const tty = new Tty(term);
  tty.onWrite = (s) => { if (handlers.get('output')?.size) emit('output', s); };
  const kernel = new Kernel({
    vfs, tty,
    hooks: {
      host: machine.host,
      wm,
      turtle,
      onExec: (e) => emit('exec', e),
      restore: (what, { dryRun }) => (dryRun ? { plan: machine.restorePlan(what), errors: [] } : machine.restore(what)),
      renameUser: (name) => machine.setUser(name),
      factoryReset: () => machine.factoryReset(),
    },
  });

  let lastCwd = machine.home;
  const shell = new Shell(kernel, {
    env: {},
    cwd: machine.home,
    stdin: new TtyInput(tty),
    stdout: new TtyOutput(tty),
    stderr: new TtyOutput(tty),
    history: [],      // read from ~/.bash_history after ~/.bashrc (see startup)
    onHistory: (h) => machine.appendHistory(h[h.length - 1], machine.historyFile(shell.env)),
    beforePrompt: () => startup(),
    interactive: true,
    prompt: () => config.prompt({ env: shell.env, cwd: shell.cwd, status: shell.status }),
    messages: () => { config.load(); return config.takeMessages(); }, // re-read the configuration if it changed
    onCommand: (c) => {
      emit('command', c);
      if (shell.cwd !== lastCwd) { lastCwd = shell.cwd; emit('cwd', shell.cwd); }
    },
  });
  freshShellState();

  // Before the first prompt (and after a factory reset), like bash: run
  // ~/.bashrc in the shell, then read the history file.
  let started = false;
  async function startup() {
    if (started) return;
    started = true;
    const rc = `${machine.home}/.bashrc`;
    if (vfs.isFile(rc)) {
      try { await shell.source(vfs.readText(rc), [], rc); } catch (e) { console.error(e); }
    }
    shell.history.splice(0, Infinity, ...machine.loadHistory(machine.historyFile(shell.env)));
  }

  // what happens to the whole computer (from this terminal, another one, or another tab)
  function onMachine(e) {
    if (e.type === 'warn') {
      term.write(`\r\n\x1b[33mwarning: ${e.text}\x1b[0m\r\n`);
    } else if (e.type === 'user') {
      // chuser moved the home: the variables and directories inside it follow
      const { oldHome, newHome } = e;
      const move = (p) => (e.moved && (p === oldHome || p?.startsWith(oldHome + '/')) ? newHome + p.slice(oldHome.length) : p);
      shell.env.USER = e.name;
      shell.env.HOME = newHome;
      shell.cwd = move(shell.cwd);
      if (!vfs.isDir(shell.cwd)) shell.cwd = newHome;
      shell.env.PWD = shell.cwd;
      if (shell.env.OLDPWD) shell.env.OLDPWD = move(shell.env.OLDPWD);
      if (shell.env.HISTFILE) shell.env.HISTFILE = move(shell.env.HISTFILE);
      shell.env.PATH = (shell.env.PATH || '').split(':').map(move).join(':');
      config.home = newHome;
      config.load();
    } else if (e.type === 'restore') {
      // restore: a directory in the way of an original file was renamed
      if (!vfs.isDir(shell.cwd)) { shell.cwd = machine.home; shell.env.PWD = machine.home; }
    } else if (e.type === 'reset') {
      // reset(): the terminal that did it goes home, the others if their directory is gone
      if (e.by === kernel || !vfs.isDir(shell.cwd)) { shell.cwd = machine.home; shell.env.PWD = machine.home; }
      if (e.by !== kernel) emit('reset', { factory: false });
    } else if (e.type === 'factory') {
      writeFiles(files);
      shell.history.length = 0;
      freshShellState();
      started = false; // ~/.bashrc again, before the next prompt
      config.home = machine.home;
      config.load();
      term.reset();
      welcome();
      emit('reset', { factory: true });
    }
  }
  const startMessages = machine.attach(kernel, onMachine);
  writeFiles(files, { overwrite });

  welcome();
  for (const m of startMessages) term.write(`${m}\r\n`);
  listen(element, 'click', (e) => { if (!wm.layer.contains(e.target)) term.focus(); });
  // Files dropped on the terminal are copied into the current directory.
  cleanups.push(setupDrop({
    element,
    vfs,
    cwd: () => shell.cwd,
    prettyPath: (p) => (p === machine.home || p.startsWith(machine.home + '/') ? '~' + p.slice(machine.home.length) : p),
    onCopied: (report) => emit('drop', report),
  }));
  // When a program uses the mouse (e.g. minesweeper), the right button belongs to it.
  listen(element, 'contextmenu', (e) => {
    if (term.modes.mouseTrackingMode !== 'none') e.preventDefault();
  });

  onFs(() => emit('change'));
  shell.repl().catch((e) => { if (!disposed) console.error(e); });

  // ---------------------------------------------------------------- the API

  const fsApi = {
    /** Absolute path of `p` (relative to the shell's directory, ~ allowed). */
    resolve: abs,
    exists: (p) => vfs.exists(abs(p)),
    isFile: (p) => vfs.isFile(abs(p)),
    isDir: (p) => vfs.isDir(abs(p)),
    /** { type: 'file'|'dir', size, mode, mtime, ... } (throws if missing) */
    stat: (p) => vfs.stat(abs(p)),
    /** Names in a directory. */
    readdir: (p = '.') => vfs.readdir(abs(p)),
    /** Text of a file (UTF-8). */
    readFile: (p) => vfs.readText(abs(p)),
    /** Text of a file, or null if it does not exist. */
    tryReadFile: (p) => (vfs.isFile(abs(p)) ? vfs.readText(abs(p)) : null),
    readBytes: (p) => { const d = vfs.readFile(abs(p)); return typeof d === 'string' ? new TextEncoder().encode(d) : d; },
    writeFile: (p, data, opts = {}) => { const a = abs(p); vfs.mkdir(dirname(a), { parents: true }); vfs.writeFile(a, data, opts); },
    /** Write several files: { path: content }. Existing files are kept unless overwrite: true. */
    writeFiles: (map, opts) => writeFiles(map, opts),
    mkdir: (p) => vfs.mkdir(abs(p), { parents: true }),
    rm: (p, opts = { recursive: true }) => vfs.rm(abs(p), opts),
    chmod: (p, mode) => vfs.chmod(abs(p), mode),
    /** All the paths under a directory: [{ path, type }] (no mounted folders unless asked). */
    find(p = '.', { mounts = false } = {}) {
      const out = [];
      const walk = (dir) => {
        for (const name of vfs.readdir(dir)) {
          const path = dir === '/' ? `/${name}` : `${dir}/${name}`;
          if (!mounts && vfs.mounts.has(path)) continue;
          const type = vfs.isDir(path) ? 'dir' : 'file';
          out.push({ path, type });
          if (type === 'dir') walk(path);
        }
      };
      const start = abs(p);
      if (vfs.isDir(start)) walk(start);
      return out;
    },
  };

  const api = {
    /** The xterm.js Terminal (for advanced uses). */
    term,
    fs: fsApi,
    /** The shell's current directory. */
    get cwd() { return shell.cwd; },
    /** The shell's environment variables (a copy). */
    get env() { return { ...shell.env }; },
    get user() { return machine.user; },
    get home() { return machine.home; },
    /** Exit status of the last command line. */
    get status() { return shell.status; },
    /** The command lines typed so far (a copy, oldest first). */
    get history() { return [...shell.history]; },
    /** True while a command typed by the student runs (the prompt is not shown). */
    get busy() { return !!shell.running; },

    /**
     * Listen to an event. Returns a function that stops listening.
     *  command  { line, status, cwd, newCwd }  a command line typed by the user has finished
     *  exec     { argv, path, cwd, status, hidden }  any program has finished
     *  change   the file system has changed (any file)
     *  cwd      the shell's directory has changed (after a command)
     *  output   text written to the terminal (escape sequences included)
     *  drop     files dropped on the terminal were copied ({ files, dirs, errors })
     *  reset    restore factory (or reset()) restored the computer
     */
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      return () => handlers.get(type)?.delete(fn);
    },

    /**
     * Resolve when check() returns something truthy (it is tried now, then after
     * every command, program and file change). Options: timeout (ms), signal (AbortSignal).
     */
    waitFor(check, { timeout = 0, signal = null } = {}) {
      return new Promise((resolve, reject) => {
        const offs = [];
        let timer = 0;
        const done = (fn, v) => { offs.forEach((off) => off()); clearTimeout(timer); fn(v); };
        const test = () => {
          let v;
          try { v = check(api); } catch { v = false; }
          if (v) { done(resolve, v); return true; }
          return false;
        };
        if (test()) return;
        for (const t of ['command', 'exec', 'change', 'reset']) offs.push(api.on(t, test));
        if (timeout) timer = setTimeout(() => done(reject, new Error('waitFor: timeout')), timeout);
        if (signal) {
          const abort = () => done(reject, signal.reason ?? new Error('aborted'));
          if (signal.aborted) abort(); else { signal.addEventListener('abort', abort, { once: true }); offs.push(() => signal.removeEventListener('abort', abort)); }
        }
      });
    },

    /**
     * Run a command line out of sight (not shown, not in the history), for
     * example to test the student's program. Resolves to { status, stdout, stderr }.
     * Its programs are reported by the "exec" event with hidden: true.
     */
    async exec(line, { stdin = '', cwd = shell.cwd, env = {} } = {}) {
      const out = new BufferOutput();
      const err = new BufferOutput();
      const sh = new Shell(kernel, {
        env: { ...shell.env, ...env }, cwd: abs(cwd),
        stdin: new BufferInput(stdin), stdout: out, stderr: err, hidden: true,
      });
      const status = await sh.runScript(String(line));
      return { status, stdout: out.text(), stderr: err.text() };
    },

    /** Type text as if on the keyboard ("\r" is Enter). */
    type(text) { tty.input(String(text)); },
    /** Type a command and press Enter (as if the student did it). */
    run(line) { tty.input(String(line).replace(/\n/g, '\r') + '\r'); },
    /** Stop the running program (Ctrl+C). */
    interrupt() { tty.input('\x03'); },

    /** The text on the screen (all: true for the scrollback too). */
    screen({ all = false } = {}) {
      const buf = term.buffer.active;
      const from = all ? 0 : buf.viewportY;
      const to = all ? buf.length : buf.viewportY + term.rows;
      const lines = [];
      for (let i = from; i < to; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
      while (lines.length && !lines[lines.length - 1]) lines.pop();
      return lines.join('\n');
    },

    /**
     * Put the files back as in a new computer, then the files of the options;
     * the files the student added are erased (unlike restore('all')). The user
     * name, history and variables stay. It is the same computer for all its
     * terminals and tabs: they see it too.
     */
    reset() { machine.resetFs({ by: kernel }); writeFiles(files, { overwrite: true }); emit('reset', { factory: false }); },
    /**
     * Like the restore command: 'system' (all but the home directory), 'home'
     * or 'all' puts back the original files that were deleted or changed, and
     * keeps the files the student added. Returns [{ path, type, action, to }].
     */
    restore(what = 'all') {
      if (!['system', 'home', 'all'].includes(what)) throw new Error(`restore: unknown target "${what}" (system, home or all)`);
      return machine.restore(what).plan;
    },
    /** Erase everything saved (files, history, user name) and start again (like restore factory). */
    factoryReset: () => machine.factoryReset(),

    focus() { term.focus(); },
    /** Adapt to the size of the element (done automatically when it changes). */
    fit: refit,

    /** Stop everything and remove the terminal from the element. */
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const p of [...kernel.foreground]) { try { p.interrupt(); p.kill(130); } catch { /* gone */ } }
      stopPython(kernel);
      for (const fn of cleanups.reverse()) { try { fn(); } catch (e) { console.error(e); } }
      wm.dispose();
      handlers.clear();
      term.dispose();
      element.classList.remove('webterm');
      element.style.background = '';
      // the computer stops with its last terminal (its last changes are saved first)
      await machine.detach(kernel, onMachine);
    },
    get disposed() { return disposed; },

    // the internals, for debugging from the browser console
    _internals: { vfs, kernel, shell, config, wm, tty, machine },
    _machine: machine,
  };
  // handy for debugging from the browser console
  if (standalone) window.webterm = { api, term, ...api._internals };
  return api;
}
