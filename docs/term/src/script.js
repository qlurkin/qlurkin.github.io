// The grammar of the shell: turns a command line, or a whole script, into a
// tree that the shell runs (see shell.js).
//
//   list      = and_or ((";" | newline) and_or)*
//   and_or    = pipeline (("&&" | "||") pipeline)*
//   pipeline  = command ("|" command)*
//   command   = simple | if | for | while | until
//   if        = "if" list "then" list ("elif" list "then" list)* ["else" list] "fi"
//   for       = "for" NAME ["in" WORD*] (";" | newline) "do" list "done"
//   while     = "while" list "do" list "done"          (until: the same)
//
// A simple command is kept as text ("ls -l $HOME > out"): the shell expands
// it just before running it, so that variables changed by the previous
// commands (or by a loop) have their new values. The parser only needs to
// know where each command starts and ends, so it skips over quotes and $(...)
// without looking inside them.

export class SyntaxError_ extends Error {
  constructor(message, pos = null) { super(message); this.pos = pos; }
}
/** The text stops in the middle of something ("if" without "fi", open quote...). */
export class IncompleteError extends SyntaxError_ {}

const OPS = ['&&', '||', '2>&1', '1>&2', '>&2', '2>>', '&>', '2>', '>>', ';', '|', '&', '>', '<', '\n'];
const REDIRECT_OPS = new Set(['2>&1', '1>&2', '>&2', '2>>', '&>', '2>', '>>', '>', '<']);
const TO_STREAM = new Set(['2>&1', '1>&2', '>&2']); // no file name after them
const RESERVED = new Set(['then', 'elif', 'else', 'fi', 'do', 'done']);

// ---------------------------------------------------------------- scanner

/** Index of the ")" that closes a "$(" whose content starts at i. */
export function closingParen(text, i) {
  let depth = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { const j = text.indexOf("'", i + 1); if (j < 0) break; i = j; continue; }
    if (c === '"') { i = endOfDoubleQuotes(text, i + 1); continue; }
    if (c === '$' && text[i + 1] === '(') { i = closingParen(text, i + 2); continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  throw new IncompleteError('missing closing ) of $(');
}

/** Index of the '"' that closes double quotes whose content starts at i. */
export function endOfDoubleQuotes(text, i) {
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '"') return i;
    if (c === '$' && text[i + 1] === '(') i = closingParen(text, i + 2);
  }
  throw new IncompleteError('missing closing quote "');
}

/** Cut text into words and operators, keeping each word's raw text and position. */
function scan(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\\' && text[i + 1] === '\n') { i += 2; continue; } // line continuation
    if (c === '\\' && i === text.length - 1) throw new IncompleteError('line continues');
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; continue; } // comment
    const op = OPS.find((o) => text.startsWith(o, i));
    if (op) { tokens.push({ kind: 'op', value: op, start: i, end: i + op.length }); i += op.length; continue; }
    const start = i;
    while (i < text.length && !/[\s;|&<>]/.test(text[i])) {
      const ch = text[i];
      if (ch === '\\') { if (i + 1 >= text.length) throw new IncompleteError('line continues'); i += 2; continue; }
      if (ch === "'") {
        const j = text.indexOf("'", i + 1);
        if (j < 0) throw new IncompleteError("missing closing quote '");
        i = j + 1; continue;
      }
      if (ch === '"') { i = endOfDoubleQuotes(text, i + 1) + 1; continue; }
      if (ch === '$' && text[i + 1] === '(') { i = closingParen(text, i + 2) + 1; continue; }
      i++;
    }
    tokens.push({ kind: 'word', value: text.slice(start, i), start, end: i });
  }
  return tokens;
}

// ---------------------------------------------------------------- parser

/**
 * Parse a program. `check(text)` is called on each simple command, to report
 * its mistakes (a redirection without file name...) before anything runs.
 */
export function parseProgram(text, check = () => {}) {
  const p = new Parser(text, scan(text), check);
  const list = p.list(new Set());
  if (p.peek()) p.unexpected(p.peek());
  return list;
}

class Parser {
  constructor(text, tokens, check) {
    this.text = text; this.tokens = tokens; this.pos = 0; this.check = check;
  }
  peek() { return this.tokens[this.pos]; }
  next() { return this.tokens[this.pos++]; }
  isOp(t, ...ops) { return t?.kind === 'op' && ops.includes(t.value); }
  isWord(t, ...words) { return t?.kind === 'word' && words.includes(t.value); }
  error(message, t) { throw new SyntaxError_(message, t?.start ?? this.text.length); }
  unexpected(t) {
    this.error(t.value === '\n' ? 'unexpected end of line' : `unexpected '${t.value}'`, t);
  }
  newlines() { while (this.isOp(this.peek(), '\n')) this.next(); }
  expect(word) {
    const t = this.next();
    if (!t) throw new IncompleteError(`'${word}' is missing`, this.text.length);
    if (!this.isWord(t, word)) this.error(`'${word}' expected instead of '${t.value === '\n' ? 'end of line' : t.value}'`, t);
  }

