// RPL-392: 거부만 추가하는 두 번째 검사. push·Jira 가드가 허용한 명령만 받는다.
//
// 명령 줄을 셸이 프로그램에 넘기는 단어로 다시 쓰고, 그 줄을 같은 가드에 한 번 더 판정시킨다.
//   - 기존 분석기의 상태를 읽거나 바꾸지 않는다. 결과는 거부 또는 null(의견 없음)뿐이다.
//   - 이 검사 안의 예외와 한도 초과, 읽지 못한 글은 거부한다.
//   - 안쪽 스크립트는 글자를 보고 건너뛰지 않는다. 항상 가장 단순한 형태로 적은 것과 같은 판정을 받는다.
// 셸 전체를 해석하지 않는다. 알려진 한계는 비공개 기록을 참고한다. 이 파일은 다른 모듈을 import하지 않는다.

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const RESERVED = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time"]);
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "builtin", "nice", "timeout", "sudo", "xargs", "stdbuf", "coproc"]);
const DECLARERS = new Set(["export", "declare", "typeset", "readonly", "local"]);
// 인자가 글자이거나 파일 이름인 프로그램. 인자를 펼쳐도 실행되는 것이 없다.
const TEXT_PROGRAMS = new Set(["echo", "printf", "cat", "grep", "egrep", "fgrep", "rg", "ls", "mkdir", "touch", "cp", "mv", "rm", "test", "[", "[[", ":", "true", "false", "sed", "awk", "jq", "head", "tail", "wc", "sort", "diff", "for", "select", "case", "read", "set"]);
// git이 별칭보다 먼저 실행하는 자체 명령. 하위 명령이 이 중 하나로 적혀 있으면 뒤 인자가 무엇이든 push가 되지 않는다.
const PURE_QUERIES = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "cat-file", "grep", "rev-list", "merge-base", "for-each-ref", "ls-tree", "diff-tree", "diff-index", "name-rev", "show-ref", "cherry", "check-ignore"]);
const NOT_PUSH = new Set([...PURE_QUERIES, "add", "am", "apply", "archive", "branch", "checkout", "cherry-pick", "clean", "clone", "commit", "config", "fetch", "format-patch", "init", "ls-remote", "merge", "mv", "notes", "pull", "reset", "restore", "revert", "rm", "stash", "switch", "tag", "update-ref", "worktree"]);
// 쓰기도 하는 명령의 조회 형태. 인자는 글자 그대로 적힌 것만, 각각 뒤에 공백을 붙여 맞춘다.
const NAME = "[A-Za-z0-9][\\w./-]*";
const REF_FILTER = `--(?:no-)?(?:contains|merged)(?:[ =]${NAME})? |--(?:format|sort)=[\\w:%().,/-]+ `;
const BRANCH_FLAG = `(?:-a|-r|-v|-vv|--all|--remotes|--verbose|--show-current) |${REF_FILTER}`;
const QUERY_FORMS = new Map(Object.entries({
  branch: `(?:${BRANCH_FLAG})*(?:--list (?:${BRANCH_FLAG}|[\\w./*-]+ )*)?`,
  config: "(?:--(?:global|local|system) )*--(?:get|get-all) [A-Za-z][\\w./-]* ",
  fetch: `(?:(?:-q|-v|--quiet|--no-tags) )*(?:[A-Za-z0-9][\\w.-]* (?:(?!tag )${NAME} )*)?`,
  "ls-remote": `(?:(?:--heads|--tags|--refs) )*(?:[A-Za-z0-9][\\w.-]* (?:${NAME} )*)?`,
  remote: "(?:-v )?|get-url [A-Za-z0-9][\\w.-]* ",
  stash: "list ",
  tag: `(?:${REF_FILTER})*(?:(?:-l|--list) (?:${REF_FILTER}|[\\w./*-]+ )*)?`,
  worktree: "list (?:--porcelain )?",
}).map(([name, form]) => [name, new RegExp(`^(?:${form})$`, "u")]));
const MAX_DEPTH = 8;
const MAX_WORDS = 4096; // 명령 하나가 펼쳐지는 단어 수
const MAX_VARIANTS = 1024; // 명령 하나가 가질 수 있는 값 조합 수
const MAX_BRACES = 256; // 단어 하나의 여는 중괄호 수
const MAX_OUTPUT = 400_000;
const UNKNOWN = "\u0000";

