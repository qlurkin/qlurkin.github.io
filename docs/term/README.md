# WebTerm: a simulated computer for teaching

A web page that behaves like a small Unix computer: a terminal, a shell, a file
system, and programs stored as files in `/bin`. Students can navigate with
`cd`/`ls`/`pwd`, read files with `cat`, edit them with `nano`, run Python
programs, and see that every command, even `ls`, is just an executable file
found through the `PATH` variable.

Everything runs in the browser and is saved in it (IndexedDB for the files, `localStorage` for the history and user name). There is no server-side code.

## Running it

```sh
npm install        # only needed to compile the WebAssembly examples (.wat)
npm start          # http://localhost:8080
```

`serve.mjs` sends the headers that make the page *cross-origin isolated* (see
below) and rebuilds the disk image on each page load, so edits in `rootfs/`
show up after a reload.

**Publishing** (GitHub Pages, any static host): run `npm run build`, then upload
`index.html`, `style.css`, `coi-sw.js`, `rootfs.json` and `src/`. If the host
cannot send the isolation headers, the small service worker `coi-sw.js` adds
them; the page reloads itself once on the first visit. HTTPS (or localhost) is required.

### Adding files without rebuilding: `var/`

The `var/` folder of the web site is mounted **read-only at `/var`**. Its files are
downloaded each time the page opens and are not stored in the browser, so they don't
use its storage. Put exercises, data files and scripts there for students.
Files starting with `#!` (scripts) or WebAssembly binaries are executable.

Because a static host cannot list a folder, `var/index.txt` lists the files, one
path per line, relative to `var/`:

```
README.txt
examples/fizzbuzz.py
data/cities.csv
```

Regenerate it with `npm run var`, or edit it by hand (for example in GitHub's web
editor). The dev server regenerates it automatically. To publish, upload `var/`
along with the other files. Without `var/index.txt` there is simply no `/var`.
Students can read, run and copy these files (`mount` shows the mounts), and Python
can `open()` them, but any change gives `Read-only file system`.

## What students get

| | |
|---|---|
| Navigation | `pwd cd ls tree find` |
| Files | `cat less head tail xxd img touch mkdir rmdir cp mv rm chmod download mount umount basename dirname` |
| Text | `wc grep sort uniq cut tr tee seq diff printf` |
| Environment | `env export unset read which` (`PATH`, `HOME`, `PWD`, `OLDPWD`…) |
| Programs | `python`, `nano`, `sh`, `cc` (C compiler), `wat2wasm` / `wasm2wat`, `hello` and `upper` (WebAssembly) |
| Misc | `man help echo test [ true false clear history date whoami chuser colorscheme resetfs factory-reset` |

Files move between the real computer and the simulated one: `download FILE` (a folder
becomes a `.zip`), and drag and drop onto the terminal copies files and folders into the
current directory. Existing files are never overwritten, and the size limit is 20 MB per file.

`mount -p` mounts a **folder of the real computer** in `/mnt` (the browser asks which one):
every change made in the terminal is written to it at once, and changes made with other
programs appear when the page gets the focus back. `mount` prints a warning, because a
file removed there with `rm` is deleted for good, without going to the trash; `mount -r -p`
mounts it read-only. The browser remembers the folder: after a reload it is mounted again,
or `mount /mnt/NAME` asks for the permission again. `umount` detaches it.
This needs Chrome or Edge (File System Access API); Firefox and Safari only give a
read-only copy. The whole folder is read into memory: at most 5000 files and 200 MB
(`src/hostfs.js`).

The shell supports quoting, `$VAR`, `"$@"`, `$(command)`, `$((arithmetic))`, `~`,
globbing (`*.py`), pipes `|`, redirections `> >> < 2> 2>&1 >&2` (and `/dev/null`),
`;  &&  ||`, `NAME=value`, `if`/`elif`/`else`, `for`, `while`, `until`, `break`,
`continue`, `exit`, multi-line commands (with a `> ` prompt), scripts (`sh FILE` or `#!/bin/sh`),
Tab completion, history (↑/↓), Ctrl+C (also in loops), Ctrl+L. Not supported: functions,
`case`, `( … )` groups, background jobs, here-documents. `/home/student/README.txt` is a guided tour.

## Configuration