  /** Commands separated by ; or newlines, until a keyword of `stops` (or the end). */
  list(stops) {
    const items = [];
    for (;;) {
      this.newlines();
      const t = this.peek();
      if (!t || (t.kind === 'word' && stops.has(t.value))) break;
      items.push(this.andOr());
      const sep = this.peek();
      if (this.isOp(sep, ';', '\n')) { this.next(); continue; }
      if (this.isOp(sep, '&')) this.error('background jobs (&) are not supported', sep);
      if (!sep || (sep.kind === 'word' && stops.has(sep.value))) break;
      this.unexpected(sep);
    }
    return items;
  }

  /** A list that must not be empty (the condition or the body of if, for...). */
  body(stops, what) {
    const items = this.list(stops);
    if (!items.length) {
      if (!this.peek()) throw new IncompleteError(`${what} is missing`, this.text.length);
      this.error(`${what} is empty`, this.peek());
    }
    return items;
  }

  andOr() {
    const parts = [{ op: null, pipeline: this.pipeline() }];
    while (this.isOp(this.peek(), '&&', '||')) {
      const op = this.next().value;
      this.newlines();
      parts.push({ op, pipeline: this.pipeline() });
    }
    return { type: 'andor', parts };
  }

  pipeline() {
    const elems = [this.command()];
    while (this.isOp(this.peek(), '|')) {
      this.next();
      this.newlines();
      elems.push(this.command());
    }
    return elems;
  }

  command() {
    const t = this.peek();
    if (!t) throw new IncompleteError('a command is missing', this.text.length);
    if (t.kind === 'op' && !REDIRECT_OPS.has(t.value)) this.error(`missing command before '${t.value === '\n' ? 'end of line' : t.value}'`, t);
    if (this.isWord(t, 'if')) return this.redirects(this.ifClause());
    if (this.isWord(t, 'for')) return this.redirects(this.forClause());
    if (this.isWord(t, 'while', 'until')) return this.redirects(this.whileClause());
    if (t.kind === 'word' && RESERVED.has(t.value)) this.unexpected(t);
    return this.simple();
  }

  simple() {
    const start = this.peek().start;
    let end = start;
    while (this.peek()) {
      const t = this.peek();
      if (t.kind === 'word') { end = this.next().end; continue; }
      if (!REDIRECT_OPS.has(t.value)) break;
      end = this.next().end;
      if (TO_STREAM.has(t.value)) continue;
      const target = this.next();
      if (target?.kind !== 'word') this.error(`missing file name after ${t.value}`, target ?? t);
      end = target.end;
    }
    const text = this.text.slice(start, end);
    try {
      this.check(text);
    } catch (e) {
      if (e instanceof SyntaxError_ && e.pos === null) e.pos = start;
      throw e;
    }
    return { type: 'cmd', text, pos: start };
  }

  /** Redirections after "done" or "fi": while read line; do ...; done < file */
  redirects(node) {
    const first = this.peek();
    let end = null;
    while (this.peek()?.kind === 'op' && REDIRECT_OPS.has(this.peek().value)) {
      const op = this.next();
      end = op.end;
      if (TO_STREAM.has(op.value)) continue;
      const target = this.next();
      if (target?.kind !== 'word') this.error(`missing file name after ${op.value}`, target ?? op);
      end = target.end;
    }
    node.redirects = end === null ? '' : this.text.slice(first.start, end);
    return node;
  }

  ifClause() {
    this.next(); // if
    const clauses = [];
    let otherwise = null;
    let cond = this.body(new Set(['then']), "the condition after 'if'");
    this.expect('then');
    clauses.push({ cond, body: this.body(new Set(['elif', 'else', 'fi']), "the block after 'then'") });
    for (;;) {
      const t = this.peek();
      if (this.isWord(t, 'elif')) {
        this.next();
        cond = this.body(new Set(['then']), "the condition after 'elif'");
        this.expect('then');
        clauses.push({ cond, body: this.body(new Set(['elif', 'else', 'fi']), "the block after 'then'") });
      } else if (this.isWord(t, 'else')) {
        this.next();
        otherwise = this.body(new Set(['fi']), "the block after 'else'");
        this.expect('fi');
        break;
      } else {
        this.expect('fi');
        break;
      }
    }
    return { type: 'if', clauses, otherwise };
  }

  forClause() {
    this.next(); // for
    const name = this.next();
    if (!name) throw new IncompleteError('a variable name is missing after for', this.text.length);
    if (name.kind !== 'word' || !/^[A-Za-z_]\w*$/.test(name.value)) this.error(`'${name.value}' is not a valid variable name`, name);
    this.newlines();
    let words = null; // null: the arguments of the script ("$@")
    if (this.isWord(this.peek(), 'in')) {
      this.next();
      const start = this.peek()?.start ?? this.text.length;
      let end = start;
      while (this.peek()?.kind === 'word') end = this.next().end;
      words = this.text.slice(start, end);
    }
    if (this.isOp(this.peek(), ';', '\n')) this.next();
    this.newlines();
    this.expect('do');
    const body = this.body(new Set(['done']), "the block after 'do'");
    this.expect('done');
    return { type: 'for', name: name.value, words, body };
  }

  whileClause() {
    const until = this.next().value === 'until';
    const cond = this.body(new Set(['do']), `the condition after '${until ? 'until' : 'while'}'`);
    this.expect('do');
    const body = this.body(new Set(['done']), "the block after 'do'");
    this.expect('done');
    return { type: 'while', until, cond, body };
  }
}

/** The line number of position `pos` in `text`, from 1. */
export function lineOf(text, pos) {
  return text.slice(0, pos ?? text.length).split('\n').length;
}
