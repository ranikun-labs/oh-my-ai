// RPL-608 본문 후보: 제목·범위·소제목에는 없고 본문에만 있는 내용을 찾게 돕는 별도 로컬 명령이다.
// 계약: docs/architecture/knowledge-mcp-tools.md §13. 정본 판정은 knowledge resolve 만 한다. 후보는 정본이 아니다.
// 기본 꺼짐이고 이용자에게 제공하기 전이다. 도움말·스킬에 싣거나 설정에서 켜는 일은 별도 Owner 승인을 받는다(§13.1의 9).
// 의존 방향은 이 파일 → knowledge-resolve 다. 반대로 import 하면 서버 배포 묶음이 깨진다.
import path from "node:path";
import { TYPES, isRetiredText, judgeRepo, keywordsOf } from "./knowledge-core.mjs";
import { DEFAULT_ROOT, EXIT_TMP_UNWRITABLE, REPO_CONFIG, TmpDirError, UsageError, loadRepoConfig, missingCloneGuide, parseArgs, processRepo } from "./knowledge-resolve.mjs";

const SWITCH = "OHMYAI_KNOWLEDGE_CANDIDATES";
const LIMIT = 10;
const NOTE = "후보는 정본이 아니다. 상태를 확인하고 본문을 읽기 전에는 근거로 인용하지 않는다. 후보가 있어도 답이 있다는 뜻은 아니다. 후보가 없어도 문서가 없다는 뜻은 아니다.";
const MEANING = {
  effective: "유효(질문과 관련 있다는 뜻은 아님)",
  partial: "부분 유효(남은 범위만)",
  uncertain: "불확실(자동 인용 금지)",
  draft: "초안(확정 결정으로 인용 금지)",
  unregistered: "미등록(현재 유효성 미확인)",
};

// 뜻이 없는 물음말과 조사. 조사는 긴 것부터 떼어야 하므로 순서를 지킨다.
const STOP = new Set((
  "a an and are be by did do does for how in is it of on or our that the this to we what when where which why with "
  + "것 것은 것이 것인가 그리고 누가 누구 되나 되는가 되는지 때 또는 몇 무엇 무엇이 무엇인가 문서 문서가 문서는 문서를 뭐 뭐야 뭔가 수 알려줘 어느 어디 어디서 어디에 "
  + "어떤 어떻게 언제 얼마나 왜 우리 인가 인지 있나 있는가 있는지 있어 지금 찾아줘 하나 하는가 하는지 한 할 현재"
).split(" "));
const JOSA = (
  "에서는 으로는 에서의 에게서 이라는 하는가 하는지 하나요 되는가 인가요 에서 으로 에게 까지 부터 이나 라는 하는 되는 하면 하나 되나 됐나 했나 한다 인가 인지 이란 "
  + "은 는 이 가 을 를 의 에 와 과 도 로 만 란"
).split(" ");

// 검색어에서 본문과 맞춰 볼 단어를 뽑는다. 영숫자와 한글이 붙어 있으면 나누고 한글 끝의 조사를 뗀다.
export function bodyWords(topic) {
  const out = [];
  for (const [raw] of topic.matchAll(/[A-Za-z0-9가-힣][A-Za-z0-9가-힣_\-./]*/g)) {
    const token = raw.replace(/[.\-/_]+$/, "").toLowerCase();
    const mixed = /[가-힣]/.test(token) && /[a-z0-9]/.test(token);
    for (let w of mixed ? token.match(/[a-z0-9_\-./]*[a-z0-9]|[가-힣]+/g) : [token]) {
      if (STOP.has(w)) continue;
      if (/^[가-힣]+$/.test(w)) {
        const josa = JOSA.find(j => w.endsWith(j) && w.length - j.length >= 2);
        if (josa) w = w.slice(0, -josa.length);
      }
      if (w.length >= 2 && !STOP.has(w) && !JOSA.includes(w) && !out.includes(w)) out.push(w);
    }
  }
  return out;
}

