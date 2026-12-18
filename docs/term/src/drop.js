// Drag and drop files (or folders) from the real computer onto the terminal:
// they are copied into the current directory of the shell.

import { bytesToData, joinPath } from './vfs.js';

const MAX_FILE = 20 * 1024 * 1024; // the whole file system is in memory and saved after each change

/** Returns a function that removes the overlay. */
export function setupDrop({ element, vfs, cwd, prettyPath, onCopied = () => {} }) {
  const overlay = document.createElement('div');
  overlay.className = 'drop-overlay';
  element.appendChild(overlay);

  let depth = 0; // dragenter/dragleave fire for every child element
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');

  element.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (depth++ === 0) {
      overlay.textContent = `Drop to copy into ${prettyPath(cwd())}`;
      overlay.classList.add('visible');
    }
  });
  element.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  element.addEventListener('dragleave', () => {
    if (depth > 0 && --depth === 0) overlay.classList.remove('visible');
  });
  element.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.classList.remove('visible');
    // Read the list now: dataTransfer is emptied once this handler awaits.
    const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file')
      .map((i) => i.webkitGetAsEntry?.() ?? i.getAsFile());
    const report = await copyAll(items, vfs, cwd());
    toast(summary(report, prettyPath(cwd())), report.errors.length > 0);
    onCopied(report);
  });
  return () => overlay.remove();
}

async function copyAll(items, vfs, dir) {
  const report = { files: [], dirs: 0, errors: [] };
  for (const item of items) {
    try {
      if (item instanceof File) await copyFile(item, item.name, vfs, dir, report);
      else await copyEntry(item, vfs, dir, report);
    } catch (err) {
      report.errors.push(`${item.name}: ${err.reason || err.message}`);
    }
  }
  return report;
}

// A FileSystemEntry: a file or a whole folder.
async function copyEntry(entry, vfs, dir, report) {
  if (entry.isFile) {
    const file = await new Promise((ok, fail) => entry.file(ok, fail));
    await copyFile(file, entry.name, vfs, dir, report);
    return;
  }
  const target = freeName(vfs, dir, entry.name);
  vfs.mkdir(target);
  report.dirs++;
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((ok, fail) => reader.readEntries(ok, fail)); // gives ~100 at a time
    if (!batch.length) break;
    for (const child of batch) {
      try { await copyEntry(child, vfs, target, report); } catch (err) { report.errors.push(`${child.name}: ${err.reason || err.message}`); }
    }
  }
}

async function copyFile(file, name, vfs, dir, report) {
  if (file.size > MAX_FILE) {
    report.errors.push(`${name}: too big (${size(file.size)}, the limit is ${size(MAX_FILE)})`);
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const path = freeName(vfs, dir, name);
  vfs.writeFile(path, bytesToData(bytes), { mode: 0o644 });
  report.files.push({ path, size: bytes.length });
}

/** dir/name, or dir/name-2, dir/name-3... if it already exists (never overwrite). */
function freeName(vfs, dir, name) {
  let path = joinPath(dir, name);
  const dot = name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 2; vfs.exists(path); n++) path = joinPath(dir, `${base}-${n}${ext}`);
  return path;
}

function summary({ files, dirs, errors }, where) {
  const lines = [];
  if (files.length === 1 && !dirs) {
    lines.push(`Copied ${files[0].path.split('/').pop()} (${size(files[0].size)}) into ${where}`);
  } else if (files.length || dirs) {
    const total = files.reduce((n, f) => n + f.size, 0);
    const what = [files.length && `${files.length} file${files.length > 1 ? 's' : ''}`,
      dirs && `${dirs} folder${dirs > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
    lines.push(`Copied ${what} (${size(total)}) into ${where}`);
  }
  for (const e of errors.slice(0, 5)) lines.push(`Not copied: ${e}`);
  if (errors.length > 5) lines.push(`... and ${errors.length - 5} more errors`);
  return lines.join('\n') || 'Nothing to copy';
}

const size = (n) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

let toastTimer = null;
function toast(text, isError) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), isError ? 8000 : 4000);
}