`~/.config/webterm.toml` is read again each time it changes (for example when saved in `nano`):

```toml
[terminal]
colorscheme = "catppuccin-mocha"   # a file in /etc/colorschemes or ~/.config/colorschemes
font_size = 15
cursor_blink = true
cursor_style = "block"             # block, underline, bar
# font_family = "Menlo, monospace"

[prompt]
format = '{bold}{green}\u@\h{reset}:{bold}{blue}\w{reset}\$ '
```

* **Prompt:** uses bash-like escapes: `\u` user, `\h` host (`/etc/hostname`), `\w`/`\W`
  directory, `\t` time, `\d` date, `\?` last exit status, `\$`, and `\n` for a prompt on several lines.
  Styles are written in braces: `{red}`, `{bright_cyan}`, `{bold}`, `{dim}`, `{reset}`, or any color like `{#ff8800}`.
* **Color schemes:** each one is a small TOML file (`background`, `foreground`, `cursor`,
  `selection`, plus `[normal]` and `[bright]` with the 8 ANSI colors). The image includes
  Catppuccin (all 4 flavors), Dracula, Tokyo Night (night, storm, day), Rosé Pine (main, moon, dawn),
  Gruvbox (dark, light), Nord, Solarized (dark, light), One Dark, Monokai, Kanagawa, Everforest and Classic.
  Students can add their own in `~/.config/colorschemes/`.
* **The `colorscheme` command:** lists the schemes with a preview, and `colorscheme dracula` updates the config file.
* **Errors:** mistakes in the file (bad syntax, unknown setting, missing scheme) are shown in
  yellow before the next prompt, and the defaults are used instead. TOML is parsed by `src/toml.js`.

## How it works

```
 xterm.js  ──keys──▶  tty.js  ──line──▶  shell.js  ──argv──▶  kernel.js
 (screen)  ◀─text───  (line editor,       (parse, expand,       (find file via PATH,
                       cooked/raw modes)   pipes, redirects)     read its header, run it)
                                                                   │
              ┌───────────────────────────┬──────────────────────┤
          "#!js"                       "\0asm"               "#!/bin/python"
   JavaScript module in /bin     WASI binary, Web Worker       run the interpreter
   main(sys) gets the sys API    (src/workers/wasi-worker.js)  with the script as argument
```

* `src/vfs.js`: in-memory file tree (dirs, text and binary files, permission bits), saved as JSON.
  Mounts (`/var`, folders of the computer) are attached to it and are not saved.
* `rootfs/`: the initial disk content. `tools/build.mjs` packs it into `rootfs.json`
  and compiles `rootfs/usr/src/*.wat` into `/bin/*`. Files in `/bin` or starting
  with `#!` are made executable. When the image changes, `/bin`, `/usr` and `/etc` are
  refreshed in saved sessions, but students' files are kept.
* **Executables are real files.** The kernel decides how to run a file from its first bytes,
  like Linux does. A missing `x` permission gives `Permission denied`, an
  empty `PATH` gives `command not found`, and `#!/bin/python` scripts made
  executable with `chmod +x` become new commands.

### Writing a command

Create a file in `rootfs/bin/` (or, inside the simulation, anywhere followed by `chmod +x`):

```js
#!js
// greet - say hello
// usage: greet [NAME]
export default async function main(sys) {
  const name = sys.argv[1] ?? (await sys.stdin.readLine())?.trim() ?? 'world';
  sys.stdout.write(`Hello ${name}\n`);
  return 0;                      // exit status
}
```

The comment lines are what `help` and `help greet` display, and `man greet` makes a
manual page from them. For a fuller page, add a text file `rootfs/usr/share/man/greet`
with sections in capitals (`NAME`, `SYNOPSIS`, `DESCRIPTION`, `EXAMPLES`…); `man hier`
and `man webterm.toml` are such pages for topics rather than commands. The `sys` API:
`argv env cwd stdin.{read,readLine,readAll} stdout.write stderr.write`,
`fs.{resolve,exists,isDir,isFile,stat,readdir,readFile,readBytes,writeFile,appendFile,mkdir,rm,rmdir,rename,copy,chmod,touch,walk}`,
`chdir setenv unsetenv which exec getopt onInterrupt`,
`tty.{isatty,cols,rows,write,raw,onResize}` (full-screen programs, see `nano`),
`runtime.python`. File system errors carry `e.reason` ("No such file or directory"…).