// 비공개 표시가 있는지 닫힌 쪽으로 본다: 머리말에 internal 키가 있으면 값이 명확한 거짓(false·no·빈 값)일 때만 공개로 본다.
// 정본 판정의 파서는 주석·BOM·닫히지 않은 머리말을 읽지 못한다. 그 판정은 바꾸지 않고 후보에서만 더 엄격하게 뺀다.
const INTERNAL_KEY = /(?:^[\s\-?{]*|[{,]\s*)["']?internal["']?\s*[:：](.*)$/i;
export function mayBeInternal(text) {
  const lines = text.replace(/^[\uFEFF\s]+/, "").split(/\r\n|\r|\n/);
  if (!/^---(?:\s|$)/.test(lines[0])) return false;
  const end = lines.findIndex((l, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(l));
  const head = lines.slice(1, end < 0 ? undefined : end).filter(l => l.trim() && !l.trimStart().startsWith("#"));
  return head.some((line, i) => {
    const m = INTERNAL_KEY.exec(line);
    if (!m) return false;
    const value = m[1].replace(/(?:^|\s)#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    // 빈 값이라도 다음 줄이 들여쓴 값이면 무엇인지 단정하지 않는다.
    if (value === "") return /^\s/.test(head[i + 1] ?? "");
    return !/^(?:false|no)$/i.test(value);
  });
}

function occurrences(text, word) {
  let n = 0;
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + word.length)) n += 1;
  return n;
}

// 문서마다 단어 횟수와 길이만 남긴다. 본문은 들고 있지 않는다. 점수식은 BM25(k1=1.2, b=0.75)다.
export class BodyTally {
  constructor(words) {
    this.words = words;
    this.docs = 0;
    this.length = 0;
    this.docFreq = words.map(() => 0);
    this.rows = [];
  }

  // entry: 후보로 낼 항목을 만드는 함수. 단어가 하나라도 맞을 때만 부른다. null 이면 점수 계산에만 쓰고 후보로 내지 않는다.
  add(text, entry) {
    const body = text.toLowerCase();
    const length = body.length - (body.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0);
    this.docs += 1;
    this.length += length;
    const counts = this.words.map(w => occurrences(body, w));
    counts.forEach((c, i) => { if (c) this.docFreq[i] += 1; });
    const item = counts.some(Boolean) ? entry() : null;
    if (item) this.rows.push({ item, key: `${item.repo}/${item.path}`, length, counts });
  }

  // 상위 limit 개만 유지한다. 동점은 경로순이다.
  top(limit) {
    const average = this.length / this.docs;
    const idf = this.docFreq.map(d => Math.log(1 + (this.docs - d + 0.5) / (d + 0.5)));
    const before = (a, b) => a.score > b.score || (a.score === b.score && a.key < b.key);
    const best = [];
    for (const { item, key, length, counts } of this.rows) {
      const score = counts.reduce((s, c, i) => (c ? s + (idf[i] * c * 2.2) / (c + 1.2 * (0.25 + (0.75 * length) / average)) : s), 0);
      const row = { item, key, score };
      if (best.length === limit && !before(row, best[limit - 1])) continue;
      let at = best.length;
      while (at > 0 && before(row, best[at - 1])) at -= 1;
      best.splice(at, 0, row);
      if (best.length > limit) best.pop();
    }
    return best.map(r => r.item);
  }
}

// 레포 한 개의 고정 커밋 트리를 훑는다. processRepo 가 임시 트리를 지우기 전에 부른다.
function collect(tally, repo, { source, docs, judged, unlisted }) {
  // internal·무시 대상은 점수에도 넣지 않는다. 제외 폴더와 심볼릭 링크는 원천의 목록에 처음부터 없다.
  const hidden = new Set(unlisted.filter(u => u.reason === "internal" || u.reason === "ignored").map(u => u.path));
  const shown = new Set(judged.results.map(r => r.path));
  // 상태는 검색어·유형·초안 조건과 무관하게 모든 등록 문서에서 정한다.
  const all = judgeRepo(repo, docs, { types: TYPES, includeDraft: true, noPartial: false }, []);
  const status = new Map(all.results.map(r => [r.path, r]));
  const retired = new Set(all.excluded.map(r => r.path));
  for (const rel of source.listMarkdown()) {
    if (hidden.has(rel)) continue;
    const text = source.readFile(rel);
    if (mayBeInternal(text)) continue;
    tally.add(text, () => {
      if (shown.has(rel) || retired.has(rel)) return null;
      const known = status.get(rel);
      if (!known) return isRetiredText(text) ? null : { repo, path: rel, status: "unregistered" };
      return {
        repo,
        path: rel,
        status: known.eligibility,
        ...(known.eligibility === "partial" ? { effective_scope: known.effective_scope, superseded_by: known.superseded_by } : {}),
        ...(known.eligibility === "uncertain" ? { reason: known.reason } : {}),
      };
    });
  }
}

function renderText(doc, topic) {
  const lines = [`knowledge candidates (topic: ${topic})`, "coverage:"];
  for (const [id, c] of Object.entries(doc.coverage)) {
    lines.push(`  ${id}: ${c.state}${c.manifest_sha ? ` ${c.manifest_sha.slice(0, 7)}` : ""}${c.fetched ? "" : " (fetch 안 함)"}${c.ignore_unverified ? " (무시 규칙 확인 실패, 후보 없음)" : ""}`);
  }
  lines.push(`candidates (${doc.candidates.length}):`);
  for (const c of doc.candidates) {
    const extra = [
      ...(c.effective_scope ? [`남은 범위: ${c.effective_scope.join("; ")}`] : []),
      ...(c.superseded_by?.length ? [`대체 문서: ${c.superseded_by.join(", ")}`] : []),
      ...(c.reason ? [`사유: ${c.reason}`] : []),
    ];
    lines.push(`  ${c.repo}/${c.path} — ${[c.meaning, ...extra, `verified: ${c.verified}`].join(" / ")}`);
  }
  lines.push(`note: ${doc.note}`);
  // 파일 이름에 든 줄바꿈·제어 문자가 다른 줄처럼 보이지 않게 한다.
  return lines.map(l => l.replace(/\p{Cc}/gu, "?")).join("\n");
}

export function runKnowledgeCandidates(args, { out, err, cwd = process.cwd(), env = process.env }) {
  if (env[SWITCH] !== "on") {
    err("아직 제공하지 않는 명령이다");
    return 2;
  }
  let opts;
  let repos;
  try {
    if (args.includes("--sort")) throw new UsageError("--sort 는 받지 않는다");
    opts = parseArgs(args);
    if (opts.topic === null) throw new UsageError("--topic 이 필요하다");
    repos = loadRepoConfig(env.OHMYAI_KNOWLEDGE_REPO_CONFIG ? path.resolve(cwd, env.OHMYAI_KNOWLEDGE_REPO_CONFIG) : REPO_CONFIG);
    const known = repos.map(r => r.id);
    const bad = (opts.repos ?? []).filter(id => !known.includes(id));
    if (bad.length) throw new UsageError(`목록에 없는 repo id: ${bad.join(", ")} (등록된 id: ${known.join(", ")})`);
  } catch (e) {
    err(`error: ${e.message}`);
    return e instanceof UsageError ? 2 : 1;
  }
  const selected = repos.filter(r => !opts.repos || opts.repos.includes(r.id));
  const root = path.resolve(cwd, opts.root ?? env.OHMYAI_DOCS_ROOT ?? DEFAULT_ROOT);
  const keys = keywordsOf(opts.topic);
  const tally = new BodyTally(bodyWords(opts.topic));
  const coverage = {};
  const missing = [];
  for (const repo of selected) {
    let ignoreUnverified = false;
    let r;
    try {
      r = processRepo(repo, root, opts, keys, snapshot => {
        ignoreUnverified = snapshot.ignoreUnverified;
        if (!ignoreUnverified) collect(tally, repo.id, snapshot);
      });
    } catch (e) {
      err(`error: ${e.message}`);
      return e instanceof TmpDirError ? EXIT_TMP_UNWRITABLE : 1;
    }
    coverage[repo.id] = { ...r.coverage, ...(ignoreUnverified ? { ignore_unverified: true } : {}) };
    if (r.missingClone) missing.push(repo);
    for (const w of r.warnings) if (w.code !== "manifest_warning") err(`[${repo.id}] ${w.code}: ${w.message}`);
    if (ignoreUnverified) err(`[${repo.id}] ignore_unverified: .gitignore 대상인지 확인하지 못해 이 저장소의 후보를 내지 않는다`);
  }
  // verified: 이번 실행에서 원격과 대조한 커밋의 문서만 true.
  const candidates = tally.top(LIMIT).map(c => ({ ...c, meaning: MEANING[c.status], verified: coverage[c.repo].state === "ok" }));
  const doc = { schema_version: 1, coverage, candidates, note: NOTE };
  const guide = missingCloneGuide(missing, selected.length, root);
  if (guide) err(guide);
  out(opts.format === "json" ? JSON.stringify(doc, null, 2) : renderText(doc, opts.topic));
  return 0;
}
