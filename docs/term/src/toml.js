// A small TOML parser, enough for configuration files:
//   # comments, [table] and [table.sub] headers, key = value lines,
//   "basic strings" (with \n \t \" \\ \uXXXX escapes), 'literal strings',
//   integers, floats, booleans, and one-line arrays.

export class TomlError extends Error {
  constructor(line, message) {
    super(`line ${line}: ${message}`);
    this.line = line;
  }
}

export function parseToml(text) {
  const root = {};
  let table = root;
  text.split(/\r?\n/).forEach((raw, index) => {
    const n = index + 1;
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;

    const header = line.match(/^\[\s*([^\]]+?)\s*\]\s*(#.*)?$/);
    if (header) {
      table = root;
      for (const part of header[1].split('.').map((p) => unquote(p.trim(), n))) {
        if (table[part] === undefined) table[part] = {};
        else if (typeof table[part] !== 'object' || Array.isArray(table[part])) throw new TomlError(n, `"${part}" is not a table`);
        table = table[part];
      }
      return;
    }

    const kv = line.match(/^("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(.*)$/);
    if (!kv) throw new TomlError(n, `expected "key = value", found: ${line}`);
    const key = unquote(kv[1], n);
    const { value, rest } = parseValue(kv[2], n);
    if (rest.trim() && !rest.trim().startsWith('#')) throw new TomlError(n, `unexpected text after the value: ${rest.trim()}`);
    if (Object.prototype.hasOwnProperty.call(table, key)) throw new TomlError(n, `"${key}" is defined twice`);
    table[key] = value;
  });
  return root;
}

function unquote(s, n) {
  if (/^".*"$|^'.*'$/.test(s)) return s.slice(1, -1);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new TomlError(n, `invalid key: ${s}`);
  return s;
}

/** Parse one value at the start of `s`; returns it and the remaining text. */
function parseValue(s, n) {
  s = s.trimStart();
  if (s.startsWith('"')) {
    let out = '';
    for (let i = 1; i < s.length; i++) {
      const c = s[i];
      if (c === '"') return { value: out, rest: s.slice(i + 1) };
      if (c !== '\\') { out += c; continue; }
      const e = s[++i];
      const simple = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f', e: '\x1b' }[e];
      if (simple !== undefined) out += simple;
      else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)); i += 4; }
      else throw new TomlError(n, `invalid escape \\${e ?? ''} in "..." string (use '...' to keep backslashes)`);
    }
    throw new TomlError(n, 'missing closing "');
  }
  if (s.startsWith("'")) {
    const j = s.indexOf("'", 1);
    if (j < 0) throw new TomlError(n, "missing closing '");
    return { value: s.slice(1, j), rest: s.slice(j + 1) };
  }
  if (s.startsWith('[')) {
    const value = [];
    let rest = s.slice(1).trimStart();
    while (!rest.startsWith(']')) {
      if (!rest) throw new TomlError(n, 'missing closing ]');
      const item = parseValue(rest, n);
      value.push(item.value);
      rest = item.rest.trimStart();
      if (rest.startsWith(',')) rest = rest.slice(1).trimStart();
      else if (!rest.startsWith(']')) throw new TomlError(n, 'expected , or ] in array');
    }
    return { value, rest: rest.slice(1) };
  }
  let m;
  if ((m = s.match(/^(true|false)\b/))) return { value: m[1] === 'true', rest: s.slice(m[0].length) };
  if ((m = s.match(/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?/))) {
    return { value: Number(m[0].replace(/_/g, '')), rest: s.slice(m[0].length) };
  }
  throw new TomlError(n, `invalid value: ${s.split('#')[0].trim() || '(nothing)'} (text must be "quoted")`);
}
