// Types of the WebTerm component (src/webterm.js), for TypeScript sites.

export interface WebTermOptions {
  /** URL of the WebTerm folder (with rootfs.json). Default: the folder above src/. */
  base?: string | URL;
  /** The computer: where its files, history and user name are saved; null: not saved.
   *  Terminals with the same key (this page, other tabs) are the same computer. */
  storageKey?: string | null;
  /** Join the computer of another terminal (even one with storageKey: null). */
  sameComputerAs?: WebTerm;
  /** User name of a new computer (default "student"). */
  user?: string;
  /** Files written at start ({ "~/ex1.py": "..." }); existing ones are kept unless overwrite. */
  files?: Record<string, string | Uint8Array>;
  overwrite?: boolean;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** false: no welcome message; a string: this message instead. */
  motd?: boolean | string;
  /** false: do not mount the server's var/ folder at /var. */
  var?: boolean;
  autofocus?: boolean;
  /** The terminal is the whole page (index.html). */
  standalone?: boolean;
}

export interface CommandEvent {
  /** The command line, as typed (several lines for an unfinished if/for...). */
  line: string;
  status: number;
  /** Directory where it was typed, and after it ran. */
  cwd: string;
  newCwd: string;
}

export interface ExecEvent {
  argv: string[];
  /** The executable file (null if the command was not found). */
  path: string | null;
  cwd: string;
  status: number;
  /** Started by WebTerm.exec() (the page), not by the student. */
  hidden: boolean;
}

export interface Stat {
  type: 'file' | 'dir';
  size: number;
  mode: number;
  mtime: number;
}

export interface WebTermFs {
  /** Paths are relative to the shell's directory; ~ is the home directory. */
  resolve(path: string): string;
  exists(path: string): boolean;
  isFile(path: string): boolean;
  isDir(path: string): boolean;
  stat(path: string): Stat;
  readdir(path?: string): string[];
  readFile(path: string): string;
  /** The text, or null if there is no such file. */
  tryReadFile(path: string): string | null;
  readBytes(path: string): Uint8Array;
  writeFile(path: string, data: string | Uint8Array, opts?: { mode?: number; append?: boolean }): void;
  writeFiles(files: Record<string, string | Uint8Array>, opts?: { overwrite?: boolean }): void;
  mkdir(path: string): void;
  rm(path: string, opts?: { recursive?: boolean }): void;
  chmod(path: string, mode: number): void;
  find(path?: string, opts?: { mounts?: boolean }): { path: string; type: 'file' | 'dir' }[];
}

export interface WebTermEvents {
  command: CommandEvent;
  exec: ExecEvent;
  change: undefined;
  cwd: string;
  output: string;
  drop: { files: { path: string; size: number }[]; dirs: number; errors: string[] };
  reset: { factory: boolean };
}

export interface WebTerm {
  /** The xterm.js Terminal. */
  readonly term: unknown;
  readonly fs: WebTermFs;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly user: string;
  readonly home: string;
  /** Exit status of the last command line. */
  readonly status: number;
  /** Command lines typed so far (oldest first). */
  readonly history: string[];
  /** A command typed by the student is running. */
  readonly busy: boolean;
  readonly disposed: boolean;

  on<K extends keyof WebTermEvents>(type: K, fn: (value: WebTermEvents[K]) => void): () => void;
  waitFor<T>(check: (wt: WebTerm) => T, opts?: { timeout?: number; signal?: AbortSignal }): Promise<T>;
  /** Run a command line out of sight. */
  exec(line: string, opts?: { stdin?: string; cwd?: string; env?: Record<string, string> }): Promise<{ status: number; stdout: string; stderr: string }>;
  type(text: string): void;
  run(line: string): void;
  interrupt(): void;
  screen(opts?: { all?: boolean }): string;
  /** The files of a new computer plus `files`; the student's own files are erased. */
  reset(): void;
  /**
   * Like the restore command: put back the original files that were deleted or
   * changed ('system': all but the home directory, 'home', 'all'); the
   * student's own files are kept. Returns what was done.
   */
  restore(what?: 'system' | 'home' | 'all'): RestoreItem[];
  /** Like `restore factory`. */
  factoryReset(): Promise<void>;
  focus(): void;
  fit(): void;
  dispose(): Promise<void>;
}

export interface RestoreItem {
  path: string;
  type: 'file' | 'dir';
  /** create: was missing; replace: content changed; mode: permissions changed; move: something else was in the way and was renamed `to`. */
  action: 'create' | 'replace' | 'mode' | 'move';
  to?: string;
}

export function createWebTerm(element: HTMLElement, options?: WebTermOptions): Promise<WebTerm>;