## WebAssembly: what is possible

**It works now.** `/bin/hello` and `/bin/upper` are WebAssembly binaries
(`xxd /bin/hello` shows the `00 61 73 6d` magic number). Their source code,
handwritten WebAssembly text, is in `/usr/src`. They run in a Web Worker
through a WASI layer (`src/workers/wasi-worker.js`) that provides
arguments, environment, stdin/stdout/stderr, files, clocks, random numbers and exit
codes. They work in pipes (`echo hi | upper`), read the keyboard, and stop with Ctrl+C.
Students can rebuild them: `wat2wasm hello.wat` (and `wasm2wat` shows any binary as
text). These two use [WABT](https://github.com/WebAssembly/wabt), loaded from jsDelivr
on first use (about 700 KB).

**File access.** fd 3 is the preopened directory `/`, fd 4 is `.` (the current
directory), as with `wasmtime --dir / --dir .`. When a program opens a file, its
content is copied into the worker; reads and writes work on that copy, which is
written back when the file is closed or the program ends. `stat`, `mkdir`, `unlink`,
`rename` and reading a directory are sent to the page at once: the worker posts the
request and sleeps (`Atomics.wait`) until the page's `FsServer` (`src/runtime.js`)
has done it on the real file system. So the file system's rules apply (protected
files, read-only `/var`), and changes are saved like any other. A file written by a
program that starts with `\0asm` becomes executable, since WASI has no `chmod`.

**A C compiler.** `/bin/cc` is [xcc](https://github.com/tyfkda/xcc) by tyfkda (MIT
license), a small C compiler that is itself WebAssembly and writes WASI programs:
`cc hello.c -o hello && ./hello`. Its headers are in `/usr/include` and its C library
in `/usr/lib`, about 540 KB in all. They come from the bundle of xcc's online demo;
`node tools/update-xcc.mjs` downloads the latest one (then `npm run build`). Its C
library reports every failed `open()` as "No such file or directory".

**Blocking input** is the hard part. A WASI program calls `fd_read` and expects
to wait until the user types, but JavaScript in a page cannot block. The worker
therefore sleeps with `Atomics.wait` on a `SharedArrayBuffer`, and the page
wakes it with the line typed. `SharedArrayBuffer` needs cross-origin isolation
(the COOP/COEP headers), which is why `serve.mjs` and `coi-sw.js` exist. Python's
`input()` works the same way.

**Python is itself WebAssembly**: `/bin/python` is a short launcher for
CPython compiled to WebAssembly ([Pyodide](https://pyodide.org)), loaded from
the jsDelivr CDN on first use (about 10 MB, a few seconds, then cached). Before
each run, `/home` and `/tmp` are copied into Python's own file system, and changes
are copied back afterwards, so `open()` works on the student's files.

**Adding compiled programs.** Any WASI program can be dropped into `rootfs/bin/`
as a binary file (no extension):

```sh
# C, with wasi-sdk               # Rust
clang --target=wasm32-wasi \     cargo build --target wasm32-wasip1 --release
  -O2 -o rootfs/bin/prog prog.c
```

Since WASI programs can use files, real tools compiled to WASI (for example
Lua or coreutils) could replace the JavaScript commands one by one. Bigger
compilers exist as WebAssembly too (Clang with `@yowasp/clang`, tens of MB), but
Rust, Zig and Odin compilers do not run well in a browser yet.

## Deliberate simplifications

* `cd` and `export` are programs in `/bin` (as requested). On real Unix they *must*
  be shell built-ins, because a process cannot change its parent's directory or
  environment. `help cd` explains this to students. All shell variables are environment variables.
* Pipes run their commands one after the other, passing the whole output along,
  not concurrently.
* One user, no ownership, no symbolic links. Only the `x` permission bit is enforced.
* Shell scripts are lists of commands: there is no `if`/`for`/functions yet.
* xterm.js and Pyodide come from the jsDelivr CDN, so the page needs Internet access.
  For offline classrooms, they can be served locally instead (change the URLs in
  `index.html`, `src/main.js` and `src/workers/python-worker.js`).