class LimitError extends Error {}
const limit = what => { throw new LimitError(`${what} 한도 초과`); };
const baseName = text => text.split("/").pop();
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;

// ---------------------------------------------------------------------------
// 단어 나누기. 단어는 조각(unit) 목록이다: { ch, bare } 글자, { name, bare, raw } 변수, { body, bare, raw } 치환, { raw, bare, bodies } 모르는 확장(bodies: 그 안의 치환).
// ---------------------------------------------------------------------------

const UNCLOSED = "닫히지 않은 치환";
function backtickEnd(s, at) {
  let end = at + 1;
  while (end < s.length && s[end] !== "`") end += s[end] === "\\" ? 2 : 1;
  if (end >= s.length) throw new Error(UNCLOSED);
  return end;
}

// 여는 큰따옴표의 짝. 안쪽 확장의 따옴표는 세지 않는다. 없으면 글의 끝.
function doubleQuoteEnd(s, at) {
  let j = at + 1;
  while (j < s.length && s[j] !== "\"") {
    if (s[j] === "\\") j += 2;
    else if (s[j] === "`" || (s[j] === "$" && "({".includes(s[j + 1] || " "))) j = readExpansion(s, j, false).end;
    else j += 1;
  }
  return j;
}

// `${`의 짝이 되는 `}`와 그 안의 치환들. `quoted`는 큰따옴표 안에 있다는 뜻이다.
function readBraced(s, at, quoted) {
  const bodies = [];
  const collect = unit => { if (unit.body !== undefined) bodies.push(unit.body); if (unit.bodies) bodies.push(...unit.bodies); };
  // 큰따옴표 안에서는 무늬를 받는 연산자일 때만 작은따옴표가 글자를 감싼다.
  const singles = !quoted || /^\$\{[!#]?(?:\w+|[@*])(?:\[[^\]]*\])?[/#%^,]/u.test(s.slice(at, at + 200));
  let j = at + 2;
  while (j < s.length && s[j] !== "}") {
    const c = s[j];
    if (c === "\\") j += 2;
    else if (c === "'" && singles) { j = s.indexOf("'", j + 1) + 1; if (j === 0) throw new Error(UNCLOSED); }
    else if (c === "\"") {
      const end = doubleQuoteEnd(s, j);
      for (let k = j + 1; k < end;) {
        if (s[k] === "\\") k += 2;
        else if (s[k] === "$" || s[k] === "`") { const read = readExpansion(s, k, false); collect(read.unit); k = read.end; } else k += 1;
      }
      j = end + 1;
    } else if (c === "$" || c === "`") { const read = readExpansion(s, j, !quoted); collect(read.unit); j = read.end; } else j += 1;
  }
  if (j >= s.length) throw new Error(UNCLOSED);
  return { bodies, end: j + 1 };
}

// 큰따옴표가 특별하지 않은 글(here-document 본문)에서 실행되는 치환들.
function bodiesInText(s) {
  const bodies = [];
  for (let j = 0; j < s.length;) {
    if (s[j] === "\\") j += 2;
    else if (s[j] === "$" || s[j] === "`") {
      const { unit, end } = readExpansion(s, j, false);
      if (unit.body !== undefined) bodies.push(unit.body);
      if (unit.bodies) bodies.push(...unit.bodies);
      j = end;
    } else j += 1;
  }
  return bodies;
}

// `$(`·`<(` 다음부터 짝이 맞는 `)`의 위치. 없으면 -1.
// here-document 본문과 주석의 따옴표·괄호는 세지 않는다(커밋 메시지에 흔하다).
function closingParen(s, from) {
  let depth = 1;
  let hereDocs = [];
  for (let j = from; j < s.length; j += 1) {
    const c = s[j];
    if (c === "\\") j += 1;
    else if (c === "#" && /\s/u.test(s[j - 1])) { j = s.indexOf("\n", j) - 1; if (j < 0) return -1; }
    else if (c === "<" && s.startsWith("<<<", j)) j += 2;
    else if (c === "<" && s[j + 1] === "<") {
      const doc = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/u.exec(s.slice(j, j + 200));
      if (doc) { hereDocs.push({ end: doc[2] ?? doc[3] ?? doc[4], tabs: doc[1] === "-" }); j += doc[0].length - 1; } else j += 1;
    } else if (c === "\n" && hereDocs.length) {
      for (const { end, tabs } of hereDocs) {
        for (let line = null; line !== end;) {
          if (j >= s.length) return -1;
          const stop = s.indexOf("\n", j + 1) === -1 ? s.length : s.indexOf("\n", j + 1);
          line = s.slice(j + 1, stop);
          if (tabs) line = line.replace(/^\t+/u, "");
          j = stop;
        }
      }
      hereDocs = [];
      j -= 1;
    }
    else if (c === "'") { j = s.indexOf("'", j + 1); if (j === -1) return -1; }
    else if (c === "\"") j = doubleQuoteEnd(s, j);
    else if (c === "`") j = backtickEnd(s, j);
    else if (c === "$" && s[j + 1] === "{") j = readBraced(s, j, false).end - 1;
    else if (c === "(") depth += 1;
    else if (c === ")") { depth -= 1; if (depth === 0) return j; }
  }
  return -1;
}

function readExpansion(s, at, bare) {
  if (s[at] === "`") {
    const end = backtickEnd(s, at);
    return { unit: { body: s.slice(at + 1, end).replace(/\\([\\`$])/gu, "$1"), raw: s.slice(at, end + 1), bare }, end: end + 1 };
  }
  if (s[at + 1] === "(") {
    const end = closingParen(s, at + 2);
    if (end === -1) throw new Error(UNCLOSED);
    return { unit: { body: s.slice(at + 2, end), raw: s.slice(at, end + 1), bare }, end: end + 1 };
  }
  if (s[at + 1] === "{") {
    const { bodies, end } = readBraced(s, at, !bare);
    const raw = s.slice(at, end);
    const simple = /^\$\{([A-Za-z_]\w*)\}$/u.exec(raw);
    return { unit: simple ? { name: simple[1], raw, bare } : { raw, bare, bodies }, end };
  }
  const name = /^[A-Za-z_]\w*/u.exec(s.slice(at + 1, at + 101))?.[0];
  if (name) return { unit: { name, raw: `$${name}`, bare }, end: at + 1 + name.length };
  const special = /^[0-9@*#?$!-]/u.test(s[at + 1] ?? "") ? 2 : 1;
  return { unit: { raw: s.slice(at, at + special), bare }, end: at + special };
}

// 반환: 명령 { start, end, how, words } 와 그대로 옮길 구간 { start, end, script }(here-document)을 적힌 순서로.
function splitLine(s) {
  const items = [];
  let words = [];
  let units = null;
  let wordStart = 0;
  let start = 0;
  let redirect = null;
  let hereDocs = [];
  let lineFrom = 0;
  let i = 0;
  const push = unit => { if (units === null) { units = []; wordStart = i; } if (unit) units.push(unit); };
  const openQuote = () => { push(null); units.push({ ch: "", bare: false }); }; // 따옴표는 앞뒤 이름을 끊는다
  const pushText = text => { openQuote(); for (const ch of text) units.push({ ch, bare: false }); };
  const endWord = () => {
    if (units === null) return;
    words.push({ start: wordStart, end: i, units, redirect: redirect !== null });
    if (redirect === "<<" || redirect === "<<-") hereDocs.push({ end: textOf(units), tabs: redirect === "<<-", expands: units.every(unit => unit.bare) });
    redirect = null;
    units = null;
  };
  const endCommand = how => {
    endWord();
    redirect = null;
    items.push({ start, end: i, how, words });
    words = [];
  };
  const skipHereText = () => {
    const toShell = items.slice(lineFrom).some(item => item.words?.some(word => SHELLS.has(baseName(textOf(word.units)))));
    for (const { end, tabs, expands } of hereDocs) {
      let from = i;
      let found = -1;
      while (from <= s.length && found === -1) {
        const stop = s.indexOf("\n", from) === -1 ? s.length : s.indexOf("\n", from);
        const line = s.slice(from, stop);
        if ((tabs ? line.replace(/^\t+/u, "") : line) === end) found = from;
        from = stop + 1;
      }
      if (found === -1) break; // 끝 줄이 없으면 본문이 아니라 명령으로 읽는다
      items.push({ start: i, end: found, script: toShell, expands });
      items.push({ start: found, end: Math.min(from - 1, s.length), script: false });
      i = Math.min(from - 1, s.length);
    }
    hereDocs = [];
    start = i;
  };
  while (i < s.length) {
    const c = s[i];
    if ((c === "<" || c === ">") && s[i + 1] === "(") {
      const end = closingParen(s, i + 2);
      if (end !== -1) { push({ body: s.slice(i + 2, end), raw: s.slice(i, end + 1), bare: true, process: c }); i = end + 1; continue; }
    }
    if (c === "<" || c === ">" || (c === "&" && s[i + 1] === ">")) {
      const op = /^(?:&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)/u.exec(s.slice(i, i + 3))[0];
      // 연산자에 붙은 숫자·`{이름}`은 파일 번호다.
      const isDescriptor = units !== null && /^(?:[0-9]+|\{[A-Za-z_]\w*\})$/u.test(s.slice(wordStart, i));
      if (isDescriptor) redirect = "fd";
      endWord();
      redirect = op;
      i += op.length;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { endWord(); i += 1; continue; }
    if (c === "\n" || c === ";" || c === "|" || c === "(" || c === ")" || c === "&") {
      const how = (c === "|" || c === "&") && s[i + 1] === c ? c + c : c;
      endCommand(how);
      i += how.length;
      start = i;
      if (c === "\n") { if (hereDocs.length) skipHereText(); lineFrom = items.length; }
      continue;
    }
    if (c === "#" && units === null) { while (i < s.length && s[i] !== "\n") i += 1; continue; }
    if (c === "\\") {
      if (s[i + 1] === "\n") { i += 2; continue; }
      push(null);
      if (i + 1 < s.length) units.push({ ch: s[i + 1], bare: false });
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1) === -1 ? s.length : s.indexOf("'", i + 1);
      pushText(s.slice(i + 1, end));
      i = Math.min(end + 1, s.length);
      continue;
    }
    if (c === "\"") {
      openQuote();
      let j = i + 1;
      while (j < s.length && s[j] !== "\"") {
        if (s[j] === "\\") {
          if (s[j + 1] !== "\n") {
            if (!"$`\"\\".includes(s[j + 1] ?? "")) units.push({ ch: "\\", bare: false });
            units.push({ ch: s[j + 1] ?? "", bare: false });
          }
          j += 2;
          continue;
        }
        if (s[j] === "$" || s[j] === "`") { const read = readExpansion(s, j, false); units.push(read.unit); j = read.end; continue; }
        units.push({ ch: s[j], bare: false });
        j += 1;
      }
      i = Math.min(j + 1, s.length);
      continue;
    }
    if (c === "$" || c === "`") { const read = readExpansion(s, i, true); push(read.unit); i = read.end; continue; }
    push({ ch: c, bare: true });
    i += 1;
  }
  i = Math.min(i, s.length);
  endCommand("end");
  return items;
}

// 단어의 글자. 모르는 확장은 UNKNOWN 하나로 둔다(기존 분석기의 표시와 같은 글자).
const textOf = units => units.map(unit => unit.ch ?? UNKNOWN).join("");

// 조각 목록을 같은 뜻의 셸 글자로 쓴다.
function writeWord(units, context) {
  let out = "";
  let text = null;
  const flush = () => { if (text !== null) out += quote(text); text = null; };
  for (const unit of units) {
    if (unit.ch !== undefined) { text = (text ?? "") + unit.ch; continue; }
    flush();
    const raw = writeExpansion(unit, context);
    out += unit.bare ? raw : `"${raw}"`;
  }
  flush();
  return out === "" ? "''" : out;
}

function writeExpansion(unit, context) {
  if (unit.body === undefined) return unit.raw;
  const body = rewrite(unit.body, { ...context, unlocked: false, depth: context.depth + 1 });
  return body === unit.body ? unit.raw : `${unit.process ?? "$"}(${body})`;
}

// ---------------------------------------------------------------------------
// 전개
// ---------------------------------------------------------------------------

const isOpen = unit => unit.bare && unit.ch === "{";
const isClose = unit => unit.bare && unit.ch === "}";

function sequence(units) {
  if (!units.every(unit => unit.ch !== undefined)) return null;
  const found = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/u.exec(textOf(units));
  if (!found || /\d/u.test(found[1]) !== /\d/u.test(found[2])) return null;
  const numeric = /\d/u.test(found[1]);
  const [from, to] = numeric ? [Number(found[1]), Number(found[2])] : [found[1].codePointAt(0), found[2].codePointAt(0)];
  const step = Math.abs(Number(found[3] ?? 1)) || 1;
  if (Math.abs(to - from) / step >= MAX_WORDS) limit("중괄호 전개");
  const width = numeric && [found[1], found[2]].some(end => /^-?0\d/u.test(end)) ? Math.max(found[1].length, found[2].length) : 0;
  const out = [];
  for (let k = 0; k <= Math.floor(Math.abs(to - from) / step); k += 1) {
    const value = from + (to >= from ? 1 : -1) * k * step;
    const text = numeric ? (value < 0 ? "-" : "") + String(Math.abs(value)).padStart(width - (value < 0 ? 1 : 0), "0") : String.fromCodePoint(value);
    out.push([...text].map(ch => ({ ch, bare: true })));
  }
  return out;
}

function expandBraces(units) {
  const count = units.filter(isOpen).length;
  if (count === 0) return [units];
  if (count > MAX_BRACES) limit("중괄호");
  for (let i = 0; i < units.length; i += 1) {
    if (!isOpen(units[i])) continue;
    let depth = 0;
    let end = -1;
    const commas = [];
    for (let j = i; j < units.length && end === -1; j += 1) {
      if (isOpen(units[j])) depth += 1;
      else if (isClose(units[j])) { depth -= 1; if (depth === 0) end = j; } else if (depth === 1 && units[j].bare && units[j].ch === ",") commas.push(j);
    }
    if (end === -1) continue;
    let middle;
    if (commas.length) {
      const cuts = [i, ...commas, end];
      middle = [];
      for (let k = 0; k + 1 < cuts.length; k += 1) middle.push(...expandBraces(units.slice(cuts[k] + 1, cuts[k + 1])));
    } else middle = sequence(units.slice(i + 1, end));
    if (middle === null) continue;
    const after = expandBraces(units.slice(end + 1));
    if (middle.length * after.length > MAX_WORDS) limit("중괄호 전개");
    const before = units.slice(0, i);
    return middle.flatMap(m => after.map(a => [...before, ...m, ...a]));
  }
  return [units];
}

// 중괄호는 변수보다 먼저 펼쳐진다: `$A{b,c}`는 `$Ab $Ac`다. 펼친 뒤 이어진 이름을 다시 읽는다.
function joinNames(units) {
  const out = [];
  for (const unit of units) {
    const last = out.at(-1);
    if (unit.bare && /^\w$/u.test(unit.ch ?? "") && last?.name !== undefined && last.bare && !last.raw.startsWith("${")) {
      out[out.length - 1] = { name: last.name + unit.ch, raw: last.raw + unit.ch, bare: true };
    } else out.push(unit);
  }
  return out;
}

// 변수 값을 넣고, 따옴표 밖 값은 공백에서 단어를 나눈다. 사라지는 빈 단어도 셸과 같이 뺀다.
function applyValues(units, choice) {
  if (!units.some(unit => choice.has(unit.name))) return units.length ? [units] : [];
  const words = [];
  let word = null;
  for (const unit of units) {
    const value = unit.name === undefined ? undefined : choice.get(unit.name);
    if (value === undefined) { (word ??= []).push(unit); continue; }
    if (!unit.bare) { word ??= []; for (const ch of value) word.push({ ch, bare: false }); continue; }
    for (const ch of value) {
      if (/[ \t\n]/u.test(ch)) { if (word !== null) words.push(word); word = null; } else (word ??= []).push({ ch, bare: false });
    }
  }
  if (word !== null) words.push(word);
  return words;
}

// ---------------------------------------------------------------------------
// 명령 하나
// ---------------------------------------------------------------------------

const isAssignment = text => /^[A-Za-z_]\w*=/u.test(text);

function collectValues(items, values) {
  const add = (name, units) => {
    if (!values.has(name)) values.set(name, new Map());
    if (units.every(unit => unit.ch !== undefined)) {
      const text = textOf(units);
      values.get(name).set(/^\d+$/u.test(text) ? "number" : `=${text}`, text); // 숫자끼리는 판정이 같다
    }
  };
  for (const { words, how } of items) {
    if (!words) continue;
    const texts = words.map(word => textOf(word.units));
    let at = 0;
    while (at < words.length && RESERVED.has(texts[at])) at += 1;
    if ((texts[at] === "for" || texts[at] === "select") && texts[at + 2] === "in") {
      for (const word of words.slice(at + 3)) {
        let list;
        try { list = expandBraces(word.units); } catch (error) { if (!(error instanceof LimitError)) throw error; list = null; }
        if (list === null) { values.set(texts[at + 1], null); break; } // 값이 너무 많다: 쓰는 명령에서 거부한다
        for (const units of list) if (values.get(texts[at + 1]) !== null) add(texts[at + 1], units);
      }
      continue;
    }
    const declares = DECLARERS.has(texts[at]);
    for (let k = declares ? at + 1 : at; k < words.length; k += 1) {
      if (!isAssignment(texts[k])) { if (declares) continue; break; }
      if (k === words.length - 1 && how === "(" && texts[k].endsWith("=")) break; // 배열
      const eq = texts[k].indexOf("=");
      const name = texts[k].slice(0, eq);
      if (values.get(name) !== null) add(name, words[k].units.slice(eq + 1));
    }
  }
}

// 셸 인자에서 `-c` 스크립트가 될 수 있는 단어의 위치. 옵션이 값을 받는지 셸마다 달라 두 경우를 모두 본다.
// 반환: [위치, -c를 짐작만 했는지][]. 분명한 -c가 있으면 그쪽을 쓴다.
function scriptPositions(texts) {
  const found = new Map();
  const seen = new Set();
  const todo = [[0, 0]]; // 위치, -c 여부(0 없음, 1 짐작, 2 분명)
  const add = (k, command) => found.set(k, Math.max(found.get(k) ?? 0, command));
  while (todo.length) {
    const [k, command] = todo.pop();
    const key = `${k} ${command}`;
    if (k >= texts.length || seen.has(key)) continue;
    seen.add(key);
    const text = texts[k];
    if (text === "-" || text === "--") { if (command && k + 1 < texts.length) add(k + 1, command); continue; }
    if (text.includes(UNKNOWN)) {
      if (command) add(k, command);
      // `/`나 공백이 적힌 단어는 옵션이 아니라 파일이나 스크립트다.
      if (!/^[^-+].*[/\s]/su.test(text)) todo.push([k + 1, command || 1], [k + 2, command || 1]);
    } else if (text.startsWith("--")) {
      todo.push([k + 1, command]);
      if (!text.includes("=")) todo.push([k + 2, command]);
    } else if (/^[-+]./u.test(text)) {
      const next = text.includes("c") ? 2 : command;
      todo.push([k + 1, next]);
      if (/[oOR]|file$/u.test(text)) todo.push([k + 2, next]);
    } else if (command) add(k, command);
  }
  return [...found].map(([k, command]) => [k, command === 1]);
}

// 하위 명령까지 글자 그대로 적혀 있어 push가 될 수 없는 git·gh 호출. 앞에는 예약어만 올 수 있다.
function plainCall(words) {
  const literal = word => (word && !word.redirect && word.units.every(unit => unit.ch !== undefined && unit.ch !== UNKNOWN) && !word.units.some(isOpen) ? textOf(word.units) : null);
  let k = 0;
  while (RESERVED.has(literal(words[k]))) k += 1;
  const program = literal(words[k]);
  if (program === "git") {
    // 따옴표 안의 변수는 값이 무엇이든 한 단어라 -C의 값으로 남는다.
    const oneWord = word => literal(word) !== null || (word && !word.redirect && word.units.every(unit => !unit.bare && unit.ch !== UNKNOWN));
    for (k += 1; literal(words[k]) === "-C" && oneWord(words[k + 1]); k += 2);
    const name = literal(words[k]);
    const rest = words.slice(k + 1);
    // git 하위 명령과 별칭 이름에는 `/`가 없다. 그런 이름은 아무것도 실행하지 못한다.
    if (PURE_QUERIES.has(name) || name?.includes("/")) return rest.some(word => word.units.some(unit => unit.body !== undefined)) ? "other" : "query";
    const form = QUERY_FORMS.get(name);
    if (form && rest.every(word => /^\S+$/u.test(literal(word) ?? "")) && form.test(rest.map(word => `${literal(word)} `).join(""))) return "query";
    return NOT_PUSH.has(name) ? "other" : null;
  }
  if (program === "gh") {
    const [group, action] = [literal(words[k + 1]), literal(words[k + 2])];
    if (group === null || group.startsWith("-") || group === "api") return null;
    if (group === "pr") return action !== null && /^(?:list|view|checks|status|diff|comment|edit|review|ready|checkout|close|reopen)$/u.test(action) ? "other" : null;
    return /^(?:issue|run|repo|release|auth|search|workflow|label|gist|cache)$/u.test(group) ? "other" : null;
  }
  return null;
}

// 명령 하나를 다시 쓴다. 바뀐 것이 없으면 적힌 글자를 그대로 돌려준다.
function rewriteCommand(s, { start, end, words }, context) {
  const source = s.slice(start, end);
  // 치환 안의 명령은 어떤 명령의 인자든 실행된다.
  const wordText = word => {
    const same = word.units.every(unit => unit.body === undefined || writeExpansion(unit, context) === unit.raw);
    return same ? s.slice(word.start, word.end) : writeWord(word.units, context);
  };
  let written = "";
  let copied = start;
  for (const word of words) { written += s.slice(copied, word.start) + wordText(word); copied = word.end; }
  written += s.slice(copied, end);
  const args = words.filter(word => !word.redirect);
  if (!args.length) return written;
  const call = plainCall(args);
  // 바깥 옵션에 가려 처음 보게 된 스크립트의 조회는 다시 판정할 것이 없다.
  if (call === "query" && context.unlocked && words.every(word => word.units.every(unit => unit.body === undefined))) return " true ";
  if (call !== null) return written;

  const texts = args.map(word => textOf(word.units));
  let at = 0;
  while (at < args.length - 1 && (RESERVED.has(texts[at]) || isAssignment(texts[at]))) at += 1;
  if (TEXT_PROGRAMS.has(texts[at]) || isAssignment(texts[at])) return written;
  const isKnown = unit => unit.name !== undefined && context.values.has(unit.name);
  const changes = word => word.units.some(unit => isOpen(unit) || isKnown(unit));
  // git·gh·셸이 될 수 있는 명령만 펼친다.
  const mayRun = /git|gh|sh\b|eval|trap/u;
  const usesValue = args.some(word => word.units.some(unit => isKnown(unit) && [...(context.values.get(unit.name)?.values() ?? [])].some(value => mayRun.test(value))));
  if (!(texts.some(text => mayRun.test(text)) || usesValue || WRAPPERS.has(baseName(texts[at])) || texts[at].includes(UNKNOWN) || changes(args[at]))) return written;

  const expanded = args.slice(at).map(word => (word.units.some(isOpen) ? expandBraces(word.units).map(joinNames) : [word.units]));
  const names = [...new Set(expanded.flatMap(forms => forms.flatMap(units => units.filter(isKnown).map(unit => unit.name))))];
  let choices = [new Map()];
  for (const name of names) {
    const values = context.values.get(name);
    if (values === null) limit("변수 값");
    if (values.size === 0) continue;
    if (choices.length * values.size > MAX_VARIANTS) limit("변수 값 조합");
    choices = choices.flatMap(choice => [...values.values()].map(value => new Map(choice).set(name, value)));
  }
  const lead = s.slice(start, args[at].start);
  if (args.slice(at).some(changes) && expanded.reduce((sum, list) => sum + list.length, 0) * choices.length > MAX_WORDS * 4) limit("단어 수");
  const variants = [];
  for (const choice of choices) {
    // 전개 뒤의 단어 목록. 바뀌지 않은 단어는 적힌 그대로 쓴다.
    const list = expanded.flatMap((forms, k) => {
      const word = args[at + k];
      if (!word.units.some(unit => isOpen(unit) || choice.has(unit.name))) return [{ units: word.units, raw: wordText(word) }];
      return forms.flatMap(units => applyValues(units, choice)).map(units => ({ units, raw: writeWord(units, context) }));
    });
    const seen = list.map(item => textOf(item.units));
    // 조회로 확정된 호출은 다시 판정할 것이 없다. 이름을 모르는 명령으로 남지 않게 `true`로 둔다.
    const line = items => lead + (isQueryList(items) ? "true" : items.map(item => item.raw).join(" "));
    let from = 0;
    let unlocked = context.unlocked;
    while (seen[from] === "coproc") from += 1;
    if (from > 0) {
      unlocked = true;
      if (seen[from + 1] === "{" || RESERVED.has(seen[from + 1])) from += 1; // coproc 이름
      // 셸이면 아래에서 안쪽 스크립트를 따로 쓴다.
      if (!seen.slice(from).some(text => SHELLS.has(baseName(text)))) variants.push(line(list.slice(from)));
    } else if (args.slice(at).some(changes)) variants.push(line(list));
    // 안쪽 스크립트: 셸의 -c, eval, trap, env -S
    // `guessed`: 앞의 모르는 단어가 -c일 때만 스크립트다. 확장뿐인 단어 하나면 파일 뒤 인자로 본다.
    const inner = (k, script, prefix, known, guessed = false) => {
      const next = rewrite(script, { ...context, depth: context.depth + 1, unlocked: unlocked || !known });
      if (guessed && next === script && !/\s/u.test(script)) return;
      if (next !== script || !known || from > 0) variants.push(`${line(list.slice(from, k))} ${prefix}${quote(next)}`);
    };
    for (let k = from; k < list.length; k += 1) {
      const name = baseName(seen[k]);
      if (SHELLS.has(name)) {
        const rest = seen.slice(k + 1);
        for (const [p, guessed] of scriptPositions(rest)) inner(k + 1, rest[p], "-c ", p === 1 && /^-[a-z]*c$/u.test(rest[0]), guessed);
      } else if (name === "eval") { inner(k + 1, seen.slice(k + 1).join(" "), "", true); break; } else if (name === "trap" && k === from) {
        const body = seen.slice(k + 1).find(text => text !== "--");
        if (body !== undefined) inner(k + 1, body, "", true);
      } else if (name === "env") {
        const split = seen.findIndex((text, m) => m > k && (text === "-S" || text === "--split-string"));
        if (split !== -1 && seen[split + 1] !== undefined) inner(k + 1, seen[split + 1], "-S ", true);
      }
      if (variants.length > MAX_VARIANTS * 2) limit("읽는 방법");
    }
  }
  const unique = [...new Set(variants)];
  if (!unique.length) return written;
  // 적힌 글자는 이미 판정했다. 치환이나 here-document가 있을 때만 함께 둔다.
  const keep = source.includes("<<") || words.some(word => word.units.some(unit => unit.body !== undefined));
  return `${(keep ? [written, ...unique] : unique).join(" ; ")} `;
}

const isQueryList = list => plainCall(list) === "query" && list.every(item => item.units.every(unit => unit.body === undefined));

function rewrite(s, context) {
  if (context.depth > MAX_DEPTH) { if (/git|gh|[$`{]/u.test(s)) limit("중첩"); return s; }
  const items = splitLine(s);
  const values = new Map(context.values);
  for (const [name, known] of values) if (known !== null) values.set(name, new Map(known));
  collectValues(items, values);
  const inside = { ...context, values };
  let out = "";
  let at = 0;
  let changed = false;
  // 다른 확장이나 본문에 든 치환은 따로 꺼내 앞에 적는다. 기존 분석기가 그 글의 따옴표를 어떻게 읽든 판정된다.
  const lifted = new Set();
  const lift = bodies => { for (const body of bodies) lifted.add(`: $(${rewrite(body, { ...inside, unlocked: false, depth: inside.depth + 1 })}\n)\n`); };
  for (const item of items) {
    out += s.slice(at, item.start);
    const source = s.slice(item.start, item.end);
    let next = source;
    if (item.words) for (const word of item.words) for (const unit of word.units) if (unit.bodies?.length) lift(unit.bodies);
    if (item.expands) lift(bodiesInText(source));
    if (item.words) next = rewriteCommand(s, item, inside);
    else if (item.script) next = rewrite(source, { ...inside, depth: inside.depth + 1 });
    if (next !== source) changed = true;
    out += next;
    at = item.end;
    if (out.length > MAX_OUTPUT && changed) limit("길이");
  }
  if (out.length + [...lifted].reduce((sum, text) => sum + text.length, 0) > MAX_OUTPUT && lifted.size) limit("길이");
  return changed || lifted.size ? [...lifted].join("") + out + s.slice(at) : s;
}

// 셸이 넘기는 단어로 다시 쓴 명령 줄. 바뀐 것이 없으면 null.
export function rewriteAsShellWords(command) {
  const next = rewrite(command, { depth: 0, unlocked: false, values: new Map() });
  return next === command ? null : next;
}

// 거부 출력 또는 null. `judge`는 기존 판정(거부 출력·경고·null을 돌려준다)이고, 새 줄을 처음부터 다시 판정한다.
export function denyByShellWords(command, judge, denyWith) {
  if (!/git|gh|[{=$`]/u.test(command)) return null;
  try {
    const next = rewriteAsShellWords(command);
    if (next === null) return null;
    const verdict = judge(next);
    return verdict?.hookSpecificOutput?.permissionDecision === "deny" ? verdict : null;
  } catch (error) {
    return denyWith(`셸이 실제로 넘기는 인자를 확인하지 못해 차단합니다 (RPL-392): ${String(error?.message ?? error).slice(0, 80)}. 변수·중괄호·셸 옵션을 줄이고 git 명령을 직접 적으세요`);
  }
}
