// RPL-166: Jira tracking guard for Claude Code hooks.
// Pure decision functions. scripts/oh-my-ai.mjs wires them into `hook claude PreToolUse|PostToolUse`.
// Scope: blocks untracked git push / gh pr create (incl. `gh api .../pulls` POST, RPL-303) / create_session and incomplete Jira creates.
// Not a Jira writer: hooks cannot call MCP tools, so PR links are handed back as an instruction.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isAmbiguousRemote } from "./remote-redaction.mjs";
import { denyByShellWords } from "./shell-words-guard.mjs";
import path from "node:path";
import { runInNewContext } from "node:vm";

// Connector identity is matched by server-name pattern, never by a connector UUID: the UUID differs per account.
// Claude Code treats a matcher with characters beyond letters, digits, "_" and "|" as a regex.
const ATLASSIAN_SERVER = "mcp__.*[Aa]tlassian.*__";
const CREATE_JIRA_OP = "createJiraIssue";
const EXECUTE_WRITE_OP = "executeWrite";
// RPL-483: Jira comment tool. Advisory only (new scope in a comment → check whether a new ticket is needed), never a block.
const COMMENT_OP = "addOrEditJiraIssueComment";
export const CREATE_SESSION_TOOL = "mcp__claude-code-remote__create_session";
// RPL-166 11차: one dispatcher group for the PreToolUse hook. The last alternative is the generic createJiraIssue matcher the
// field guard needs for any MCP server (jira-create-field-guard.mjs); it was a second group before, so the hook ran twice.
// Must equal the PreToolUse matcher in claude/settings.json and the claude.jira-tracking-guard spec in
// scripts/merge-runtime-hooks.mjs (the merge compares strings exactly). scripts/test-jira-tracking-guard.mjs enforces this.
export const PRE_TOOL_USE_MATCHER = `^(Bash|${CREATE_SESSION_TOOL}|${ATLASSIAN_SERVER}(${CREATE_JIRA_OP}|${EXECUTE_WRITE_OP}|${COMMENT_OP})|mcp__.+__${CREATE_JIRA_OP})$`;
const CREATE_JIRA_RE = new RegExp(`^${ATLASSIAN_SERVER}${CREATE_JIRA_OP}$`, "u");
const EXECUTE_WRITE_RE = new RegExp(`^${ATLASSIAN_SERVER}${EXECUTE_WRITE_OP}$`, "u");
const COMMENT_RE = new RegExp(`^${ATLASSIAN_SERVER}${COMMENT_OP}$`, "u");
export const isJiraCreateTool = toolName => CREATE_JIRA_RE.test(String(toolName ?? ""));
export const isAtlassianExecuteWriteTool = toolName => EXECUTE_WRITE_RE.test(String(toolName ?? ""));
export const isJiraCommentTool = toolName => COMMENT_RE.test(String(toolName ?? ""));

// RPL-329: a key number starts at 1 (RPL-0 is not a ticket).
const RPL_KEY = /\bRPL-[1-9][0-9]*\b/giu;
// Opt-in marker: the guard acts only in repositories that contain this local file (".oh-my-ai/" is gitignored).
// Ordinary repositories and sessions stay silent.
export const OPT_IN_MARKER = path.join(".oh-my-ai", "jira-tracking.enabled");
const PR_LINE = /^https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+$/u;

// Jira custom fields are matched by ID, not by label: the label is "Product (Target)" with a space on this site,
// and label regexes drift. Values below come from the Owner's brief and are not checked against the live site.
export const PRODUCT_FIELD_ID = "customfield_10108";
export const COMPONENT_FIELD_ID = "customfield_10109";

const DESCRIPTION_FACTS = [
  // RPL-166 8차: the value must start on the same line. `\s*` let "Product:" + the next line satisfy the fact.
  ["Product", /\bProduct[ \t]*[:：][ \t]*\S/iu],
  ["Primary Repository", /\bPrimary[ \t]+Repository[ \t]*[:：][ \t]*\S/iu],
  ["Area", /\bArea[ \t]*[:：][ \t]*\S/iu],
  ["AC", /(?:\bAC\b|Acceptance[ \t]+Criteria)[ \t]*[:：][ \t]*\S/iu],
];

const TICKET_CHOICE_HINT = "AskUserQuestion으로 티켓 선택을 물어라 (기존 RPL 이슈에 연결하거나 새 티켓 생성 중 하나를 사용자가 고르게 한다).";

export function findRplKeys(text) {
  return new Set((String(text ?? "").match(RPL_KEY) ?? []).map(key => key.toUpperCase()));
}

// ---------------------------------------------------------------------------
// Shell command analysis (token level, not regex).
// The lexer splits a command line into simple commands and collects nested bodies the shell would run:
// $(...) and `...` (also inside double quotes). Single-quoted text is data and is never analysed.
// ---------------------------------------------------------------------------

const MAX_NESTING = 8;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const GUARD_PROGRAMS = new Set(["git", "gh", "eval", ...SHELLS]);
// Wrappers: skip forward to the first guarded program, so their own options need no parsing.
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "builtin", "nice", "timeout", "sudo", "xargs", "stdbuf"]);
// RPL-392: programs whose arguments are text or file names, never a command to run. Any other program may run its arguments.
const TEXT_PROGRAMS = new Set(["grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "echo", "printf", "cat", "tee", "ls", "sed", "awk", "gawk", "jq", "tr", "cut", "head", "tail", "wc", "sort", "uniq", "diff",
  "cp", "mv", "rm", "mkdir", "touch", "test", "[", "[[", ":", "true", "false", "which", "whereis", "type", "hash", "man", "help", "set", "read", "for", "select", "case", "function", "alias", "export", "declare", "typeset", "readonly", "local"]);
const RESERVED = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);
// git global options that take a separate value (`-C <path>`). The `--opt=value` forms are single tokens.
const GIT_OPTS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
// Marks a word part the shell expands ($VAR, $(...), `...`). Its value is unknown to this hook.
const DYN = "\u0000";
// Environment names that choose the repository a git call uses. GIT_DIR and GIT_WORK_TREE are resolved like their options
// (`--git-dir`, `--work-tree`). The rest redirect refs, objects, config or the index, which this guard does not model.
const TARGET_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE"]);
const UNMODELLED_GIT_ENV = /^(GIT_COMMON_DIR|GIT_NAMESPACE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_INDEX_FILE|GIT_REPLACE_REF_BASE|GIT_CONFIG(?:_[A-Z0-9_]+)?)$/u;
const isTargetEnvName = name => TARGET_ENV.has(name) || UNMODELLED_GIT_ENV.test(name);
// RPL-392 (review R7-02, round 8): names a shell statement may set for the rest of the line. HOME and XDG_CONFIG_HOME pick the
// global git config, so they taint the line like the destination names do.
// R9: names whose value changes the git config, transport or destination that applies. They are not passed into nested shells or
// eval, and no external exemption is given while one is set.
const isChangingEnv = name => isTargetEnvName(name) || name === "HOME" || name === "XDG_CONFIG_HOME" || name === "GIT_SSH_COMMAND" || name === "GIT_SSH";
const isLineEnvName = name => isChangingEnv(name);
// Read-only git subcommands: they cannot write a remote, so an unknown alias or directory does not change their verdict.
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "cat-file", "grep", "version", "help"]);
// RPL-392: git runs its own commands before it looks at an alias, so an alias with one of these names never runs and needs no lookup.
// A name missing here only costs one lookup. Commands git has deprecated are left out, because git may let an alias replace them.
const BUILTIN_GIT = new Set([...READ_ONLY_GIT, "add", "am", "apply", "archive", "bisect", "branch", "bundle", "check-ignore", "checkout", "cherry", "cherry-pick",
  "clean", "clone", "commit", "commit-tree", "config", "diff-index", "diff-tree", "fetch", "for-each-ref", "format-patch", "fsck", "gc", "hash-object", "init", "ls-remote",
  "ls-tree", "maintenance", "merge", "merge-base", "merge-tree", "mv", "name-rev", "notes", "pull", "push", "range-diff", "read-tree", "rebase", "reflog", "remote",
  "reset", "restore", "rev-list", "revert", "rm", "show-ref", "stash", "submodule", "switch", "symbolic-ref", "tag", "update-index", "update-ref", "worktree", "write-tree"]);
// RPL-392: queries of commands that can also write. The subcommand name does not settle the effect, so every argument is matched (each
// one followed by a space). Anything not listed (another option, a name to create, an expansion) is not a query. Checked with git
// itself: "git branch -v <name>" creates a branch, so a name is accepted only after --list or as the value of an option that takes one.
const QUERY_REF = "[A-Za-z0-9][\\w./-]*";
const REF_FILTER = `(?:--(?:no-)?(?:contains|merged)(?:[ =]${QUERY_REF})?|--(?:format|sort)=[\\w:%().,/-]+)`;
const BRANCH_FLAG = `(?:-a|-r|-v|-vv|-av|-avv|-rv|--all|--remotes|--verbose|--show-current|${REF_FILTER}) `;
const FETCH_FLAG = "(?:-q|-v|--quiet|--verbose|--no-tags|--dry-run) ";
const QUERY_PATTERN = "[A-Za-z0-9][\\w./*-]* ";
const GIT_QUERIES = new Map(Object.entries({
  branch: `(?:${BRANCH_FLAG})*(?:--list (?:${BRANCH_FLAG}|${QUERY_PATTERN})*)?`,
  config: "(?:--(?:global|local|system|show-origin) )*--(?:get|get-all) [A-Za-z][\\w./-]* ",
  // A remote name (no URL or path) and plain source names (no destination, no forced update). It updates remote-tracking refs and
  // FETCH_HEAD, and may add new tags that point into the fetched history. The remote's own config can map other refs.
  fetch: `(?:${FETCH_FLAG})*(?:[A-Za-z0-9][\\w.-]* (?:${FETCH_FLAG}|(?!tag )${QUERY_REF} )*)?`,
  remote: "(?:(?:-v|--verbose) )?|get-url (?:--all |--push )?[A-Za-z0-9][\\w.-]* ",
  stash: "list ",
  tag: `(?:${REF_FILTER} )*(?:(?:-l|--list) (?:${REF_FILTER} |${QUERY_PATTERN})*)?`,
  worktree: "list (?:(?:-v|--verbose|--porcelain) )*",
}).map(([name, args]) => [name, new RegExp(`^(?:${args})$`, "u")]));
// One path word: literal, or with whole variables or substitutions in it.
const QUERY_DIRECTORY = /^(?:\u0000(?:\{[A-Za-z_]\w*\}|\w*)|[\w./~+-])+$/u;
// Names and shell commands that can change which program "git" is or how it runs. A line with one of them keeps the refusal.
const RUNTIME_ENV = /^(?:PATH|path|HOME|ENV|IFS|PAGER|EDITOR|VISUAL|SHELLOPTS|BASHOPTS|GCONV_PATH|(?:GIT_|XDG_|LD_|DYLD_|BASH_|LESS|SSH_|SSL_|CURL_).*|\w+_(?:proxy|PROXY))\+?$/u;
const SHELL_CHANGERS = new Set(["export", "declare", "typeset", "readonly", "local", "alias", "function", "hash", "enable", "eval", "trap", "source", ".", "read", "mapfile", "readarray", "printf", "unset"]);
// A value the hook cannot turn into one path: empty, shell-expanded, or a tilde the shell may expand.
const isUnresolvedValue = value => value === "" || value.includes(DYN) || value.startsWith("~");
const nameOf = token => (token.includes("=") ? token.slice(0, token.indexOf("=")) : token);
const ENV_BUILTINS = new Set(["export", "declare", "typeset", "readonly", "local"]);
const MAX_ENV_TAINT_DEPTH = MAX_NESTING;

function readSingleQuoted(s, start) {
  const end = s.indexOf("'", start);
  return { text: s.slice(start, end === -1 ? s.length : end), end: end === -1 ? s.length : end + 1 };
}

// Body of $( ... ) starting after "$(", tracking nested parens and quotes.
function readSubstitution(s, start) {
  let depth = 1;
  let j = start;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") { j += 2; continue; }
    if (c === "'") { j = readSingleQuoted(s, j + 1).end; continue; }
    if (c === "\"") {
      j += 1;
      while (j < s.length && s[j] !== "\"") j += s[j] === "\\" ? 2 : 1;
      j += 1;
      continue;
    }
    if (c === "(") depth += 1;
    if (c === ")") {
      depth -= 1;
      if (depth === 0) return { body: s.slice(start, j), end: j + 1 };
    }
    j += 1;
  }
  throw new Error("unterminated command substitution");
}

function readBacktick(s, start) {
  let j = start;
  while (j < s.length && s[j] !== "`") j += s[j] === "\\" ? 2 : 1;
  if (j >= s.length) throw new Error("unterminated backtick substitution");
  return { body: s.slice(start, j), end: j + 1 };
}

// RPL-392: an output redirection with a descriptor of two or more digits, or `{name}`, reads two ways. bash takes `10>file` as a
// redirection; dash, and parseShellCommands below, take `10` as a word. A guard judges both readings and refuses when either one is
// refused, so the added reading can only add refusals. The bash reading is the same text with each such descriptor written as `1`,
// which the parser settles. Quoted text is rewritten too (`bash -c '10>x ...'`); the text as written is always judged as well.
const WIDE_DESCRIPTOR = /(^|[\s;|&()"'`])(?:[0-9]{2,}|\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]\s]*\])?\})(?=[<>])/gu;

// RPL-392: a judgement has a time limit. A hook that runs past its own limit is cancelled and the tool call goes on unjudged, so a
// line too costly to judge is refused instead. The limit stops JavaScript anywhere (loops, regular expressions). A git query cannot
// be stopped that way, so its own timeout is cut to the time left. The hook entry point also passes its shared budget in
// (limitJudgingBy), with a small floor so that a slow start does not refuse ordinary commands. It is passed in, not imported: other
// hooks load this file on its own and must not depend on the merge boundary module.
const JUDGE_LIMIT_MS = 2200;
const JUDGE_FLOOR_MS = 300;
let judgeDeadline = null; // on the monotonic clock: a change of the system time neither ends nor extends a judgement
let judgeFault = null; // RPL-520: why a lookup of this judgement gave no answer. Once set, the judgement ends in a refusal.
let withinHookBudget = ms => ms;
export function limitJudgingBy(budget) { withinHookBudget = budget; }
const judgeTimeout = () => Object.assign(new Error("judgement time limit"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
const TIME_LIMIT_REASON = "명령이 크거나 git 응답이 늦어 제한 시간 안에 push 여부를 판정하지 못해 차단합니다 (RPL-392). 명령을 나눠 다시 실행하세요";
export function denyEitherReading(command, judge, { limitMs = JUDGE_LIMIT_MS, denyWith = deny } = {}) {
  let limit = JUDGE_FLOOR_MS;
  try { limit = Math.max(JUDGE_FLOOR_MS, withinHookBudget(limitMs)); } catch { /* the hook budget is spent: keep the floor */ }
  judgeDeadline = performance.now() + limit;
  judgeFault = null;
  try {
    const verdict = runInNewContext("run()", { run: () => judgeThenDeny(command, judge, denyWith) }, { timeout: limit });
    return judgeFault === null ? verdict : denyWith(judgeFault);
  } catch (error) {
    if (judgeFault === null && error?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    return denyWith(judgeFault ?? TIME_LIMIT_REASON);
  } finally {
    judgeDeadline = null;
  }
}
// RPL-520: ends the judgement in a refusal. `code` is an error code, a signal or an exit status, never command text or a config value.
function endJudging(code) {
  judgeFault = code === null ? TIME_LIMIT_REASON
    : `git 조회가 ${code === "ETIMEDOUT" ? "제한 시간 안에 끝나지 않아" : "실패해"}(${code}) push·PR 여부를 확인하지 못했으므로 차단합니다 (RPL-520). git 상태를 확인하고 다시 실행하세요`;
  throw judgeTimeout();
}
// RPL-520: the code of a query that ended without an exit status (signal, time limit, spawn error), or null when git answered. A
// directory that does not exist is an answer too: no repository is there. Without that check it looks like a missing git (ENOENT).
function lookupFault(result, cwd) {
  if (!result.error && result.status !== null) return null;
  const code = result.error?.code ?? result.signal ?? "UNKNOWN";
  return (code === "ENOENT" || code === "ENOTDIR") && cwd !== undefined && !isDirectory(cwd) ? null : code;
}
function isDirectory(dir) {
  try { return statSync(dir).isDirectory(); } catch (error) { return error?.code !== "ENOENT" && error?.code !== "ENOTDIR"; }
}
// spawnSync for a git query made while judging. A query without an answer ends the judgement, it is never "no such value". Outside a
// judgement the result is returned as it is: a caller that decides something reads lookupFault itself.
export function judgeSpawn(argv, { timeout = 3000, ...options } = {}) {
  if (judgeDeadline === null) return spawnSync("git", argv, { encoding: "utf8", timeout, ...options });
  const left = Math.ceil(judgeDeadline - performance.now());
  if (left <= 0) endJudging(null);
  let result;
  try {
    result = spawnSync("git", argv, { encoding: "utf8", ...options, timeout: Math.min(timeout, left), killSignal: "SIGKILL" });
  } catch (error) { result = { status: null, error }; } // an argument Node refuses to pass
  const fault = lookupFault(result, options.cwd);
  if (fault !== null) endJudging(fault);
  if (performance.now() >= judgeDeadline) endJudging(null);
  return result;
}

// RPL-392: the existing verdict comes first and a refusal ends here, unchanged. Only a line it allows is judged once more, as the
// words the shell passes (shell-words-guard.mjs). That step can only refuse; its own faults and limits refuse too.
function judgeThenDeny(command, judge, denyWith) {
  const verdict = judgeReadings(command, judge);
  if (verdict?.hookSpecificOutput?.permissionDecision === "deny") return verdict;
  return denyByShellWords(command, next => judgeReadings(next, judge), denyWith) ?? verdict;
}

function judgeReadings(command, judge) {
  const asWritten = judge(command);
  if (asWritten?.hookSpecificOutput?.permissionDecision === "deny") return asWritten;
  const asBash = command.replace(WIDE_DESCRIPTOR, (_, before) => `${before}1`);
  return asBash === command ? asWritten : (judge(asBash) ?? asWritten);
}

// Returns { commands: string[][], bodies: string[], terminators: string[] }. Words are dequoted.
// terminators[k] is the operator that ended commands[k]: "&&", "||", ";", "|", "&", "(", ")", "\n", or "end" for the last.
//
// RPL-392: with `dropRedirects`, an unquoted redirection (output: `2>&1`, `> file`, `>> file`, `>| file`, `>& file`, `&> file`,
// `&>> file`; input: `< file`, `<& fd`, `<<< text`, `<< end`, `<<- end`) and its file are left out of the words, because
// the shell never passes them to the program. A redirection this parser cannot settle (expansion in the file name, no file name,
// process substitution) is kept as one extra word at the END of its command, so a push still sees it as a refspec and is refused (fail closed). A command with --no-verify keeps all of its
// redirections the same way: that combination was refused before, and leaving it out must not open it. `<>` is kept too. xargs turns
// its input into arguments, so a command with xargs keeps an input redirection as separate words (operator, value) and is marked
// `xargsInput`: both guards refuse a push whose arguments come from there. A here-document body is still read as commands.
// push-guard uses the same option, so both guards judge the same words. It is off by default (ci-watch reads the plain words).
export function parseShellCommands(input, { dropRedirects = false } = {}) {
  const s = String(input ?? "");
  const commands = [];
  const terminators = [];
  const bodies = [];
  let words = [];
  let word = null;
  let i = 0;
  let redirect = null; // redirection still waiting for its file name, as text
  // RPL-392: here-documents whose text starts at the next line end, and the offset up to which the input is such text. Its lines are
  // still read as commands, but marked `hereText`, so that a sentence naming a push is not read as a program given that push to run.
  let hereDocs = [];
  let hereTextEnd = -1;
  // RPL-392: the command has an expansion outside double quotes (or one an outer shell makes), which can become any number of words.
  const expandedBefore = s.includes(DYN);
  let openExpansion = expandedBefore;
  let lineStart = 0;
  let redirects = []; // finished redirections of the current command: { op, value, settled, dynamic }
  const endWord = () => {
    if (word === null) return;
    if (redirect === null) words.push(word);
    // The expansion mark is shown as "$": a NUL in a branch name makes the later git lookup throw, and a guard fault allows the call.
    else redirects.push({ op: redirect, value: word.replaceAll(DYN, "$"), settled: !word.includes(DYN) && !redirect.endsWith("<>"), dynamic: word.includes(DYN) });
    if (redirect !== null && /<<-?$/u.test(redirect) && word !== "") hereDocs.push({ end: word, tabs: redirect.endsWith("-") });
    redirect = null;
    word = null;
  };
  // Text read by a shell on the same line is a script, and text without its end line is not a here-document: neither is marked.
  const startHereText = at => {
    const toShell = commands.slice(lineStart).some(items => items.some(token => SHELLS.has(baseName(token))));
    let from = at;
    for (const { end, tabs } of hereDocs) {
      let found = -1;
      for (let start = from; found === -1 && start < s.length;) {
        const stop = s.indexOf("\n", start) === -1 ? s.length : s.indexOf("\n", start);
        const line = s.slice(start, stop);
        if ((tabs ? line.replace(/^\t+/u, "") : line) === end) found = stop;
        start = stop + 1;
      }
      if (found === -1) break;
      from = found + 1;
      if (!toShell) hereTextEnd = found;
    }
    hereDocs = [];
  };
  const endRedirect = () => { endWord(); if (redirect !== null) { redirects.push({ op: redirect, value: "", settled: false }); redirect = null; } };
  const endCommand = (how = "end") => {
    endRedirect();
    // git also accepts the shortened option name
    const keepAll = words.some(token => token.startsWith("--no-veri"));
    if (redirects.some(item => item.op.includes("<")) && words.some(isXargs)) words.xargsInput = true;
    // The kept text no longer carries the expansion mark, so the command itself records it (see the dynamic program name check).
    if (redirects.some(item => item.dynamic)) words.dynamicRedirect = true;
    for (const { op, value, settled } of redirects) {
      if (words.xargsInput && op.includes("<")) words.push(op, value);
      else if (keepAll || !settled) words.push(op + value);
    }
    redirects = [];
    if (i <= hereTextEnd) words.hereText = true;
    if (openExpansion) words.openExpansion = true;
    openExpansion = expandedBefore;
    if (words.length) { commands.push(words); terminators.push(how); }
    words = [];
  };
  while (i < s.length) {
    const c = s[i];
    // Process substitution (`<(...)`, `>(...)`) is one word of unknown value, like `$(...)`. It does not end the command.
    // One that is never closed (text in a here-document) is not a substitution: `<` is a plain character and `(` ends the command.
    if (dropRedirects && (c === "<" || c === ">") && s[i + 1] === "(") {
      let closed = null;
      try { closed = readSubstitution(s, i + 2); } catch { /* not closed */ }
      if (closed !== null) { bodies.push(closed.body); word = (word ?? "") + DYN; i = closed.end; continue; }
      if (c === "<") { if (redirect !== null) endRedirect(); word = (word ?? "") + c; i += 1; continue; }
    }
    // A `{name}>` prefix is not settled here: it stays a word, as before.
    if (dropRedirects && (c === ">" || c === "<" || (c === "&" && s[i + 1] === ">")) && !/<$|^\{.*\}$/u.test(word ?? "")) {
      const op = /^(?:&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)/u.exec(s.slice(i, i + 3))[0];
      // Only one bare digit, standing alone right before `>` or `<`, is a file descriptor. `x2>f` or `'2'>f` keeps its 2 as an argument.
      const isFd = c !== "&" && redirect === null && /^[0-9]$/u.test(word ?? "") && /^(?:|[\s;|&()])[0-9]$/u.test(s.slice(Math.max(0, i - 2), i));
      const fd = isFd ? word : "";
      if (isFd) word = null;
      endRedirect();
      redirect = fd + op;
      i += op.length;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { endWord(); i += 1; continue; }
    if (c === "\n" || c === ";" || c === "|" || c === "(" || c === ")") {
      const how = c === "|" && s[i + 1] === "|" ? "||" : c;
      endCommand(how); i += how.length;
      if (c === "\n") { if (hereDocs.length) startHereText(i); lineStart = commands.length; }
      continue;
    }
    if (c === "&") {
      // "&>", ">&", "<&" are redirections, not command separators.
      if (s[i + 1] === ">" || s[i - 1] === ">" || s[i - 1] === "<") { word = (word ?? "") + c; i += 1; continue; }
      const how = s[i + 1] === "&" ? "&&" : "&";
      endCommand(how); i += how.length; continue;
    }
    if (c === "#" && word === null) { // comment to end of line
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    // RPL-166 11차: backslash-newline is a line continuation, not a word character or a separator.
    if (c === "\\" && s[i + 1] === "\n") { i += 2; continue; }
    if (c === "\\" && s[i + 1] === "\r" && s[i + 2] === "\n") { i += 3; continue; }
    if (c === "\\") { word = (word ?? "") + (s[i + 1] ?? ""); i += 2; continue; }
    if (c === "'") { const q = readSingleQuoted(s, i + 1); word = (word ?? "") + q.text; i = q.end; continue; }
    if (c === "\"") {
      let j = i + 1;
      let buf = "";
      while (j < s.length && s[j] !== "\"") {
        if (s[j] === "\\" && s[j + 1] === "\n") { j += 2; continue; } // line continuation inside double quotes
        if (s[j] === "\\") { buf += s[j + 1] ?? ""; j += 2; continue; }
        if (s[j] === "$" && s[j + 1] === "(") { const r = readSubstitution(s, j + 2); bodies.push(r.body); buf += DYN; j = r.end; continue; }
        if (s[j] === "`") { const r = readBacktick(s, j + 1); bodies.push(r.body); buf += DYN; j = r.end; continue; }
        if (s[j] === "$") { buf += DYN; j += 1; continue; }
        buf += s[j];
        j += 1;
      }
      word = (word ?? "") + buf;
      i = j + 1;
      continue;
    }
    if (c === "$" || c === "`") openExpansion = true;
    if (c === "$" && s[i + 1] === "(") { const r = readSubstitution(s, i + 2); bodies.push(r.body); word = (word ?? "") + DYN; i = r.end; continue; }
    if (c === "`") { const r = readBacktick(s, i + 1); bodies.push(r.body); word = (word ?? "") + DYN; i = r.end; continue; }
    if (c === "$") { word = (word ?? "") + DYN; i += 1; continue; }
    word = (word ?? "") + c;
    i += 1;
  }
  endCommand();
  return { commands, bodies, terminators };
}

function baseName(token) {
  return path.posix.basename(String(token));
}

const isXargs = token => baseName(token) === "xargs";

function isAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token);
}

const HEAD_REF = "HEAD";
// Marks "every local branch" in a target's branch list (push --all / --mirror).
const ALL_BRANCHES = "*";
// `git` global options that move the target repository. `-C` paths are relative to the previous `-C`.
// `--git-dir` / `--work-tree` also resolve against the current target directory.
// `git push` options that take a separate value: that value is not a remote or refspec.
const PUSH_OPTS_WITH_VALUE = new Set(["-o", "--push-option", "--receive-pack", "--exec"]);
// RPL-392: git accepts a shortened long option (`--mir`). The options that change what a push writes, or that take the next word,
// are read by their full name here, for both guards. git refuses an ambiguous short form, so naming the first match (the most
// dangerous one comes first) refuses no push that git would run. Other options are returned as written.
const PUSH_LONG_OPTIONS = ["--force", "--mirror", "--all", "--branches", "--delete", "--push-option", "--receive-pack", "--exec", "--repo"];
export function fullPushOption(token) {
  if (!/^--[a-z]/u.test(token)) return token;
  const eq = token.indexOf("=");
  const name = eq === -1 ? token : token.slice(0, eq);
  const full = PUSH_LONG_OPTIONS.find(option => option.startsWith(name));
  return full === undefined ? token : full + (eq === -1 ? "" : token.slice(eq));
}
// `gh pr create` options that take a separate value; those values are not positional words.
const GH_PR_CREATE_VALUE_OPTS = new Set(["-t", "--title", "-b", "--body", "-B", "--base", "-H", "--head", "-l", "--label", "-a", "--assignee", "-r", "--reviewer", "-m", "--milestone", "--project", "-T", "--template", "-F", "--body-file", "-R", "--repo"]);

// `shell -c '<script>'`, `sh -lc "<script>"`: the script is the argument after the flag that contains "c".
function shellScript(args) {
  for (let k = 0; k < args.length; k += 1) {
    const token = args[k];
    if (token === "-o" || token === "+o") { k += 1; continue; }
    if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(token)) return args[k + 1] ?? null;
    if (token.startsWith("-") || token.startsWith("+")) continue;
    return null; // script file or stdin: the contents are not available to the hook
  }
  return null;
}

// Branches a push writes: the destination of each refspec ("+src:dst", "dst", "refs/heads/dst"), or HEAD when none is named.
// RPL-166 8차: `--all`, `--branches`, `--mirror` push every local branch, not only HEAD. Each is judged on its own.
// RPL-392: the branch a push destination names, for both guards. git reads `@` as HEAD and `heads/x` as refs/heads/x.
export const pushBranchName = dst => (dst === "@" ? HEAD_REF : dst.replace(/^(?:refs\/)?heads\//u, ""));
const PUSH_ALL_FLAGS = new Set(["--all", "--branches", "--mirror"]);
function pushTarget(args) {
  const positional = [];
  let all = false;
  let deleteFlag = false;
  let repoOption = null; // `--repo <repository>` names the repository when no positional word does
  for (let k = 0; k < args.length; k += 1) {
    const token = fullPushOption(args[k]);
    if (token.startsWith("--repo=")) repoOption = token.slice("--repo=".length);
    if (token === "--repo") { k += 1; repoOption = args[k] ?? null; continue; }
    if (PUSH_OPTS_WITH_VALUE.has(token)) { k += 1; continue; }
    if (PUSH_ALL_FLAGS.has(token)) { all = true; continue; }
    if (token === "-d" || token === "--delete") { deleteFlag = true; continue; }
    if (token.startsWith("-")) continue;
    positional.push(token);
  }
  // RPL-392: the remote name, for the remote-tracking check. git ignores --repo beside a positional repository. Two different names
  // are an unclear target, so the repository counts as unknown rather than as either one.
  const unclear = repoOption !== null && positional.length > 0 && positional[0] !== repoOption;
  const remote = unclear ? DYN : (positional[0] ?? repoOption);
  if (all) return { remote, branches: [ALL_BRANCHES], deleted: [], srcs: null, implicit: false, multi: true };
  const refspecs = positional.slice(1); // positional[0] is the remote
  // RPL-392 (round 4): no refspec = an implicit push; its destination is decided by Git's @{push}, see resolvePushTarget.
  if (!refspecs.length) return { remote, branches: [HEAD_REF], deleted: [], srcs: [HEAD_REF], implicit: true };
  const branches = [];
  const srcs = []; // RPL-392 (round 3): the local source of each refspec, parallel to branches ("" for a deletion)
  const deleted = []; // RPL-392: a deletion carries no new branch name, so the naming rule skips it
  for (const spec of refspecs) {
    const bare = spec.replace(/^\+/u, "");
    const colon = bare.lastIndexOf(":");
    const dst = bare.slice(colon + 1);
    const name = !dst ? HEAD_REF : pushBranchName(dst);
    branches.push(name);
    const isDelete = deleteFlag || spec.startsWith(":") || spec.startsWith("+:");
    // RPL-392 (round 4): the source stays exactly as written (a full ref when given). It is resolved to a SHA later, never stripped.
    const src = isDelete ? "" : (colon === -1 ? bare : bare.slice(0, colon));
    srcs.push(isDelete ? "" : (src || HEAD_REF));
    if (isDelete) deleted.push(name);
  }
  // RPL-392 (R9): a wildcard refspec (`refs/heads/*:refs/heads/*`) writes every matching branch.
  return { remote, branches, deleted, srcs, implicit: false, multi: refspecs.some(spec => spec.includes("*")) };
}

// RPL-392: a command-line setting that can make a push write other branches than its words say. Returns null for one that cannot,
// else when it matters: "always", or "implicit" for a push that names no refspec.
function wideningConfig(configArg, fromEnv) {
  const at = configArg.indexOf("=");
  const key = (at === -1 ? configArg : configArg.slice(0, at)).toLowerCase();
  const value = fromEnv ? DYN : (at === -1 ? "true" : configArg.slice(at + 1).toLowerCase());
  if (key.includes(DYN)) return "always";
  if (/^remote\..*\.mirror$/u.test(key)) return /^(?:false|no|off|0|)$/u.test(value) ? null : "always";
  if (key === "push.default") return /^(?:simple|current|nothing)$/u.test(value) ? null : "implicit";
  if (/^include(?:if\..*)?\.path$/u.test(key)) return "always";
  return /^(?:remote\..*\.push|branch\..*\.merge)$/u.test(key) ? "implicit" : null;
}

// `git subtree [options] push <repository> <refspec>`: the words of the push it makes, or null when it is another subtree command.
const SUBTREE_OPTS_WITH_VALUE = new Set(["-P", "--prefix", "-m", "--message", "-b", "--branch", "--annotate", "--onto"]);
function subtreePushArgs(rest) {
  const words = [];
  for (let k = 0; k < rest.length; k += 1) {
    if (SUBTREE_OPTS_WITH_VALUE.has(rest[k])) k += 1;
    else if (!rest[k].startsWith("-")) words.push(rest[k]);
  }
  return words[0] === "push" ? words.slice(1) : null;
}

// RPL-392: the branch `git switch` / `git checkout` may move to, or null when it moves to none. DYN = unknown (`-`, detached, an
// expansion). `git checkout x` may restore a file named x instead; it counts as a move, since a move only adds a candidate.
function switchedBranch(subcommand, rest) {
  // An expansion may be empty, and a redirection the parser kept is no argument. Either one hides how many words git gets.
  const unsettled = token => token.includes(DYN) || /^(?:[0-9]+|&)?[<>]/u.test(token);
  const letters = subcommand === "switch" ? /^-[A-Za-z]*?[cC](.*)$/u : /^-[A-Za-z]*?[bB](.*)$/u;
  const positional = [];
  let track = false;
  const unknown = name => name === undefined || name === "" || name === "-" || name.includes(DYN) || name.includes("@{");
  const to = name => (unknown(name) ? DYN : pushBranchName(name));
  for (let k = 0; k < rest.length; k += 1) {
    const token = rest[k];
    if (token === "--") {
      if (subcommand === "checkout" && k + 1 < rest.length) return rest.slice(k + 1).some(unsettled) ? DYN : null;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token : token.slice(0, eq);
      const creates = (name.length > 4 && ["--create", "--orphan"].some(option => option.startsWith(name))) || (name.length > 7 && "--force-create".startsWith(name));
      if (creates) return to(eq === -1 ? rest[k + 1] : token.slice(eq + 1));
      if (name.length > 3 && "--detach".startsWith(name)) return to(DYN);
      if (name.length > 3 && "--track".startsWith(name)) track = true;
      if (token === "--conflict" || token === "--pathspec-from-file") k += 1;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      const created = letters.exec(token);
      if (created) return to(created[1] || rest[k + 1]);
      if (token.includes("d")) return to(DYN);
      if (token.includes("t")) track = true;
      continue;
    }
    positional.push(token);
  }
  const [name] = positional;
  if (positional.length > 1 && positional.some(unsettled)) return DYN;
  if (name === undefined || name === HEAD_REF || name === "@" || (subcommand === "checkout" && positional.length > 1)) return null;
  if (track) return to(name.replace(/^(?:refs\/)?(?:remotes\/)?[^/]+\//u, ""));
  return to(name);
}

// RPL-392: the branches HEAD may be on when a push runs: the branch before the line (null), always, and every branch move read so far.
// A move only adds a candidate. It never removes the branch before the line, because the guard cannot know that a move succeeded or
// that nothing moved HEAD back. So reading moves can add refusals, but never allow a push that was refused without them.
function possibleHeads(moves, where) {
  const inside = (a, b) => `${a}/`.startsWith(`${b}/`);
  // A directory inside the other one is probably the same repository. A move in an unknown repository may be in this one.
  const names = moves.filter(move => move.unverified || inside(where.cwd, move.cwd) || inside(move.cwd, where.cwd)).map(move => move.branch);
  return names.length ? [...new Set([null, ...names])] : undefined;
}

// `git [global options] <subcommand> ...`: returns the subcommand, the target repository and the remaining args.
// `-C` takes effect at once, so later relative paths resolve against it. `--git-dir` / `--work-tree` and the GIT_DIR /
// GIT_WORK_TREE environment are resolved after the loop, from the final directory, as git does. A command-line option
// overrides the environment value (git's own precedence). An unresolved value (`$`, `~`, empty) or an unmodelled GIT_* name
// makes the target unverified: the caller must block it rather than guess.
function parseGitGlobals(args, cwd, env = {}, cwdChanged = false) {
  const target = { cwd, gitDir: null, workTree: null, unverified: false, reason: null, aliases: null, configOverride: false, aliasOverride: false, envOverride: false, pushConfig: [] };
  let gitDirOpt = null;
  let workTreeOpt = null;
  const cwdOpts = [];
  let result = { subcommand: null, rest: [] };
  for (let k = 0; k < args.length; k += 1) {
    const token = args[k];
    // RPL-392 (review N-01, round 7; R8): `-c <k>=<v>` and `--config-env` can set push.default, remote.<r>.push or an alias for this
    // one call, which the config-based judgement never sees. Any such global option marks the target (all spellings are covered).
    // A `-c alias.*` option is also marked, so the alias it defines is refused when it is run.
    const configArg = token === "-c" || token === "--config-env" ? (args[k + 1] ?? "")
      : token.startsWith("--config-env=") ? token.slice("--config-env=".length)
        : token.startsWith("-c") ? token.slice(2) : null;
    if (configArg !== null) {
      target.configOverride = true;
      const widens = wideningConfig(configArg, token.startsWith("--config-env"));
      if (widens !== null) target.pushConfig.push(widens);
      if (/^alias\./iu.test(configArg)) {
        target.aliasOverride = true;
        const at = configArg.indexOf("=");
        const fromEnv = token.startsWith("--config-env"); // the value is the name of a variable, so the alias is unknown
        target.aliases = { ...target.aliases, [configArg.slice("alias.".length, at === -1 ? undefined : at).toLowerCase()]: at === -1 || fromEnv ? DYN : configArg.slice(at + 1) };
      }
    }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq === -1 ? token : token.slice(0, eq);
    if (name === "-C" || name === "--git-dir" || name === "--work-tree") {
      const value = eq === -1 ? args[k + 1] : token.slice(eq + 1);
      if (value === undefined) break;
      if (eq === -1) k += 1;
      if (isUnresolvedValue(value)) target.unverified = true;
      if (name === "-C") cwdOpts.push(value);
      if (name === "-C") target.cwd = path.resolve(target.cwd, value);
      else if (name === "--git-dir") gitDirOpt = value;
      else workTreeOpt = value;
      continue;
    }
    if (GIT_OPTS_WITH_VALUE.has(token)) { k += 1; continue; }
    if (token.startsWith("-")) continue;
    result = { subcommand: token, rest: args.slice(k + 1) };
    break;
  }
  // A directory change earlier in the line (cd, pushd, env -C) moves the relative start point. Only literal absolute -C
  // paths name the target without it; anything else (no -C, relative or shell-expanded -C) is unknown.
  if (cwdChanged && !(cwdOpts.length && cwdOpts.every(value => path.isAbsolute(value) && !isUnresolvedValue(value)))) {
    target.unverified = true;
    target.reason = "cd·pushd·env -C 등으로 작업 디렉터리가 바뀌어 hook 실행 위치가 대상이 아님";
  }
  for (const [name, value] of Object.entries(env)) {
    if (UNMODELLED_GIT_ENV.test(name)) target.unverified = true;
    if (TARGET_ENV.has(name) && isUnresolvedValue(value)) target.unverified = true;
    // RPL-392 (review R7-02, round 8): HOME and XDG_CONFIG_HOME decide which global .gitconfig applies, and the destination-changing
    // names above change the target itself. This command's own values differ from the hook's, so the push is judged as unknown.
    if (isChangingEnv(name)) target.envOverride = true;
  }
  const gitDirRaw = gitDirOpt ?? env.GIT_DIR ?? null;
  const workTreeRaw = workTreeOpt ?? env.GIT_WORK_TREE ?? null;
  target.gitDir = gitDirRaw === null ? null : path.resolve(target.cwd, gitDirRaw);
  target.workTree = workTreeRaw === null ? null : path.resolve(target.cwd, workTreeRaw);
  return { ...result, target };
}

// `gh [-R|--repo <owner/repo>] pr create [--head <branch>]`: null unless this is `pr create`.
function ghPrCreateHead(args) {
  const positional = [];
  let head = null;
  let repo = null; // `-R` / `--repo` value: the repository the PR is created in, when given
  for (let k = 0; k < args.length; k += 1) {
    const token = args[k];
    if (GH_PR_CREATE_VALUE_OPTS.has(token)) {
      if (token === "-H" || token === "--head") head = args[k + 1] ?? null;
      if (token === "-R" || token === "--repo") repo = args[k + 1] ?? null;
      k += 1;
      continue;
    }
    if (token.startsWith("--head=")) { head = token.slice("--head=".length); continue; }
    if (/^-H./u.test(token)) { head = token.slice(2); continue; }
    if (token.startsWith("--repo=")) { repo = token.slice("--repo=".length); continue; }
    if (/^-R./u.test(token)) { repo = token.slice(2); continue; }
    if (token.startsWith("-")) continue;
    positional.push(token);
  }
  if (positional[0] === "api") return ghApiPrCreate(args);
  // `gh pr new` is gh's alias of `gh pr create` (RPL-166 8차).
  if (positional[0] !== "pr" || (positional[1] !== "create" && positional[1] !== "new")) return null;
  return {
    head: head ? head.slice(head.lastIndexOf(":") + 1) : null, // "owner:branch" -> "branch"
    headOwner: head && head.includes(":") ? head.slice(0, head.lastIndexOf(":")) : null, // RPL-166 10차: the fork owner
    repo,
    titleCheck: ghPrCreateTitle(args), // RPL-311
    prText: ghPrCreateText(args), // RPL-371: this call's own title and body, the only command text that may carry a key
  };
}

// RPL-371 / RPL-311: ONE parser for the title and body of `gh pr create`. The title check and the key text both read it, so the
// two readings cannot drift apart (MAJOR-1: `--body-file --title=RPL-1` made the key text skip a value the title check consumed).
// pflag rules: a value option takes its inline value or the next word (even one starting with "-"); a repeated option keeps
// its last value; in a short cluster the first value letter takes the rest of the word or the next word; other letters are
// boolean. `-F/--body-file` is consumed as a path and never counted as text.
const GH_PR_CREATE_SHORT_VALUE = new Set(["t", "T", "b", "B", "H", "l", "a", "r", "m", "F", "R", "p"]);
const GH_PR_CREATE_LONG_VALUE = new Set(["--title", "--template", "--body", "--base", "--head", "--label", "--assignee", "--reviewer", "--milestone", "--project", "--body-file", "--repo", "--recover"]);
const GH_PR_CREATE_FILL_LONG = new Set(["--fill", "--fill-first", "--fill-verbose", "--web", "--template"]);
function parseGhPrCreateArgs(args) {
  let title = null;
  let body = null;
  let fill = null;
  for (let k = 0; k < args.length; k += 1) {
    const token = args[k];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq > 0 ? token.slice(0, eq) : token;
      if (GH_PR_CREATE_FILL_LONG.has(name)) fill = name;
      if (GH_PR_CREATE_LONG_VALUE.has(name)) {
        let value = eq > 0 ? token.slice(eq + 1) : null;
        if (value === null) { value = args[k + 1] ?? null; k += 1; }
        if (name === "--title") title = value;
        if (name === "--body") body = value;
      }
      continue;
    }
    if (!/^-[A-Za-z]/u.test(token)) continue;
    for (let c = 1; c < token.length; c += 1) {
      const ch = token[c];
      if (ch === "f" || ch === "w") fill = `-${ch}`;
      if (!GH_PR_CREATE_SHORT_VALUE.has(ch) && ch !== "b") continue;
      let value = token.slice(c + 1);
      if (value === "") { value = args[k + 1] ?? null; k += 1; }
      if (ch === "T") fill = "-T";
      if (ch === "t") title = value;
      if (ch === "b") body = value;
      break;
    }
  }
  return { title, body, fill };
}

// RPL-311: the `--title` of `gh pr create`, read independently of the head/repo parse above. `problem` is non-null when the
// title cannot be trusted as written (missing, filled from commits/template/web, or produced by shell expansion).
function ghPrCreateTitle(args) {
  const parsed = parseGhPrCreateArgs(args);
  return titleVerdict(parsed.title, parsed.fill);
}

// RPL-371: the text this call names as its own ticket position: the effective title and body (pflag last-wins).
function ghPrCreateText(args) {
  const { title, body } = parseGhPrCreateArgs(args);
  return [title, body].filter(value => typeof value === "string").join("\n");
}

// Shared by gh pr create and REST pulls. `fill` names an option that lets gh pick or complete the title itself.
function titleVerdict(title, fill, extraProblem = null) {
  if (extraProblem) return { title: null, problem: extraProblem };
  if (fill) return { title: null, problem: `${fill} 옵션은 제목을 gh가 채우므로 제목의 RPL 키를 확인할 수 없음` };
  if (title === null || title.trim() === "") return { title: null, problem: "PR 제목(--title)이 없어 RPL 키를 확인할 수 없음" };
  if (title.includes(DYN) && !findRplKeys(title).size) return { title, problem: "PR 제목이 셸 변수·치환이라 RPL 키를 확인할 수 없음" };
  return { title, problem: null };
}

// RPL-303: `gh api` options that take a separate value. -H is a header here, not --head.
const GH_API_FIELD_OPTS = new Set(["-f", "--raw-field", "-F", "--field"]);
const GH_API_VALUE_OPTS = new Set(["-X", "--method", "--input", "-H", "--header", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview", "--hostname", ...GH_API_FIELD_OPTS]);
// `[/]repos/<owner>/<repo>/pulls` exactly; `{owner}`/`{repo}` placeholders mean the current repository.
const GH_API_PULLS_PATH = /^\/?repos\/([^/\s]+)\/([^/\s]+)\/pulls\/?$/u;

// RPL-310: `gh api graphql` (github.com `/graphql`, GHES `/api/graphql`) is always a POST.
const GH_API_GRAPHQL_PATH = /^\/?(?:api\/)?graphql\/?$/u;

// RPL-310: a `createPullRequest` mutation creates a PR, but its head branch cannot be read safely: the head may come from
// the query literal, a variable, a nested `-F i[headRefName]=` input, and raw-text extraction is bypassable (decoy
// comments, strings, second mutations). So any GraphQL PR create is an unverifiable PR create (fail closed) and the
// caller is pointed at `gh pr create` / REST pulls. A readable query without the literal name is not a PR create;
// an unreadable query (@file, stdin, --input, shell expansion) or fields without any query could carry one.
function ghApiGraphqlPrCreate(fields, hasInput) {
  const unverified = reason => ({ head: null, headOwner: null, repo: null, unverified: true, reason });
  const query = fields.get("query");
  if (hasInput) return unverified("gh api graphql 본문이 --input(파일·stdin)이라 PR 생성 여부를 확인할 수 없음");
  if (!query) return fields.size ? unverified("gh api graphql에 query 필드가 없고 다른 필드만 있어 PR 생성 여부를 확인할 수 없음") : null;
  if (query.typed && query.value.startsWith("@")) return unverified("gh api graphql query가 파일·stdin(@)이라 PR 생성 여부를 확인할 수 없음");
  if (query.value.includes("createPullRequest")) {
    return unverified("GraphQL PR 생성은 head 브랜치를 안전하게 확인할 수 없어 막습니다. `gh pr create --head <RPL 키 브랜치>` 또는 REST `gh api repos/<o>/<r>/pulls`를 쓰세요");
  }
  if (query.value.includes(DYN)) return unverified("gh api graphql query가 셸 변수·치환이라 PR 생성 여부를 확인할 수 없음");
  return null;
}

// RPL-303: cloud sessions create PRs with `gh api repos/{o}/{r}/pulls -f title=… -f head=…`. That call is a
// `gh pr create`: same result shape as ghPrCreateHead. gh api defaults to GET but switches to POST when a field or
// --input is given without -X/--method. A shell-expanded path or method that may be a PR create is unverified (fail closed).
function ghApiPrCreate(args) {
  let method = null;
  let hasBody = false;
  let head = null;
  let hasInput = false;
  const fields = new Map(); // RPL-310: field name -> { value, typed }; the last duplicate wins, as in gh
  const positional = [];
  for (let k = 0; k < args.length; k += 1) {
    const token = args[k];
    let opt = token;
    let value;
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    if (eq > 0) { opt = token.slice(0, eq); value = token.slice(eq + 1); }
    else if (/^-[XfFHqtp]./u.test(token)) { opt = token.slice(0, 2); value = token.slice(2); }
    if (GH_API_VALUE_OPTS.has(opt)) {
      if (value === undefined) { value = args[k + 1] ?? ""; k += 1; }
      if (opt === "-X" || opt === "--method") method = value;
      if (opt === "--input") { hasBody = true; hasInput = true; }
      if (GH_API_FIELD_OPTS.has(opt)) {
        hasBody = true;
        const sep = value.indexOf("=");
        if (sep > 0) fields.set(value.slice(0, sep), { value: value.slice(sep + 1), typed: opt === "-F" || opt === "--field" });
        if (value.startsWith("head=")) head = value.slice("head=".length);
      }
      continue;
    }
    if (token.startsWith("-")) continue;
    positional.push(token);
  }
  // Review MINOR-1/2: drop a full-URL host (and GHES /api/v3) prefix and any ?query/#fragment before matching the path.
  const endpoint = (positional[1] ?? "").replace(/^https?:\/\/[^/]+(?:\/api\/v3)?(?=\/)/u, "").replace(/[?#].*$/su, "");
  if (GH_API_GRAPHQL_PATH.test(endpoint)) return ghApiGraphqlPrCreate(fields, hasInput);
  const effective = method === null ? (hasBody ? "POST" : "GET") : method.toUpperCase();
  if (endpoint.includes(DYN) || effective.includes(DYN)) {
    const maybeCreate = (endpoint.includes(DYN) || GH_API_PULLS_PATH.test(endpoint)) && (effective.includes(DYN) || effective === "POST");
    if (!maybeCreate) return null;
    return { head: null, headOwner: null, repo: null, unverified: true, reason: "gh api 경로 또는 메서드가 셸 변수·치환이라 PR 생성 여부를 확인할 수 없음" };
  }
  const match = GH_API_PULLS_PATH.exec(endpoint);
  if (!match || effective !== "POST") return null;
  const placeholder = match[1] === "{owner}" || match[2] === "{repo}";
  return {
    head: head ? head.slice(head.lastIndexOf(":") + 1) : null,
    headOwner: head && head.includes(":") ? head.slice(0, head.lastIndexOf(":")) : null,
    repo: placeholder ? null : `${match[1]}/${match[2]}`,
    titleCheck: restTitleCheck(fields, hasInput), // RPL-311
    prText: restText(fields, hasInput), // RPL-371
  };
}

// RPL-371: the title and body fields of a REST pulls call. A `--input` body or a `@file`/`@-` value is not readable here.
function restText(fields, hasInput) {
  if (hasInput) return "";
  return ["title", "body"].map(name => {
    const field = fields.get(name);
    return field && !(field.typed && field.value.startsWith("@")) ? field.value : "";
  }).join("\n");
}

// RPL-311: REST pulls title from `-f/-F title=<v>`. --input bodies, `-F title=@file|@-` and a missing title (`-F issue=<n>`
// converts an issue to a PR and carries none) cannot be read, so they are unverifiable.
function restTitleCheck(fields, hasInput) {
  if (hasInput) return titleVerdict(null, null, "gh api 본문이 --input(파일·stdin)이라 PR 제목을 확인할 수 없음");
  const field = fields.get("title");
  // RPL-329: GitHub converts `issue` into a PR and may ignore `title`, so the title shown here is not trustworthy.
  if (field && fields.has("issue")) return titleVerdict(null, null, "title과 issue 필드가 함께 있어 GitHub가 title을 무시할 수 있으므로 PR 제목을 확인할 수 없음");
  if (field?.typed && field.value.startsWith("@")) return titleVerdict(null, null, "title 필드가 파일·stdin(@)이라 PR 제목을 확인할 수 없음");
  return titleVerdict(field ? field.value : null, null);
}

// One event per git/gh invocation the command line runs (including nested shells and substitutions).
// `action` is set only for guarded calls; `program` lets callers count every gh call.
// `env -S "<command line>"` / `--split-string=<command line>`: the string runs as a command line, so it is analysed as one.
function envSplitString(args) {
  for (let k = 0; k < args.length; k += 1) {
    const token = args[k];
    if (token === "-S" || token === "--split-string") return args[k + 1] ?? null;
    if (token.startsWith("--split-string=")) return token.slice("--split-string=".length);
    if (/^-S./u.test(token)) return token.slice(2);
    if (token.startsWith("-") || isAssignment(token)) continue;
    return null;
  }
  return null;
}

// A statement that changes the shell environment every later command in the same line inherits: export/declare of a
// target variable, a bare `GIT_DIR=...`, or `source`/`.` (the file's contents are unknown here). `eval` is looked into.
function changesTargetEnv(words, depth = 0) {
  if (depth > MAX_ENV_TAINT_DEPTH) return true;
  let i = 0;
  while (i < words.length && (isAssignment(words[i]) || RESERVED.has(words[i]))) i += 1;
  if (i >= words.length) return words.some(token => isAssignment(token) && isLineEnvName(nameOf(token)));
  const program = baseName(words[i]);
  if (program === "." || program === "source") return true;
  if (program === "eval") {
    return parseShellCommands(words.slice(i + 1).join(" "), { dropRedirects: true }).commands.some(inner => changesTargetEnv(inner, depth + 1));
  }
  if (ENV_BUILTINS.has(program)) {
    return words.slice(i + 1).some(token => {
      const name = nameOf(token);
      return name.includes(DYN) || isLineEnvName(name);
    });
  }
  return false;
}

// A directory change (cd, pushd, popd, chdir) or a dynamic program name in the line makes later guarded calls in the same
// line unverifiable: the hook cwd is no longer the target, and an unknown program might be git.
const CWD_BUILTINS = new Set(["cd", "pushd", "popd", "chdir"]);
const PASS_BUILTINS = new Set(["builtin", "command", "exec"]);
function changesCwd(words) {
  let i = 0;
  while (i < words.length && (isAssignment(words[i]) || RESERVED.has(words[i]) || PASS_BUILTINS.has(words[i]))) i += 1;
  if (i >= words.length) return false;
  return CWD_BUILTINS.has(baseName(words[i])) || words[i].includes(DYN);
}

// RPL-392: the line may change what "git" runs or its environment (see RUNTIME_ENV), or runs a program of unknown name. Any array element
// assignment and any function definition count, whatever the name is. `end` is the operator after the command: words before "(" define a
// function, unless they are only keywords (a subshell) or assignments (an array). A nested shell qualifies only as a plain `<shell> -c`.
function changesRuntime(words, end) {
  if (words.some(token => RUNTIME_ENV.test(nameOf(token)) || /^[A-Za-z_]\w*\[/u.test(token))) return true;
  if (end === "(" && !words.every(token => RESERVED.has(token) || isAssignment(token))) return true;
  const at = words.findIndex(token => !isAssignment(token) && !RESERVED.has(token) && !PASS_BUILTINS.has(token) && token !== "time" && !token.startsWith("-"));
  if (at === -1) return false;
  if (words.some((token, k) => SHELLS.has(baseName(token)) && words[k + 1]?.startsWith("-") && (k !== at || !/^-[eux]*c$/u.test(words[k + 1])))) return true;
  return words[at].includes(DYN) || SHELL_CHANGERS.has(words[at]);
}

// RPL-392: `git [-C <dir>]... <query>` that stays a query in any directory. git runs its own command before an alias of the same name,
// so an unknown directory does not change what runs. A wrapper, another global option or a changed environment does not qualify.
function isSettledQuery(words, at, line) {
  if (line.runtimeChanged || words.openExpansion || words.hereText || words[at] !== "git" || !words.slice(0, at).every(token => RESERVED.has(token))) return false;
  let k = at + 1;
  for (; words[k] === "-C"; k += 2) if (!QUERY_DIRECTORY.test(words[k + 1] ?? "")) return false;
  const args = words.slice(k + 1);
  return !args.some(token => /\s/u.test(token)) && Boolean(GIT_QUERIES.get(words[k])?.test(args.map(token => `${token} `).join("")));
}

// Display form of a command the hook cannot fully resolve (expansions shown as `$…`).
const showWords = words => words.join(" ").replaceAll(DYN, "$…").slice(0, 80);
const GIT_ALIAS_MAX_DEPTH = 2;

// Unverified event: the call may be a guarded push or PR, but its target or program is unknown. Always blocks (fail closed).
function unknownEvent(words, cwd, cause) {
  return [{ program: "?", action: `미확인 실행(${showWords(words)})`, cwd, gitDir: null, workTree: null, unverified: true, reason: cause, branches: [] }];
}
// RPL-392 (R10): the execution context cannot be fixed (an alias, a changed environment or a nested shell). A cloud session refuses
// it whatever the hook directory is. A repository the hook is not enforced in keeps the RPL-166 scope (see evaluatePreToolUse).
function cloudUnknownEvent(words, cwd, cause) {
  return unknownEvent(words, cwd, cause).map(event => ({ ...event, cloudDeny: true, cloudDenyReason: cause }));
}

// RPL-520: the value of an alias, null when it is not set, undefined when git did not say. `config --get` exits 0 (value) or 1 (not
// set). When git can use no repository there (both queries exit 128: a missing directory, a broken .git or config), the user's own
// config still applies, so it is asked from a neutral directory. Every other status can hide an alias, and ends a judgement. Only exit
// statuses count: git's messages differ between versions.
function aliasValue(base, name) {
  const ask = args => judgeSpawn([...args, "config", "--get", `alias.${name}`], { cwd: "/" });
  let result = ask(base);
  if (base.length && result.status === 128 && judgeSpawn([...base, "rev-parse", "--git-dir"], { cwd: "/" }).status === 128) result = ask([]);
  if (result.status === 0) return result.stdout.trim();
  if (result.status === 1) return null;
  if (judgeDeadline !== null) endJudging(`exit ${result.status}`);
  return undefined;
}

// `git <alias>`: what it runs, from the command line (`-c alias.x=...`) or the target repository's and global config. Returns null when
// the name is no alias or its alias is not a push. Otherwise { rest } holds the push words of a plain alias. { unverified, body, after }
// is an alias this guard cannot settle: `body` is the shell line it runs (a `!...` alias, or one that starts with a git global
// option), null when unknown, and `after` the words that outer aliases add at its end. { move } holds the words of a plain alias of
// `switch` or `checkout`: it is no push, but it changes the branch a later push of the line uses.
function gitAliasPush(target, subcommand, depth = 0) {
  if (BUILTIN_GIT.has(subcommand)) return null;
  if (depth > GIT_ALIAS_MAX_DEPTH) return { unverified: true, body: null, after: [] };
  // A repository path with an expansion is unknown (and git cannot be asked for it): only the user's own config is read then.
  const known = ![target.cwd, target.gitDir, target.workTree].some(value => value?.includes(DYN));
  const base = known ? ["-C", path.resolve(target.cwd)] : [];
  if (known && target.gitDir) base.push(`--git-dir=${target.gitDir}`);
  if (known && target.workTree) base.push(`--work-tree=${target.workTree}`);
  const value = target.aliases?.[subcommand.toLowerCase()] ?? aliasValue(base, subcommand);
  if (value === null) return null;
  if (value === undefined) return { unverified: true, body: null, after: [] };
  if (value.includes(DYN)) return { unverified: true, body: null, after: [] };
  if (value.startsWith("!")) return { unverified: true, body: value.slice(1), after: [] };
  if (value.startsWith("-")) return { unverified: true, body: `git ${value}`, after: [] };
  const words = value.split(/\s+/u).map(word => word.replace(/["'\\]/gu, "")).filter(Boolean);
  if (!words.length) return null;
  const extra = words.slice(1);
  if (words[0] === "push") return { rest: extra };
  if (words[0] === "switch" || words[0] === "checkout") return { move: words };
  const inner = gitAliasPush(target, words[0], depth + 1);
  if (inner === null) return null;
  if (inner.move) return { move: [...inner.move, ...extra] };
  return inner.rest ? { rest: [...inner.rest, ...extra] } : { ...inner, after: [...inner.after, ...extra] };
}

// RPL-392: the pushes an alias makes when it runs in an unsettled context. They are reported as unknown events that carry `pushArgs`
// for push-guard. `cwd` is the directory they run in. `unverified` stays set for the Jira rules; `settledRepo` tells push-guard that
// the repository itself is known. `pushUnknown` marks an alias that may push, but whose words cannot be read.
function aliasPushEvents(alias, rest, target, depth, settledRepo, xargsInput, report) {
  if (alias === null || alias.move) return [];
  const carry = extra => report().map(event => ({ ...event, cwd: target.cwd, gitDir: target.gitDir, workTree: target.workTree, settledRepo, xargsInput, ...extra,
    pushConfig: [...target.pushConfig, ...(extra.pushConfig ?? [])] }));
  if (alias.rest) return carry({ pushArgs: [...alias.rest, ...rest] });
  if (alias.body === null) return carry({ pushUnknown: true });
  let inner;
  try { inner = commandEvents(alias.body, target.cwd, depth + 1); } catch (error) {
    if (error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error; // no time left is not "no push"
    return /\bpush\b/u.test(alias.body) ? carry({ pushUnknown: true }) : [];
  }
  return inner.flatMap(event => {
    if (event.pushArgs) return carry({ pushArgs: [...event.pushArgs, ...alias.after, ...rest], pushConfig: event.pushConfig });
    return event.pushUnknown || event.xargsInput ? carry({ pushUnknown: true }) : [];
  });
}

// `inheritedCwd`: an earlier statement in the line changed the directory (see changesCwd).
// RPL-166 9차: gh takes its target repository from -R/--repo, else from GH_REPO. The inline assignment (`GH_REPO=… gh`)
// and the hook process environment both count. An empty or shell-expanded value, a value that names no repository, or
// a disagreement between the two is unverified (fail closed) rather than guessed.
function ghTargetRepo(flagValue, env) {
  const envValue = Object.prototype.hasOwnProperty.call(env, "GH_REPO") ? env.GH_REPO : (process.env.GH_REPO ?? null);
  if (envValue === null) return { value: flagValue, unverified: false, reason: null };
  if (envValue === "" || envValue.includes(DYN)) {
    return { value: flagValue, unverified: true, reason: "GH_REPO 값이 비어 있거나 셸 치환이라 대상 저장소를 확정할 수 없음" };
  }
  const envSlug = slugFromGhRepoFlag(envValue);
  if (envSlug === null) return { value: flagValue, unverified: true, reason: "GH_REPO 값이 owner/repo 형식이 아님" };
  if (flagValue !== null && slugFromGhRepoFlag(flagValue) !== envSlug) {
    return { value: flagValue, unverified: true, reason: "GH_REPO와 -R이 서로 다른 저장소를 가리킴" };
  }
  return { value: flagValue ?? envValue, unverified: false, reason: null };
}

// RPL-392: every event of a push this analyser has found carries `pushArgs` (the words after `push`), also when the event is reported
// as unknown. push-guard judges those words, so a wrapper option neither guard knows cannot hide them. `xargsInput` marks a call
// whose arguments also come from the input. `from` skips words already reported as unknown. `line`: see commandEvents.
function analyzeWords(words, depth, cwd, inheritedUnverified, inheritedCwd, from, line) {
  const env = {};
  const collect = token => {
    env[nameOf(token)] = token.slice(token.indexOf("=") + 1);
  };
  let i = from;
  while (i < words.length && (isAssignment(words[i]) || RESERVED.has(words[i]))) {
    if (isAssignment(words[i])) collect(words[i]);
    i += 1;
  }
  if (i >= words.length) return [];
  let program = baseName(words[i]);
  let localCwd = false;
  const wrapped = WRAPPERS.has(program);
  if (program === "env") {
    const split = envSplitString(words.slice(i + 1));
    if (split !== null) return commandEvents(split, cwd, depth + 1, inheritedUnverified, inheritedCwd, line);
  }
  if (wrapped) {
    const next = words.findIndex((token, index) => index > i && (GUARD_PROGRAMS.has(baseName(token)) || token.includes(DYN)));
    if (next === -1) return carriedPushEvents(words, i + 1, true, depth, cwd, inheritedUnverified, inheritedCwd, line);
    // `env GIT_DIR=... git push`: assignments between the wrapper and the guarded program feed the same target resolution.
    for (let k = i + 1; k < next; k += 1) {
      if (isAssignment(words[k])) collect(words[k]);
      if (words[k] === "-C" || words[k].startsWith("--chdir")) localCwd = true; // `env -C <dir> git push` changes the directory
    }
    i = next;
    program = baseName(words[i]);
  }
  const cwdChanged = inheritedCwd || localCwd;
  const args = words.slice(i + 1);
  const xargsInput = words.xargsInput === true && words.slice(0, i).some(isXargs);
  // A program name produced by expansion (`$CMD push`, `$GIT`) could be git: unknown unless it names no push or PR.
  if (words[i].includes(DYN)) {
    const risky = words.dynamicRedirect === true || args.some(token => token.includes(DYN) || token === "push" || token === "pr" || token === "api");
    const unknown = depth > 0 || risky ? unknownEvent(words.slice(i), cwd, "실행할 명령 이름이 셸 변수·치환이라 git push·gh pr create 여부를 확인할 수 없음") : [];
    // Behind a wrapper the expansion may be an option value, so a guarded program after it is still judged.
    const after = wrapped ? words.findIndex((token, index) => index > i && GUARD_PROGRAMS.has(baseName(token))) : -1;
    return after === -1 ? unknown : [...unknown, ...analyzeWords(words, depth, cwd, inheritedUnverified, cwdChanged, after, line)];
  }
  if (program === "git") {
    const { subcommand, target, rest } = parseGitGlobals(args, cwd, env, cwdChanged);
    if (xargsInput && (subcommand === null || subcommand.includes("<"))) return [{ program, action: null, xargsInput }]; // the subcommand itself is input
    if (subcommand === null) return [];
    if (subcommand.includes(DYN)) {
      const events = unknownEvent(words.slice(i), cwd, "git 서브커맨드가 셸 변수·치환이라 push 여부를 확인할 수 없음");
      return rest[0] === "push" ? events.map(event => ({ ...event, pushArgs: rest.slice(1) })) : events; // `git $OPTION push`
    }
    // Without a refspec here, xargs is there to supply the destination.
    if (subcommand === "push" && (xargsInput || (words.slice(0, i).some(isXargs) && pushTarget(rest).implicit))) {
      return cloudUnknownEvent(words.slice(i), cwd, "xargs가 입력에서 받는 push 인자를 확인할 수 없음").map(event => ({ ...event, xargsInput: true, pushArgs: rest }));
    }
    const subtree = subcommand === "subtree" ? subtreePushArgs(rest) : null;
    if (subtree !== null) {
      return [{ program, action: "git push", ...target, unverified: inheritedUnverified || target.unverified, xargsInput, pushArgs: subtree, ...pushTarget(subtree) }];
    }
    const noteMove = (name, moveArgs) => {
      const branch = words.slice(0, i).some(isXargs) ? DYN : switchedBranch(name, moveArgs); // xargs adds words of its own
      if (branch !== null) line.moves.push({ cwd: target.cwd, unverified: target.unverified || inheritedUnverified, branch });
    };
    if (subcommand === "switch" || subcommand === "checkout") noteMove(subcommand, rest);
    if (subcommand !== "push") {
      // RPL-392 (review R7-01, round 8): an alias defined on the command line (`-c alias.x=...`) is not in the repository config
      // that gitAliasPush reads, so its content is unknown and refused (fail closed).
      const settledRepo = !(cwdChanged || target.unverified || inheritedUnverified);
      const reportAlias = cause => {
        const report = () => cloudUnknownEvent(words.slice(i), cwd, cause);
        return [...report(), ...aliasPushEvents(gitAliasPush(target, subcommand), rest, target, depth, settledRepo, xargsInput, report)];
      };
      if (target.aliasOverride) return reportAlias("git -c alias 설정으로 정의된 별칭의 실행 내용을 확인할 수 없음");
      // RPL-392 (R9, R10): a changed directory, a changed environment or an unverified line hides which alias runs. Only fixed
      // read-only subcommands pass. The rest is unknown, and a cloud session refuses it (R10: the context is not fixed).
      if (cwdChanged || target.unverified || inheritedUnverified || target.envOverride) {
        if (READ_ONLY_GIT.has(subcommand)) return [];
        if (!inheritedUnverified && !target.envOverride && isSettledQuery(words, i, line)) return [];
        return reportAlias("cd·환경 변수 변경 등으로 실행 문맥이 확정되지 않아 git 별칭 여부를 확인할 수 없음");
      }
      const alias = gitAliasPush(target, subcommand);
      if (alias === null) return [];
      if (alias.move) {
        noteMove(alias.move[0], [...alias.move.slice(1), ...rest]);
        return [];
      }
      if (alias.unverified) {
        const report = () => cloudUnknownEvent(words.slice(i), cwd, "git alias가 셸 명령(`!`)이라 실행 내용을 확인할 수 없음");
        return [...report(), ...aliasPushEvents(alias, rest, target, depth, settledRepo, xargsInput, report)];
      }
      const pushArgs = [...alias.rest, ...rest];
      return [{ program, action: "git push", ...target, unverified: inheritedUnverified, xargsInput, pushArgs, ...pushTarget(pushArgs), via: subcommand }];
    }
    // RPL-392 (R10): a push under a changed line environment (export, source, HOME) has no fixed context: a cloud session refuses it.
    return [{ program, action: "git push", ...target, unverified: inheritedUnverified || target.unverified, cloudDeny: inheritedUnverified,
      cloudDenyReason: "export·source·HOME 등으로 환경이 바뀐 줄의 push라 실행 문맥을 확정할 수 없음", pushArgs: rest, ...pushTarget(rest) }];
  }
  if (program === "gh") {
    const create = ghPrCreateHead(args);
    if (!create) return [{ program, action: null }];
    const { target } = parseGitGlobals([], cwd, env, cwdChanged);
    const repo = ghTargetRepo(create.repo, env);
    return [{ program, action: "gh pr create", ...target, unverified: inheritedUnverified || target.unverified || repo.unverified || Boolean(create.unverified), reason: create.reason ?? repo.reason ?? target.reason, branches: [create.head || HEAD_REF], headOwner: create.headOwner, repo: repo.value, createUnverified: Boolean(create.unverified), createReason: create.reason ?? null, titleCheck: create.titleCheck ?? null, prText: create.prText ?? "" }];
  }
  // RPL-392 (R9): the command-line environment of a shell or eval is not passed into the nested script. A git or gh call inside
  // such a script under a changed environment has an unknown configuration, so it is unknown rather than judged in the hook's.
  // The calls inside are still reported after it, so what they push is not lost.
  const outer = (SHELLS.has(program) || program === "eval") && Object.keys(env).some(isChangingEnv) && /\b(?:git|gh)\b/u.test(args.join(" "))
    ? cloudUnknownEvent(words.slice(i), cwd, "환경 변수를 바꾼 셸·eval 안의 git 호출은 설정을 확인할 수 없음") : [];
  if (program === "trap") {
    const body = args.find(token => token !== "--");
    return body === undefined || body.startsWith("-") ? [] : commandEvents(body, cwd, depth + 1, inheritedUnverified, cwdChanged, line);
  }
  if (!GUARD_PROGRAMS.has(program)) return TEXT_PROGRAMS.has(program) ? [] : carriedPushEvents(words, i + 1, false, depth, cwd, inheritedUnverified, cwdChanged, line);
  const script = SHELLS.has(program) ? shellScript(args) : (program === "eval" ? args.join(" ") : null);
  return script === null ? outer : [...outer, ...commandEvents(script, cwd, depth + 1, inheritedUnverified, cwdChanged, line)];
}

// RPL-392: a program this guard does not know may run its arguments: the words of a push, or one argument holding a whole command.
// A push found there is judged like any other. `carried` tells push-guard that the program may run it elsewhere, so the current
// branch here says nothing about it. An argument with spaces is a command only when it reads as one from its first word; after `-c`
// it is a script. Other events of such an argument are dropped: text that merely names git is not a guarded call.
const PROSE_OPTION = /^--(?:title|body|message|subject|description|comment|summary|notes?|text)(?:=|$)/u; // its value is a sentence
// The same for a test name, only when the command itself is the test runner. The same letters mean "run this" to other programs.
function isTestName(words, k, start) {
  const [program, second, third] = [baseName(words[start]), words[start + 1], words[start + 2]];
  const option = words[k - 1];
  if (option === "-k") return program === "pytest" || program === "py.test" || (/^python3?$/u.test(program) && second === "-m" && third === "pytest");
  if (option === "-t") return program === "jest" || program === "vitest" || (program === "npm" && (second === "test" || (second === "run" && third === "test")));
  return program === "node" && (option === "--test-name-pattern" || words[k].startsWith("--test-name-pattern="));
}
// A word that is no git global option between `git` and `push` means the two are separate values, not one git call.
function hasGitOptionsOnly(words) {
  for (let k = 0; k < words.length && words[k].startsWith("-"); k += 1) {
    if (GIT_OPTS_WITH_VALUE.has(words[k])) k += 1;
    else if (!/^(?:--|-[cC]|-[pP]$)/u.test(words[k])) return false;
  }
  return true;
}
function carriedPushEvents(words, from, wrapped, depth, cwd, inheritedUnverified, cwdChanged, line) {
  if (line.plainText || words.hereText) return [];
  const pushes = events => events.filter(event => event.pushArgs || event.pushUnknown).map(event => ({ ...event, carried: true }));
  const found = [];
  for (let k = from; k < words.length; k += 1) {
    const name = baseName(words[k]);
    if (wrapped && TEXT_PROGRAMS.has(name)) break;
    if (/^-(?:exec|ok)(?:dir)?$/u.test(words[k - 1]) && TEXT_PROGRAMS.has(name)) { // `find -exec grep ... ;`: skip to the end of that command
      while (k < words.length && words[k] !== ";" && words[k] !== "+") k += 1;
      continue;
    }
    if (name === "git" && hasGitOptionsOnly(words.slice(k + 1))) {
      const { subcommand, rest } = parseGitGlobals(words.slice(k + 1), cwd);
      if (subcommand === "push" || (subcommand === "subtree" && subtreePushArgs(rest)) || (subcommand?.includes(DYN) && rest[0] === "push")) {
        return [...found, ...pushes(analyzeWords(words, depth, cwd, inheritedUnverified, cwdChanged, k, line))];
      }
    }
    const script = SHELLS.has(name) ? shellScript(words.slice(k + 1)) : null;
    if (script !== null) return [...found, ...pushes(commandEvents(script, cwd, depth + 1, inheritedUnverified, cwdChanged, line))];
    if (PROSE_OPTION.test(words[k]) || PROSE_OPTION.test(words[k - 1]) || isTestName(words, k, from - 1)) continue;
    if (/\s/u.test(words[k]) && /\bgit\b/u.test(words[k]) && /\bpush\b/u.test(words[k])) {
      const isScript = /^(?:-[A-Za-z]*c|--command)$/u.test(words[k - 1]) || words[k].startsWith("--command=");
      found.push(...pushes(commandEvents(words[k].replace(/^--[\w-]+=/u, ""), cwd, depth + 1, inheritedUnverified, cwdChanged, { ...line, plainText: !isScript })));
    }
  }
  return found;
}

// `xargs` options that read the arguments from a file, or put the input in place of a word.
const XARGS_INPUT_OPTION = /^(?:-[aIi]|--arg-file|--replace)/u;
function xargsReadsInput(words, at) {
  for (let k = at + 1; k < words.length && !GUARD_PROGRAMS.has(baseName(words[k])); k += 1) if (XARGS_INPUT_OPTION.test(words[k])) return true;
  return false;
}

// `inheritedUnverified`: the caller's command line already changed its environment (export/source) or is unverified.
// `line` is what a nested script shares with the line around it: the branch moves so far, and whether a pipe feeds it.
export function commandEvents(command, cwd, depth = 0, inheritedUnverified = false, inheritedCwd = false, outerLine = null) {
  if (depth > MAX_NESTING) throw new Error(`command nesting deeper than ${MAX_NESTING}`);
  const { commands, bodies, terminators } = parseShellCommands(command, { dropRedirects: true });
  const line = { moves: [], piped: false, plainText: false, ...outerLine };
  line.runtimeChanged = Boolean(line.runtimeChanged) || commands.some((words, k) => changesRuntime(words, terminators[k]));
  // Line-level flags: an export/source anywhere in the line makes every guarded call in it unverified; so does a cd/pushd.
  const unverified = inheritedUnverified || commands.some(words => changesTargetEnv(words));
  const cwdChanged = inheritedCwd || commands.some(words => changesCwd(words));
  const events = [];
  const judgeBody = body => commandEvents(body, cwd, depth + 1, unverified, cwdChanged, { ...line, plainText: false });
  // A substitution runs before the command that holds it, so a branch it moves to is known before the commands are read.
  for (const body of bodies) if (/\b(?:switch|checkout)\b/u.test(body)) judgeBody(body);
  commands.forEach((words, k) => {
    if (k > 0 && terminators[k - 1] === "|") line.piped = true;
    const xargsAt = words.findIndex(isXargs);
    if (xargsAt !== -1 && (line.piped || xargsReadsInput(words, xargsAt))) words.xargsInput = true;
    for (const event of analyzeWords(words, depth, cwd, unverified, cwdChanged, 0, line)) {
      events.push(event.pushArgs && !event.heads ? { ...event, heads: possibleHeads(line.moves, event) } : event);
    }
  });
  for (const body of bodies) events.push(...judgeBody(body));
  return events;
}

// Guarded calls with the repository they target. Each target: { action, cwd, gitDir, workTree, branches }.
export function guardedTargets(command, cwd = process.cwd()) {
  return commandEvents(command, cwd).filter(event => event.action);
}

// Guarded actions ("git push", "gh pr create") that this command line would run, including nested shells.
export function guardedActions(command, depth = 0) {
  return commandEvents(command, process.cwd(), depth).filter(event => event.action).map(event => event.action);
}

// ---------------------------------------------------------------------------

function isFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

// Opt-in check without spawning git on the hot path. The marker counts in cwd itself, or in the repository
// root (the nearest ancestor holding ".git"). Only a GIT_DIR-style setup asks git, since it can name a root
// without a ".git" entry above cwd.
export function isJiraTrackingOptedIn(cwd) {
  const start = path.resolve(cwd || process.cwd());
  if (isFile(path.join(start, OPT_IN_MARKER))) return true;
  let dir = start;
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return isFile(path.join(dir, OPT_IN_MARKER));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!process.env.GIT_DIR) return false;
  const top = judgeSpawn(["-C", start, "rev-parse", "--show-toplevel"]);
  if (lookupFault(top) !== null) return true; // RPL-520: no answer is not "not opted in"
  return top.status === 0 && isFile(path.join(top.stdout.trim(), OPT_IN_MARKER));
}

function gitQuery(argv, cwd) {
  const result = judgeSpawn(argv, { cwd });
  return result.status === 0 ? result.stdout.trim() : null;
}
// `git config --get` / `--get-all`: the value, null when it is not set (exit 1), undefined when git could not read the config.
function gitConfigValue(argv, cwd) {
  const { status, stdout } = judgeSpawn(["config", ...argv], { cwd });
  return status === 0 ? stdout.trim() : status === 1 ? null : undefined;
}

// owner/repo in lower case from a GitHub remote URL (https or ssh). Null when it names no GitHub repository.
export function slugFromRemoteUrl(url) {
  // RPL-392: the host is pinned. Only `github.com` after an optional scheme and userinfo counts (https://, ssh://, git@host:).
  // The default ports 443 and 22 are accepted (https://github.com:443/o/r, ssh://git@github.com:22/o/r). A path that merely
  // contains `github.com` (https://evil.com/github.com/o/r) or a longer host (evilgithub.com) names no repository.
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?github\.com(?::(?:443|22))?[:/]([^\s/]+)\/([^\s/]+?)(?:\.git)?\/?$/iu.exec(String(url ?? "").trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

// RPL-166 review MAJOR (context mixing): one context per guarded call. The marker, HEAD, origin and the key checked
// against them all come from this object, so no value mixes two repositories.
//   git: the repository git itself targets. Every query reuses the same -C / --git-dir / --work-tree argv, and the
//        git directory it reports decides the repository root (marker) and the HEAD (branch) and origin (slug).
//   gh: the cwd repository. It is consulted for HEAD and origin only when `-R` names that repository.
export function resolveGuardContext(target, options = {}) {
  const base = ["-C", target.cwd];
  if (target.gitDir) base.push(`--git-dir=${target.gitDir}`);
  if (target.workTree) base.push(`--work-tree=${target.workTree}`);
  const found = judgeSpawn([...base, "rev-parse", "--absolute-git-dir"], { cwd: target.cwd });
  const gitDir = found.status === 0 ? found.stdout.trim() : null;
  // RPL-520: no answer is not "no repository". Exit 128 means "not a repository" only for a plain directory: a call that names its git
  // directory points at one, so there any failure counts.
  const unanswered = lookupFault(found, target.cwd) !== null
    || (found.status !== 0 && (Boolean(target.gitDir) || (found.status !== null && found.status !== 128)));
  let root = null;
  if (gitDir) {
    root = path.basename(gitDir) === ".git"
      ? path.dirname(gitDir)
      : gitQuery([...base, "rev-parse", "--show-toplevel"], target.cwd);
  }
  // A git dir with no work tree (bare repository) has no root to hold a marker. Falling back to the caller's cwd would
  // borrow that checkout's marker (RPL-166 bypass). Such a target is unverified, so it is guarded, never silently skipped.
  const bare = gitDir !== null && root === null;
  const where = root ?? target.cwd;
  const gitDirArg = gitDir ? [`--git-dir=${gitDir}`] : [];
  const headBranch = typeof options.branch === "string"
    ? options.branch
    : (gitDir ? gitQuery([...gitDirArg, "rev-parse", "--abbrev-ref", "HEAD"], where) ?? "" : "");
  const originUrl = gitDir ? gitQuery([...gitDirArg, "remote", "get-url", "origin"], where) : null;
  const originSlug = slugFromRemoteUrl(originUrl);
  const optedIn = typeof options.optedIn === "boolean"
    ? options.optedIn
    : (bare || unanswered ? true : isJiraTrackingOptedIn(where));
  const wantsAll = Array.isArray(target.branches) && target.branches.includes(ALL_BRANCHES);
  const listed = wantsAll && gitDir ? gitQuery([...gitDirArg, "for-each-ref", "--format=%(refname:short)", "refs/heads"], where) : null;
  const localBranches = listed === null ? null : listed.split(/\r?\n/u).map(name => name.trim()).filter(Boolean);
  // RPL-392: ownerSlug is the repository whose owner decides enforcement. By default it is this context's origin; a gh call
  // that names another repository overrides it (resolveCallContext). The branch fields above always stay this context's.
  return { where, optedIn, headBranch, originSlug, ownerSlug: remoteOwnerOf(originUrl), localBranches };
}

// RPL-392 (review MAJOR-01): the owner used for enforcement, read from a remote URL.
//   null      : no URL at all (unknown). Cloud enforcement treats unknown as possibly Ranikun and applies the check.
//   "owner/repo": a GitHub repository on the github.com host (the pinned host, see slugFromRemoteUrl).
//   EXTERNAL_OWNER: any other host (for example evil.com or a non-GitHub alias). Not Ranikun, so cloud enforcement skips it.
//   An unparseable github.com form stays unknown (null), so it is still enforced.
//   An address whose host cannot be read for certain and may be github.com stays unknown too (hasUnclearOwner).
export const EXTERNAL_OWNER = "(external)";
export const UNCLEAR_OWNER_HINT = "원격 주소에서 저장소 소유자를 확정할 수 없어 검사 대상으로 봅니다. 외부 저장소라면 주소에서 인증 정보를 빼거나 URL 인코딩한 뒤 다시 실행하세요.";
export function hasUnclearOwner(url) {
  return isAmbiguousRemote(url) && /@github\.com(?::\d+)?[:/]/iu.test(url);
}
export function remoteOwnerOf(url) {
  if (typeof url !== "string" || url.trim() === "") return null;
  const slug = slugFromRemoteUrl(url);
  if (slug !== null) return slug;
  if (hasUnclearOwner(url)) return null;
  const host = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([^:/\s]+)/iu.exec(url.trim());
  return host && host[1].toLowerCase() === "github.com" ? null : EXTERNAL_OWNER;
}

// RPL-166 8차 (Codex review): `gh -R <owner/repo>` naming another repository is judged by that repository's own marker when its
// local checkout sits beside the cwd repository. The branch context stays the cwd's (the branch gh pushes).
// RPL-392: one git call per sibling is slow beside hundreds of repositories, so a sibling whose own config cannot name the slug is
// skipped without it. The skip needs a plain config: no include, per-worktree config or URL rewrite (see plainUrls for shared rules).
function cannotNameSlug(dir, slug) {
  try {
    const gitDir = path.join(dir, ".git");
    if (statSync(gitDir).isDirectory() && !existsSync(path.join(gitDir, "HEAD"))) return true; // not a repository
    const text = readFileSync(path.join(dir, ".git", "config"), "utf8").toLowerCase();
    return !/include|worktreeconfig|insteadof|\\/u.test(text) && !text.includes(slug.split("/")[1]);
  } catch { return false; } // a worktree's .git file, or unreadable: ask git
}
// RPL-520: an opted-in checkout whose own config names the slug, for when git cannot read its origin. In a worktree .git is a file that
// points to its git directory, and the config is in the common one.
function namesOptedInSlug(dir, slug) {
  if (!isFile(path.join(dir, OPT_IN_MARKER))) return false;
  try {
    let gitDir = path.join(dir, ".git");
    if (isFile(gitDir)) gitDir = path.resolve(dir, readFileSync(gitDir, "utf8").replace(/^gitdir:/u, "").trim());
    const common = path.join(gitDir, "commondir");
    if (isFile(common)) gitDir = path.resolve(gitDir, readFileSync(common, "utf8").trim());
    const words = readFileSync(path.join(gitDir, "config"), "utf8").toLowerCase().split(/[\s"'=;#]+/u);
    return words.map(word => word.replace(/\/+$/u, "").replace(/\.git$/u, "")).some(word => word === slug || word.endsWith(`/${slug}`) || word.endsWith(`:${slug}`));
  } catch { return false; }
}
function findCheckoutBySlug(slug, repoRoot) {
  const parent = path.dirname(repoRoot);
  let siblings = [];
  try { siblings = readdirSync(parent).map(name => path.join(parent, name)); } catch { siblings = []; }
  const rules = judgeSpawn(["config", "--name-only", "--get-regexp", "^url\\..*insteadof$"], { cwd: repoRoot });
  // A rewrite rule that names only a host (`url.https://github.com/.insteadOf`) cannot add a repository name.
  const plainUrls = rules.status === 1
    || (rules.status === 0 && rules.stdout.trim().split(/\r?\n/u).every(name => /^url\.[a-z+]+:\/\/[^/]+\/?\.(?:push)?insteadof$/iu.test(name)));
  let unread = null;
  for (const dir of [repoRoot, ...siblings]) {
    if (!existsSync(path.join(dir, ".git"))) continue;
    if (plainUrls && cannotNameSlug(dir, slug)) continue;
    const origin = judgeSpawn(["-C", dir, "remote", "get-url", "origin"], { cwd: dir });
    if (origin.status === 0 && slugFromRemoteUrl(origin.stdout) === slug) return dir;
    if (origin.status !== 0 && unread === null && namesOptedInSlug(dir, slug)) unread = dir;
  }
  return unread;
}

// RPL-392 (round 4): the push destination is fixed once per call and never re-read later. Git's own answer for the current branch
// is `<branch>@{push}`, a full remote-tracking ref refs/remotes/<remote>/<dst>. It gives both the remote and the destination branch
// (a push.default=upstream destination is not the local branch name). We do not rebuild Git's whole configuration order: when the
// answer is missing, an implicit push is refused (fail closed) and the caller is asked for an explicit remote and refspec.
function parsePushDestination(where, branch) {
  if (!branch) return null;
  const full = gitQuery(["rev-parse", "--symbolic-full-name", `${branch}@{push}`], where);
  if (!full) return null;
  const prefix = "refs/remotes/";
  if (!full.startsWith(prefix)) return null;
  const names = (gitQuery(["remote"], where) ?? "").split(/\r?\n/u).filter(Boolean);
  let remote = null;
  for (const name of names) {
    if (full.startsWith(`${prefix}${name}/`) && (remote === null || name.length > remote.length)) remote = name;
  }
  if (remote === null) return null;
  return { remote, dst: full.slice(`${prefix}${remote}/`.length) };
}
// Explicit remote and refspec win. An implicit push (no refspec) takes its destination from @{push}. Without a remote on the
// command line, the remote comes from @{push} too. Anything still unknown makes the target unresolved.
// RPL-392 (review MAJOR-01, round 6): @{push} names one branch, so it answers an implicit push only when Git sends exactly that
// branch. push.default must be simple, current or upstream (unset = simple). push.default=matching sends every matching branch.
// A remote.<r>.push refspec rewrites the destination. The @{push} remote must be the remote the push goes to (an explicit
// `git push other` never takes the destination of origin). Any mismatch fails closed.
const IMPLICIT_PUSH_DEFAULTS = new Set(["simple", "current", "upstream"]);
function implicitPushSettled(where, remote, atPush) {
  if (!atPush || remote === null || atPush.remote !== remote) return false;
  const mode = gitConfigValue(["--get", "push.default"], where);
  if (mode === undefined || !IMPLICIT_PUSH_DEFAULTS.has(mode ?? "simple")) return false;
  return gitConfigValue(["--get-all", `remote.${remote}.push`], where) === null;
}
function resolvePushTarget(where, target, headBranch) {
  const branch = headBranch && headBranch !== HEAD_REF ? headBranch : null;
  const atPush = target.implicit || target.remote === null ? parsePushDestination(where, branch) : null;
  const remote = target.remote ?? atPush?.remote ?? null;
  if (target.implicit) {
    const settled = implicitPushSettled(where, remote, atPush);
    const dst = settled ? atPush.dst : null;
    return { pushRemote: remote, pushDst: dst, implicitUnresolved: !settled || dst === null };
  }
  return { pushRemote: remote, pushDst: null, implicitUnresolved: remote === null };
}

// RPL-392: the owner of a push remote, read from the URL git would push to (the pushurl when one is set, as the pre-push hook
// receives it). A name that does not resolve and is not a URL stays unknown (null), which cloud enforcement applies to.
function pushOwnerOf(where, remote) {
  if (remote.includes(DYN)) return null; // RPL-392: an expanded remote is unknown, and git cannot be asked for it (NUL argument)
  if (/^[0-9]*(?:[<>]|&>)/u.test(remote)) return null; // RPL-392: a kept redirection (see parseShellCommands) names no repository
  const { status, stdout } = judgeSpawn(["remote", "get-url", "--push", remote], { cwd: where });
  if (status === 0) return remoteOwnerOf(stdout.trim());
  // RPL-520: a name with only "@" is an address when git says there is no such remote (exit 2). With ":" or "/" a config that cannot be
  // read is already unknown (insteadOfValues).
  return /[:/]/u.test(remote) || (status === 2 && remote.includes("@")) ? remoteOwnerOf(remote) : null;
}

// RPL-392 (R10): the values of every url.<base>.insteadOf and url.<base>.pushInsteadOf rule. `git config --get-regexp` exits 1 when
// nothing matches (no rule: []); any other failure returns null, which the caller treats as unknown.
function insteadOfValues(where) {
  const result = judgeSpawn(["config", "--get-regexp", "^url\\..*\\.(push)?insteadof$"], { cwd: where });
  if (result.status === 1) return [];
  if (result.status !== 0) return null;
  return result.stdout.split(/\r?\n/u).filter(Boolean).map(line => line.split(/\s+/u).slice(1).join(" ")).filter(Boolean);
}

function resolveCallContext(target, options = {}) {
  const ctx = resolveGuardContext(target, options);
  // RPL-392 (round 3): a push is judged in its target context (remote, owner) only. The branch names come from the refspec.
  if (target.action === "git push") {
    const resolved = resolvePushTarget(ctx.where, target, ctx.headBranch);
    const ownerSlug = resolved.pushRemote === null ? null : pushOwnerOf(ctx.where, resolved.pushRemote);
    // RPL-392 (R9): a URL given as the remote is judged by its own owner, unless some insteadOf/pushInsteadOf rule rewrites URLs.
    const isUrlRemote = resolved.pushRemote !== null && /[:/]/u.test(resolved.pushRemote);
    // Git rewrites a URL only when it starts with a rule's value, so a rule for another host does not count. A failed lookup
    // (not "no rule", which is exit 1) is unknown and counts as a rewrite (R10, fail closed).
    const rewriteValues = isUrlRemote ? insteadOfValues(ctx.where) : [];
    const urlRewritten = rewriteValues === null || (rewriteValues.length > 0 && rewriteValues.some(value => resolved.pushRemote.startsWith(value)));
    return { ...ctx, pushRemote: resolved.pushRemote, pushDst: resolved.pushDst, implicitUnresolved: resolved.implicitUnresolved, ownerSlug, urlRewritten };
  }
  if (target.action !== "gh pr create" || target.repo === null) return ctx;
  const slug = slugFromGhRepoFlag(target.repo);
  if (!slug || sameRepo(slug, ctx.originSlug)) return ctx;
  // RPL-392: an explicit marker override (tests and callers) fixes the opt-in, but the owner still comes from the named repository.
  if (typeof options.optedIn === "boolean") return { ...ctx, ownerSlug: slug };
  // RPL-392 (review MAJOR-01): the named repository owns the enforcement decision, even without a local checkout. The branch
  // context stays the cwd's (the branch gh pushes).
  // No checkout beside the cwd: the cwd's marker still decides the opt-in (the RPL-166 M3 contract, fail-closed for an opted-in
  // cwd). Owner is never the cwd's: it is the named repository. Known residual: the cwd marker can apply to another repository.
  const checkout = findCheckoutBySlug(slug, ctx.where);
  const markerOpted = checkout === null ? ctx.optedIn : resolveGuardContext({ cwd: checkout, gitDir: null, workTree: null }, {}).optedIn;
  return { ...ctx, optedIn: markerOpted, ownerSlug: slug };
}

// Two repository identities are the same only when both are known and equal. An unresolved side never matches anything,
// including another unresolved side (RPL-166 bypass: null === null borrowed the cwd checkout's branch).
function sameRepo(a, b) {
  return a !== null && b !== null && a === b;
}

// Branches this guarded call writes, resolved in the same context. For a gh `-R` naming another repository, the cwd
// checkout's branch belongs to a different repository, so no branch is borrowed from it (empty = unknown).
function contextBranches(ctx, target) {
  if (target.action === "gh pr create") {
    const head = target.branches[0];
    if (head !== HEAD_REF) return [head];
    const foreign = target.repo !== null && !sameRepo(slugFromGhRepoFlag(target.repo), ctx.originSlug);
    return [foreign ? "" : ctx.headBranch];
  }
  return target.branches.flatMap(branch => {
    // Unknown branch list (no local refs readable) is "" so the call is blocked rather than passed.
    if (branch === ALL_BRANCHES) return ctx.localBranches?.length ? ctx.localBranches : [""];
    // RPL-392 (round 4): an implicit push names the destination from @{push} (pushDst), not the local branch name.
    return [branch === HEAD_REF ? (ctx.pushDst ?? ctx.headBranch) : branch];
  });
}

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function isFilled(value) {
  // RPL-166 9차: every element must be filled; `[{}]`, `[{"id":""}]` and `[""]` are empty.
  if (Array.isArray(value)) return value.length > 0 && value.every(isFilled);
  if (typeof value === "number") return Number.isFinite(value);
  // RPL-166 8차: a select field is satisfied by its option id only; a label alone (value) is not a filled field.
  if (value && typeof value === "object") return isFilled(value.id);
  return typeof value === "string" && value.trim().length > 0;
}

// Only the exact field ID counts. Other fields such as "Component Area" or a label-only key never satisfy it.
export function evaluateJiraCreateArgs(args) {
  const missing = [];
  const fields = args?.additional_fields && typeof args.additional_fields === "object" ? args.additional_fields : {};
  const hasField = fieldId => isFilled(fields[fieldId]);
  if (!hasField(PRODUCT_FIELD_ID)) missing.push(`Product(Target) 필드(${PRODUCT_FIELD_ID})`);
  if (!hasField(COMPONENT_FIELD_ID)) missing.push(`Component(Target) 필드(${COMPONENT_FIELD_ID})`);
  for (const [name, value] of [["summary", args?.summary], ["projectKey", args?.projectKey], ["issueType", args?.issueType]]) {
    if (!isFilled(value)) missing.push(`${name} 값`);
  }
  const description = String(args?.description ?? "");
  for (const [label, pattern] of DESCRIPTION_FACTS) {
    if (!pattern.test(description)) missing.push(`Description의 "${label}"`);
  }
  if (!missing.length) return null;
  return deny(
    `Jira 생성 차단 (RPL-166): 필수 사실이 빠졌습니다 — ${missing.join(", ")}. `
    + "Product(Target)·Component(Target)을 채우고 Description에 Product, Primary Repository, Area, AC를 `라벨: 값` 형식으로 넣은 뒤 다시 만드세요.",
  );
}

function optedIn(event, options) {
  return typeof options.optedIn === "boolean" ? options.optedIn : isJiraTrackingOptedIn(event?.cwd);
}

// RPL-311 (Owner decision 2026-12-07): Claude Code cloud sessions force branch names like `claude/<name>` and have no opt-in
// marker, so there the PR *title* carries the Jira key. Cloud mode is `CLAUDE_CODE_REMOTE=true`, injectable as options.cloud.
// Scope choice: cloud mode changes only PR-create events (gh pr create, REST pulls, GraphQL createPullRequest): each needs an
// RPL key in the title, whether or not the marker exists, and ignores the branch name. Every other action (git push,
// create_session, Jira create, dynamic `$CMD` events) keeps its marker-gated behavior, so a cloud checkout without the
// marker never blocks `git push` of a forced `claude/*` branch.
// RPL-392 fact (2026-12-08): a cloud session also pushed and opened a PR for a non-`claude/` branch (`RPL-387-migration-pr-checks`),
// so the branch-name rule below reads the branch in cloud sessions too.
export function isCloudSession(options = {}) {
  return typeof options.cloud === "boolean" ? options.cloud : process.env.CLAUDE_CODE_REMOTE === "true";
}

// RPL-392: repositories this harness governs by owner. Other owners are external and outside cloud enforcement.
const RANIKUN_OWNERS = new Set(["ranikun-labs", "aixion1506"]);
export function isRanikunRepoSlug(slug) {
  if (typeof slug !== "string") return false;
  const parts = slug.toLowerCase().split("/");
  return parts.length === 2 && parts[1] !== "" && RANIKUN_OWNERS.has(parts[0]);
}

// RPL-392: where the Jira key and branch-name rules are enforced. An opted-in repository always is. A cloud session has no
// marker, so it is enforced only in a Ranikun repository (external repositories are excluded). `ctx` is a guard context.
// RPL-392 (review MAJOR-01): an owner that cannot be determined (null) is enforced in cloud mode, since it may be a Ranikun
// repository. Only a determined non-Ranikun owner is excluded.
export function isEnforcedContext(ctx, cloud) {
  if (ctx?.optedIn) return true;
  if (cloud !== true) return false;
  const owner = ctx?.ownerSlug !== undefined ? ctx.ownerSlug : (ctx?.originSlug ?? null);
  return owner === null || isRanikunRepoSlug(owner);
}

// RPL-392 (review MINOR-01): the commits a push would send, judged by Jira key like the pre-push hook. Used only for an
// existing claude/* branch, whose name rule is relaxed. Fails closed: no commits, unreadable history or too many commits = no.
const KEY_FALLBACK_MAX_COMMITS = 200;
// RPL-392 (round 3): (dst, src) pairs of a push. `--all` and a target without the refspec sources have none, so they never take
// the commit-key fallback.
function pushPairs(ctx, target) {
  if (!Array.isArray(target.srcs) || target.srcs.length !== target.branches.length) return null;
  if (target.branches.includes(ALL_BRANCHES)) return null;
  return target.branches.map((branch, i) => ({ dst: branch === HEAD_REF ? (ctx.pushDst ?? ctx.headBranch) : branch, src: target.srcs[i] }));
}

// RPL-392 (round 4): the source of a push as a commit SHA, fixed before any history walk. The source keeps its full ref when one
// is written. A short name must name exactly one local branch or one tag: when both exist it is ambiguous and refused (null),
// instead of letting one of them win silently. HEAD and a full ref resolve directly.
function resolveSrcSha(where, src) {
  if (!src) return null;
  if (src === HEAD_REF) return gitQuery(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], where);
  // RPL-392 (review D-m02, round 6): a full object name (SHA-1 or SHA-256) is the commit itself. A short name is not resolved here
  // (it falls through to the branch/tag lookup and is refused unless one of them names it).
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(src)) return gitQuery(["rev-parse", "--verify", "--quiet", `${src}^{commit}`], where);
  if (src.startsWith("refs/")) return gitQuery(["rev-parse", "--verify", "--quiet", `${src}^{commit}`], where);
  const heads = gitQuery(["show-ref", "--verify", "--hash", `refs/heads/${src}`], where);
  const tags = gitQuery(["show-ref", "--verify", "--hash", `refs/tags/${src}`], where);
  if (heads !== null && tags !== null) return null; // ambiguous short name
  if (heads !== null) return heads;
  if (tags !== null) return gitQuery(["rev-parse", "--verify", "--quiet", `refs/tags/${src}^{commit}`], where);
  return null;
}
// RPL-392 (review MINOR-01, round 2): the base is the target remote's own tracking ref for this branch, not every remote-tracking
// ref. A commit that exists only on another remote's ref is still new for this push, so it is checked. No tracking ref = no base
// = fail closed.
// RPL-392 (round 3): `src` is the local source of the refspec and `dst` the remote branch it writes. The base is checked with
// show-ref on the full remote-tracking name, so a tag with the same name cannot stand in for it.
// RPL-392 (round 4): both ends are fixed to SHAs first (src via resolveSrcSha, dst via show-ref), then rev-list runs on the SHAs.
function newCommitsCarryKeys(where, src, dst, remote) {
  if (!src || !dst || !remote || `${src}${dst}${remote}`.includes(DYN)) return false;
  const srcSha = resolveSrcSha(where, src);
  if (srcSha === null) return false;
  const dstSha = gitQuery(["show-ref", "--verify", "--hash", `refs/remotes/${remote}/${dst}`], where);
  if (dstSha === null) return false;
  const listed = gitQuery(["rev-list", srcSha, "--not", dstSha], where);
  if (listed === null) return false;
  const shas = listed.split(/\r?\n/u).filter(Boolean);
  if (shas.length === 0 || shas.length > KEY_FALLBACK_MAX_COMMITS) return false;
  return shas.every(sha => {
    const message = gitQuery(["log", "-1", "--format=%B", sha], where);
    return message !== null && findRplKeys(message).size > 0;
  });
}

// RPL-392 (Owner 2026-12-08: "feat/fix 프리픽스 제대로 표시해야 한다. 무조건."): a work branch name states its type and Jira key,
// `<type>/RPL-<번호>-<설명>`, so the name alone shows the purpose and ticket. Integration branches are excluded. `claude/*` is
// the cloud session's forced name: allowed with a warning only. The rule is a naming check, not a key check: a key elsewhere
// (title, body, commit) does not clear a non-matching name.
const BRANCH_NAME_RE = /^(feat|fix|refactor|docs|test|ci|chore|ops|perf|build|revert|style)\/RPL-[0-9]+-[a-z0-9]+(-[a-z0-9]+)*$/u;
const BRANCH_NAME_EXCLUDED = new Set(["dev", "main", "master", "develop"]);
const BRANCH_NAME_EXAMPLE = "예: `feat/RPL-387-migration-pr-checks`, `fix/RPL-381-server-copy`";
const BRANCH_RULE_ACTIONS = new Set(["git push", "gh pr create"]);

// Returns { deny } for a non-matching name, { warn } for a `claude/*` name, or null when the name passes or is excluded.
// RPL-392: options.strictClaude (Ranikun repository) denies a `claude/*` name too. The caller decides whether a name already on
// the remote is only warned (the push path does that).
export function branchNameVerdict(branch, options = {}) {
  if (typeof branch !== "string" || !branch || BRANCH_NAME_EXCLUDED.has(branch) || BRANCH_NAME_RE.test(branch)) return null;
  if (branch.startsWith("claude/") && options.strictClaude === true) {
    return { deny: `Ranikun 저장소의 새 \`claude/*\` 브랜치는 허용하지 않습니다 (RPL-392): \`${branch}\`. \`<type>/RPL-<번호>-<설명>\` 형식으로 다시 만드세요 (${BRANCH_NAME_EXAMPLE}).` };
  }
  if (branch.startsWith("claude/")) {
    return { warn: `클라우드 세션 브랜치 경고 (RPL-392): \`${branch}\`. 작업용으로는 \`<type>/RPL-<번호>-<설명>\`을 쓰세요.` };
  }
  return { deny: `브랜치 이름 규칙 위반 (RPL-392): \`${branch}\`. \`<type>/RPL-<번호>-<설명>\` 형식으로 다시 만드세요 (${BRANCH_NAME_EXAMPLE}).` };
}

// Whether the remote already has the branch, judged from local remote-tracking refs (no network call). Approximation: a
// branch never fetched here reads as new. The pre-push hook, which sees the remote sha, decides exactly.
function remoteHasBranch(branch, remote, where) {
  // RPL-392 review: exact match on refs/remotes/<remote>/<branch>. A suffix match let `release/hotfix` stand in for `hotfix`.
  const pushDefault = remote ?? gitConfigValue(["--get", "remote.pushDefault"], where);
  if (pushDefault === undefined) return false;
  const effective = pushDefault ?? "origin";
  const refs = gitQuery(["for-each-ref", "--format=%(refname)", "refs/remotes"], where) ?? "";
  const prefix = "refs/remotes/";
  return refs.split(/\r?\n/u).some(ref => {
    if (!ref.startsWith(prefix)) return false;
    const rest = ref.slice(prefix.length);
    const slash = rest.indexOf("/");
    return slash !== -1 && rest.slice(0, slash) === effective && rest.slice(slash + 1) === branch;
  });
}

// RPL-392 review: a tag target (refs/tags/... or a local tag name) is not a branch and is outside the naming rule.
function isTagTarget(name, where) {
  if (name.startsWith("refs/tags/")) return true;
  return gitQuery(["show-ref", "--verify", "--quiet", `refs/tags/${name}`], where) !== null;
}

// Name verdicts for one guarded call. A push to a branch the remote already has is only warned: an open PR's branch cannot be
// renamed, so the rule applies to new branches and new PRs.
function branchNameVerdicts(target, ctx) {
  const out = [];
  // RPL-392: strict claude/* applies to a push of a new branch only. A PR from an already-pushed claude/* branch keeps the warning,
  // so cloud PR creation (which forces claude/* heads) still reaches the title check.
  // RPL-392 (round 3): the owner is the push target's (ctx.ownerSlug from resolveCallContext), the same context as the remote check.
  const strictClaude = target.action === "git push" && isRanikunRepoSlug(ctx.ownerSlug);
  for (const name of contextBranches(ctx, target)) {
    // RPL-392 review (fail closed): a name the guard cannot read is blocked, never passed.
    if (!name) {
      out.push({ deny: `${target.action} 대상 브랜치 이름을 알 수 없어 차단합니다 (RPL-392). 리터럴 브랜치 이름으로 다시 실행하세요 (예: \`git push -u origin <type>/RPL-<번호>-<설명>\`).` });
      continue;
    }
    // RPL-392: a name with a shell expansion is unknown. It is refused before any git lookup: the lookup throws on the expansion
    // mark (NUL), and a guard fault allows the call.
    if (name.includes(DYN)) {
      out.push({ deny: `${target.action} 대상 브랜치 이름에 셸 변수·치환이 있어 확정할 수 없으므로 차단합니다 (RPL-392): \`${name.replaceAll(DYN, "$…")}\`. 변수 없이 리터럴 브랜치 이름으로 다시 실행하세요 (${BRANCH_NAME_EXAMPLE}).` });
      continue;
    }
    if (target.deleted?.includes(name) || isTagTarget(name, ctx.where)) continue;
    const verdict = branchNameVerdict(name, { strictClaude });
    if (!verdict) continue;
    if (verdict.deny && target.action === "git push" && remoteHasBranch(name, ctx.pushRemote ?? null, ctx.where)) {
      out.push({ warn: `기존 원격 브랜치 갱신 경고 (RPL-392): \`${name}\`은 이름 규칙에 맞지 않지만 이미 원격에 있어 이번 push는 허용합니다. 새 작업은 \`<type>/RPL-<번호>-<설명>\`으로 만드세요.` });
    } else {
      out.push(verdict);
    }
  }
  return out;
}

// RPL-392: how to fix the address, added to a denial that applies only because the owner is unclear. The address is never shown.
function unclearOwnerNote(ctx) {
  if (!ctx || ctx.optedIn || ctx.ownerSlug !== null || ctx.pushRemote?.includes(DYN)) return "";
  const remote = ctx.pushRemote ?? "origin";
  return hasUnclearOwner(gitQuery(["remote", "get-url", "--push", remote], ctx.where) ?? remote) ? ` ${UNCLEAR_OWNER_HINT}` : "";
}

function cloudPrCreateDenial(target, ownerNote = "") {
  const how = "`gh pr create --title \"... (RPL-123)\"` 처럼 제목에 RPL 키를 리터럴로 넣으세요 (REST는 `-f title=\"... (RPL-123)\"`)";
  const problem = target.createUnverified ? target.createReason : (target.titleCheck?.problem ?? null);
  if (problem) return deny(`클라우드 세션 PR 생성 차단 (RPL-311): ${problem}. ${how}. ${TICKET_CHOICE_HINT}${ownerNote}`);
  if (!findRplKeys(target.titleCheck?.title).size) {
    return deny(`클라우드 세션에서는 PR 제목에 RPL 키가 있어야 PR 생성을 허용합니다 (RPL-311, 브랜치명은 검사하지 않음). ${how}. ${TICKET_CHOICE_HINT}${ownerNote}`);
  }
  return null;
}

// RPL-483 (Owner rule 2026-12-10): new scope, a new feature or a follow-up is a new ticket. An existing ticket's comment is for
// progress and decision records. So a comment that states scope (범위 / 완료 조건 / 구현 계획 as a label line) gets one advisory
// line. Advisory only: it never denies, and it cannot tell a real new scope from a progress note that repeats the label.
const NEW_SCOPE_LABEL = /^\s*(?:#{1,6}\s*|[-*]\s*|\*\*)?\s*(?:새\s*|신규\s*)?(?:범위|완료 조건|구현 계획|scope|acceptance criteria|implementation plan)\s*(?:\*\*)?\s*(?:[:：]|$)/imu;
function commentTexts(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach(item => commentTexts(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach(item => commentTexts(item, out));
  return out;
}
function jiraCommentAdvisory(input) {
  // Every string leaf is read (body field names differ by connector version). Leaves are matched one by one, so `^` is a line start.
  if (!commentTexts(input).some(text => NEW_SCOPE_LABEL.test(text))) return null;
  return {
    systemMessage: "[HARNESS:jira-comment] 새 범위·완료 조건·구현 계획이 보입니다 (RPL-483). 새 티켓이 필요한지 확인하세요. 기존 티켓 코멘트는 경과·결정 기록용이며, 이 안내는 차단이 아닙니다.",
  };
}

export function evaluatePreToolUse(event, options = {}) {
  const toolName = event?.tool_name;
  const input = event?.tool_input && typeof event.tool_input === "object" ? event.tool_input : {};

  if (toolName === "Bash") return denyEitherReading(String(input.command ?? ""), command => evaluateBashCommand(event, command, options));
  if (!optedIn(event, options)) return null;

  if (isJiraCreateTool(toolName)) return evaluateJiraCreateArgs(input);
  if (isAtlassianExecuteWriteTool(toolName) && input.name === "createJiraIssue") {
    return evaluateJiraCreateArgs(input.inputs);
  }
  if (isJiraCommentTool(toolName)) return jiraCommentAdvisory(input);
  if (isAtlassianExecuteWriteTool(toolName) && input.name === COMMENT_OP) return jiraCommentAdvisory(input.inputs);

  if (toolName === CREATE_SESSION_TOOL) {
    const keys = findRplKeys(JSON.stringify(input));
    if (keys.size) return null;
    return deny(`연결된 RPL 키가 없어 하위 세션 생성을 차단합니다 (RPL-166). ${TICKET_CHOICE_HINT} 선택한 키를 하위 세션 prompt/title에 넣으세요.`);
  }

  return null;
}

// RPL-166 review: each guarded call is judged in the repository it targets (its marker, its branch and its key), not the hook cwd.
// RPL-371: a key clears a call only from its branch or from its own PR title/body (target.prText). Command text outside
// those positions (commit messages, `# comments`, `echo RPL-1;`, another call's arguments) never clears anything.
function evaluateBashCommand(event, command, options) {
  const targets = guardedTargets(command, event?.cwd || process.cwd());
  const cloud = isCloudSession(options);
  const warnings = [];
  // RPL-392: an unverified target has no repository to judge. Its enforcement comes from the hook cwd repository
  // (opted in, or a cloud session in a Ranikun repository). Cloud PR-title checks stay fail-closed for it.
  const hookEnforced = () => optedIn(event, options)
    || isEnforcedContext(resolveGuardContext({ cwd: event?.cwd || process.cwd(), gitDir: null, workTree: null }, {}), cloud);
  for (const target of targets) {
    // RPL-392: an expansion in the remote or option place shifts the words, so the reason below may name the wrong word. Say why.
    const expansionNote = target.action === "git push" && target.remote?.includes(DYN)
      ? " 원격·옵션 자리에 셸 변수·치환이 있어 대상을 확정할 수 없습니다. 변수 대신 값을 직접 적으세요(--repo와 원격 이름을 함께 썼으면 하나만 쓰세요)." : "";
    // RPL-392: the branch-name rule runs first, in enforced repositories (opted in, or cloud in a Ranikun repository), before the key checks.
    let nameCtx = target.unverified ? null : resolveCallContext(target, options);
    // RPL-392: a repository given as a variable can be a managed one, whatever the target directory is. Like an unverified target,
    // it is enforced when the hook cwd is (cloud already treats its unknown owner as managed).
    if (nameCtx && target.action === "git push" && target.remote?.includes(DYN) && hookEnforced()) nameCtx = { ...nameCtx, optedIn: true };
    // RPL-392 (R10): a context that cannot be fixed is refused in a cloud session, and in an enforced target. The hook's directory
    // (outside a managed repository) gives no exemption for it. Unknown targets have no target context, so cloud decides.
    if (target.cloudDeny && (cloud || (nameCtx && isEnforcedContext(nameCtx, cloud)))) {
      return deny(`${target.cloudDenyReason} (RPL-392). 대상(remote·refspec)을 리터럴로 명시해 다시 실행하세요.`);
    }
    // RPL-392 (round 4, fail closed): an implicit push whose destination Git does not report is refused, not guessed.
    // RPL-392 (review N-01, round 7, fail closed): a command-line config override can change the push destination, so an enforced push
    // with -c or --config-env is refused whatever the key is.
    // RPL-392 (R10): the command-line -c is refused in a cloud session whatever the target owner is (the context is not fixed by the hook).
    if (target.action === "git push" && target.configOverride && (cloud || (nameCtx && isEnforcedContext(nameCtx, cloud)))) {
      return deny("git -c/--config-env push는 대상을 확인할 수 없어 거부합니다 (RPL-392).");
    }
    // RPL-392 (review R7-02, round 8): HOME, XDG_CONFIG_HOME and the destination-changing GIT_* names change which config applies.
    // RPL-392 (R9): no external exemption while the environment changes the config. Every owner is covered in cloud sessions and
    // in enforced repositories. An unverified target outside them keeps the RPL-166 7차 scope (judged by the hook cwd only).
    if (target.action === "git push" && target.envOverride && (cloud || (nameCtx && isEnforcedContext(nameCtx, cloud)))) {
      return deny("HOME·XDG_CONFIG_HOME·GIT_* 환경 변수로 git 설정이 바뀌는 push는 대상을 확인할 수 없어 거부합니다 (RPL-392).");
    }
    // RPL-392 (R9, D-m01): --all, --branches, --mirror and wildcard refspecs write several branches. A managed repository takes one
    // named branch per refspec.
    if (nameCtx && target.action === "git push" && target.multi && isEnforcedContext(nameCtx, cloud)) {
      return deny("관리 대상 저장소에서는 --all·--branches·--mirror 또는 와일드카드 refspec을 허용하지 않습니다 (RPL-392). 브랜치를 하나씩 명시하세요.");
    }
    // RPL-392 (R9): an explicit URL remote may be rewritten by insteadOf or pushInsteadOf. The real destination is then unknown, so the
    // URL's owner gives no exemption (fail closed in cloud sessions and in enforced repositories).
    if (nameCtx && target.action === "git push" && nameCtx.urlRewritten && (cloud || isEnforcedContext(nameCtx, cloud))) {
      return deny("insteadOf·pushInsteadOf로 주소가 바뀔 수 있는 URL push라 실제 목적지를 확인할 수 없어 거부합니다 (RPL-392). remote 이름을 명시하세요.");
    }
    // RPL-392 (round 8, Owner-approved direction "대상을 명시한 push만 허용"): a push into a managed repository names its remote and
    // branch refspec. An implicit push (no refspec) is refused; the destination is never inferred for a managed repository.
    if (nameCtx && target.action === "git push" && target.implicit && isEnforcedContext(nameCtx, cloud)) {
      return deny(`관리 대상 저장소로 가는 push는 remote와 브랜치 refspec을 명시해야 합니다 (RPL-392). 예: git push -u origin feat/RPL-1-x:feat/RPL-1-x${expansionNote}${unclearOwnerNote(nameCtx)}`);
    }
    if (nameCtx && target.action === "git push" && nameCtx.implicitUnresolved && isEnforcedContext(nameCtx, cloud)) {
      return deny("push 대상(remote·브랜치)을 확정할 수 없어 차단합니다 (RPL-392). 추적 대상이 없는 암묵적 push입니다. 명시적 remote와 refspec으로 다시 실행하세요. 예: git push -u origin feat/RPL-1-x:feat/RPL-1-x");
    }
    if (nameCtx && BRANCH_RULE_ACTIONS.has(target.action) && isEnforcedContext(nameCtx, cloud)) {
      for (const verdict of branchNameVerdicts(target, nameCtx)) {
        if (verdict.deny) return deny(verdict.deny + expansionNote + unclearOwnerNote(nameCtx));
        warnings.push(verdict.warn);
      }
    }
    // RPL-311 PR-title rule: a cloud session checks PR creation only in an enforced repository (external repositories are excluded).
    if (target.action === "gh pr create" && cloud && (target.unverified || isEnforcedContext(nameCtx, cloud))) {
      const denial = cloudPrCreateDenial(target, unclearOwnerNote(nameCtx));
      if (denial) return denial;
      continue;
    }
    // RPL-166 5차: a target the hook cannot resolve (shell-expanded or tilde values, GIT_* redirects, export/source of
    // GIT_DIR in the same line) is not verified, so the call is blocked rather than judged in a guessed repository.
    if (target.unverified) {
      // RPL-166 7차 (Owner decision): the block applies only when the repository the command runs in (hook cwd) is opted in.
      // Outside opted-in repositories the guard stays silent, so an unresolved target is not blocked there.
      // RPL-392 (R10 review, R7-02): in a cloud session an unresolved push target is refused whatever the hook directory is.
      // The cwd's opt-in scope does not exempt it, since the real destination is unknown.
      if (!hookEnforced() && !(cloud && target.action === "git push")) continue;
      // Fail closed: an unknown target is never judged in the hook's cwd or a guessed repository (RPL-166 policy).
      const cause = target.reason ?? "GIT_DIR·GIT_WORK_TREE·-C·--git-dir 값이 셸 확장(`$`, `~`)이거나, export·source로 같은 명령 줄에서 환경이 바뀌었거나, 추적 대상이 아닌 GIT_* 변수가 지정됨";
      return deny(`대상 저장소를 확인할 수 없어 차단합니다 (RPL-166): ${target.action}. 원인: ${cause}. 대상을 확정할 수 있게 리터럴 경로로 다시 실행하세요. 예) \`git -C <절대경로> push origin <브랜치>\` 또는 \`gh -R <owner/repo> pr create ...\` (cd·pushd·subshell 대신 -C, 명령 이름과 서브커맨드는 리터럴로).`);
    }
    const ctx = nameCtx ?? resolveCallContext(target, options);
    if (!isEnforcedContext(ctx, cloud)) continue;
    if (findRplKeys(target.prText).size) continue; // RPL-371: the call's own title/body names the ticket
    const missing = contextBranches(ctx, target).filter(branch => !findRplKeys(branch).size);
    // RPL-392 (review MINOR-01, round 3): an existing claude/* destination has a relaxed name rule. Its new commits (src..dst on the
    // push remote) carry the key check instead. Every destination must pass: keyed ones directly, keyless ones through their commits.
    const pairs = target.action === "git push" ? pushPairs(ctx, target) : null;
    if (missing.length && pairs && missing.every(branch => branch?.startsWith("claude/"))
      && pairs.every(p => findRplKeys(p.dst).size > 0 || newCommitsCarryKeys(ctx.where, p.src, p.dst, ctx.pushRemote))) {
      continue;
    }
    if (missing.length) {
      const shown = missing.map(branch => branch || "(확인 불가)").join(", ");
      return deny(`연결된 RPL 키가 없어 ${target.action}(대상 브랜치: ${shown})를 차단합니다 (RPL-166). 브랜치명 또는 명령(PR 제목·본문)에 RPL 키가 있어야 합니다. ${TICKET_CHOICE_HINT}${expansionNote}${unclearOwnerNote(ctx)}`);
    }
  }
  return warnings.length ? { systemMessage: warnings.join("\n") } : null;
}

// RPL-166 fail-open: an internal guard fault never blocks the tool call, but the user is told the check was skipped.
export const JIRA_GUARD_FAILURE_ERROR_CODE = "hook_jira_tracking_failed";

export function jiraGuardFailureWarning(error) {
  const name = String(error?.name ?? "Error");
  const message = String(error?.message ?? error).replace(/\s+/gu, " ").slice(0, 160);
  return `Jira 가드 오류로 검사 생략됨 (RPL-166, fail-open): ${name}: ${message}. 이번 호출은 허용됐습니다. Jira 추적 여부를 직접 확인하세요.`;
}

// Hook payload for PreToolUse: a deny decision and/or a visible warning on internal failure. null = silent allow.
export function jiraPreToolUsePayload(event, { evaluate = evaluatePreToolUse, options = {}, onFailure } = {}) {
  let decision = null;
  try {
    decision = evaluate(event, options);
  } catch (error) {
    onFailure?.(error);
    return { systemMessage: jiraGuardFailureWarning(error) };
  }
  return decision ? { ...decision } : null;
}

// Fields for PostToolUse: tracking context and/or a visible warning on internal failure. Never blocks.
export function jiraPostToolUseFields(event, { evaluate = evaluatePostToolUse, options = {}, onFailure } = {}) {
  try {
    const result = evaluate(event, options);
    return result?.additionalContext ? { additionalContext: result.additionalContext } : {};
  } catch (error) {
    onFailure?.(error);
    return { systemMessage: jiraGuardFailureWarning(error) };
  }
}

// The PR created by this call is the last full output line that is a PR URL. URLs inside prose are not it.
function createdPrUrl(stdout) {
  const lines = String(stdout).split(/\r?\n/u).map(line => line.trim()).filter(line => PR_LINE.test(line));
  return lines[lines.length - 1] ?? null;
}

// RPL-166 11차: owner/repo helpers. A PR URL names the repository it belongs to; the check is about the URL, not the create.
// owner/repo in lower case (GitHub names are case-insensitive). Null when the value does not name a GitHub repository.
function slugFromPrUrl(url) {
  const m = /^https:\/\/github\.com\/([^\s/]+)\/([^\s/]+)\/pull\/\d+$/u.exec(url);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

// `gh -R` / `--repo` value: "owner/repo" or "github.com/owner/repo".
function slugFromGhRepoFlag(value) {
  const parts = String(value ?? "").replace(/\/+$/u, "").split("/").filter(Boolean);
  const slug = parts.length === 3 && parts[0].toLowerCase() === "github.com" ? parts.slice(1) : parts;
  return slug.length === 2 ? `${slug[0]}/${slug[1]}`.toLowerCase() : null;
}

// RPL-166 11차: PostToolUse reports only the facts it can see: the PR link printed in the output. It never says that this
// call created the PR, never judges success from the shape of the shell line, and never asks GitHub. Returns extra context
// only; never blocks.
export function evaluatePostToolUse(event, options = {}) {
  if (event?.tool_name !== "Bash") return null;
  const command = String(event.tool_input?.command ?? "");
  const events = commandEvents(command, event.cwd || process.cwd());
  const creates = events.filter(item => item.action === "gh pr create");
  if (!creates.length) return null;
  const target = creates[0];
  if (target.unverified) {
    // RPL-166 7차: same opt-in scope as PreToolUse. Outside opted-in repositories this advisory stays silent.
    if (!optedIn(event, options)) return null;
    return {
      additionalContext: "[HARNESS:jira-tracking] PR 생성 대상 저장소를 확정할 수 없어(셸 확장·환경변수 변경) PR 링크를 안내하지 않았습니다. 추측하지 말고 gh pr view로 대상 저장소를 확인한 뒤 Jira에 기록하세요.",
    };
  }
  const ctx = resolveCallContext(target, options);
  if (!ctx.optedIn) return null;
  const response = event.tool_response && typeof event.tool_response === "object" ? event.tool_response : {};
  if (response.is_error === true || response.interrupted === true) return null;
  const stdout = typeof event.tool_response === "string" ? event.tool_response : String(response.stdout ?? "");
  const prUrl = createdPrUrl(stdout);
  if (!prUrl) return null;

  // Another gh call in the same command line makes it unclear which PR the printed link belongs to: no link is named.
  const ghCalls = events.filter(item => item.program === "gh").length;
  if (creates.length !== 1 || ghCalls !== 1) {
    return {
      additionalContext: "[HARNESS:jira-tracking] 명령에 gh 호출이 여러 개라 출력된 PR 링크를 이 명령의 PR과 특정하지 못했습니다(추측해 안내하지 않음). gh pr view로 확인한 뒤 Jira에 기록하세요.",
    };
  }

  // The URL must name this call's resolved repository (gh -R, else origin). Otherwise it is not this call's repository's PR.
  const expectedRepo = target.repo === null ? ctx.originSlug : slugFromGhRepoFlag(target.repo);
  if (!expectedRepo || slugFromPrUrl(prUrl) !== expectedRepo) {
    return {
      additionalContext: `[HARNESS:jira-tracking] 출력된 PR 링크(${prUrl})가 이번 gh 호출의 대상 저장소(${expectedRepo ?? "확인 불가"})와 일치하지 않아 안내하지 않았습니다. 추측하지 말고 gh pr view로 확인한 뒤 Jira에 기록하세요.`,
    };
  }

  // The key must come from this call's own title/body or branch, the same positions the PreToolUse check accepts (RPL-371).
  const keys = [...findRplKeys(target.prText), ...contextBranches(ctx, target).flatMap(branch => [...findRplKeys(branch)])];
  if (!keys.length) {
    return {
      additionalContext: `[HARNESS:jira-tracking] PR 링크 확인됨: ${prUrl}. 연결된 RPL 키를 찾지 못했습니다. 추측하지 말고 ${TICKET_CHOICE_HINT} 그 뒤 Jira에 이 PR 링크를 기록하세요.`,
    };
  }
  const key = keys[0];
  return {
    additionalContext: `[HARNESS:jira-tracking] PR 링크 확인됨: ${prUrl} — ${key} Jira 티켓에 이 링크를 남기세요. Hook은 Jira를 직접 쓸 수 없으니 이 세션에서 기록하고, 실패하면 실패만 보고하세요.`,
  };
}
