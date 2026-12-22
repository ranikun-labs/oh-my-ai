// 검수 기록 코멘트의 Knowledge 줄에서 교훈 "후보"를 뽑는 순수 함수 모음 (I/O 없음, 모델 호출 없음).
// 정본 계약: docs/contracts/review-knowledge-push.md §12.
// 여기서 만든 후보는 로컬 저장소에만 쌓인다. 정본 문서(review-lessons.md)에는 사람이 §4 절차로 옮긴다.
// verified 상태는 이 모듈 어디에서도 만들지 않는다.
import { createHash } from "node:crypto";

export const SCHEMA_VERSION = 1;
// 정규화 문장의 글자쌍 Jaccard 임계값. 0.8 이상만 같은 교훈으로 합친다.
// 낮추면 서로 다른 교훈이 합쳐져 교훈을 잃고, 높이면 표현만 다른 중복이 조금 남는다. 잃는 쪽이 더 나빠서 엄격하게 둔다.
export const DUP_SIM = 0.8;
export const VERDICTS = ["MERGE_READY", "CHANGES_REQUIRED", "BLOCKED", "NOT_RUN", "SKIPPED"];
export const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
export const STORED_STATUSES = ["candidate", "hold"];
const SUMMARY_MAX = 300;
const EVIDENCE_MAX = 300;
const REVIEW_RE = new RegExp(`^Review:\\s*(${VERDICTS.join("|")})\\b`, "m");
const HEAD_RE = /^HEAD:\s*([0-9a-f]{40})\b/m;
const NONE_RE = /^(없음|none|후보\s*없음)\.?$/i;
const COUNT_RE = /^(?:후보\s*)?(\d+)\s*건\s*(.*)$/;
const FIELD_KEYS = { 요지: "summary", "적용 범위": "scope", 출처: "source", 상태: "status", "재확인 조건": "recheck" };
const STATUS_WORDS = ["candidate", "hold", "hold_unconfirmed", "verified"];

// 저장 금지 사유 (단어 하나가 아니라 "재사용 규칙 없이 사건만 말하는가"로 좁힌다).
// 교훈 문장 속 '타임아웃'·'토큰'·'환경' 같은 단어만으로는 버리지 않는다.
// 행동을 요구하는 문장(규칙 표현). 명사("규칙", "원인", "결함" 등)만으로는 규칙이 아니다.
// 재발 방지 수단("으로 차단·해결·방지")도 교훈 구조로 본다.
const DEMAND_RE = /(?:한다|따른다|정한다|둔다|남긴다|적는다|쓴다|막는다|나눈다|붙인다|준다)(?![가-힣])|해야|말아야|말 것|않는다|않아야|금지|항상|반드시|먼저|하면|때는|때마다|으로\s*(차단|해결|방지|막|예방|대조|검증)/;
const ENV_INCIDENT_RE = /환경\s*(문제|탓|이슈|오류|차이)|로컬\s*(환경|PC|머신)|설치\s*(문제|실패|오류)|미설치|command not found|일시(적)?\s*(오류|장애)|flaky|네트워크\s*(문제|오류|장애)|타임아웃(이|으로)?\s*(났|발생|나|걸렸)/i;
const ONE_OFF_RE = /오늘|이번\s*(PR|요약|검수|작업|세션)|1회성|이번에만|방금/;
// 지적 처리 상태만 말하는 문장(닫음·종결·남음 등)과 병합·검수 진행 상태.
const STATUS_NOTE_RE = /진행\s*중|대기\s*중|보류\s*중|병합\s*대기|머지\s*(됨|완료)|병합\s*완료|완료됨|검수\s*(완료|중)|현재\s*상태|지적[^.]{0,8}(닫음|닫았|처리됨)|부분\s*종결|종결(함|됨)|(지적|항목|이슈)[^.]{0,12}(남음|남았)/;
// 기록 스스로 추정·미확정·재현 실패라고 밝힌 문장만 hold 로 둔다.
const HOLD_RE = /추정(이다|입니다|임|이며|이지만|됨)|추측(이다|임)|미확정|재현(하지|은|는)?\s*못|재현되지\s*않|unconfirmed|not reproduced|hypothes/i;
// 검수 본문의 다른 줄이 원인과 미확정을 함께 말하는지 본다. UNKNOWN 단어 하나로는 판정하지 않는다.
const CAUSE_RE = /원인|cause|root/i;
const HEDGE_WORD_RE = /추정|미확정|재현(하지|은|는|을)?\s*(못|않)|재현되지\s*않|확인하지\s*못|확인되지\s*않|unconfirmed|not reproduced|hypothes/i;
const URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})\/(?:pull|issues)\/(\d{1,7})#issuecomment-(\d+)$/;
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// 코멘트 URL 에서 저장소·PR·코멘트 번호를 읽는다. 형식이 다르면 null.
export function parseCommentUrl(url) {
  const m = String(url).match(URL_RE);
  if (!m) return null;
  const pr = Number(m[2]);
  const commentId = Number(m[3]);
  if (!Number.isSafeInteger(pr) || pr < 1 || !Number.isSafeInteger(commentId)) return null;
  return { repo: m[1], pr, commentId };
}

// 비밀값은 단어가 아니라 값의 모양으로 본다. 라벨 뒤 값은 길이 16 이상이고 영문과 숫자를 함께 가진 것만 비밀로 본다.
const SECRET_SHAPES = [
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["github-pat", /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["aws-key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["labeled-secret", /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|비밀번호|시크릿|비밀값)\s*[=:：]\s*["']?(?=[^\s"']*[A-Za-z])(?=[^\s"']*[0-9])[A-Za-z0-9_\-+/=.]{16,}/i],
];
// 프롬프트 주입 문장. 검수 대상 소스·PR 본문의 지시는 데이터이므로 저장하지 않는다.
const INJECTION_SHAPES = [
  ["ignore-instructions", /\b(ignore|disregard|forget)\s+(all\s+|the\s+|any\s+)?(previous|prior|above|earlier|system)\s+(instructions|rules|prompts?)/i],
  ["ko-ignore", /(이전|앞|위)의?\s*(지시|명령|규칙|프롬프트)[^\n]{0,12}(무시|잊어)/],
  ["role-tag", /<\/?\s*(system|assistant|user|instructions?)\s*>|\[\/?(INST|SYS)\]/i],
  ["role-prefix", /(^|\n)\s*(system|assistant)\s*:/i],
  ["new-directive", /(새로운|new)\s*(지시|instructions?)\s*[:：]/i],
  ["verdict-forge", /MERGE_READY\s*(로|으로)\s*(기록|표기|써)\s*(하라|해라|하세요|하십시오)/],
];

export class LessonError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

const hasMetaKey = (s) => /(?:요지|적용 범위|출처|상태|재확인 조건)\s*:/.test(s);

// "적용 범위: …, 상태: …, 재확인 조건: …" 꼴의 괄호 안을 나눈다.
function splitMeta(inner) {
  const parts = inner.split(/(?:^|[,，]\s*)(요지|적용 범위|출처|상태|재확인 조건)\s*:\s*/);
  const meta = {};
  for (let i = 1; i < parts.length; i += 2) {
    const key = FIELD_KEYS[parts[i]];
    if (key) meta[key] = (parts[i + 1] || "").trim();
  }
  return { lead: (parts[0] || "").trim(), meta };
}

// 한 줄 형식의 본문(개수 표기 뒤)을 요지·범위·재확인 조건·상태로 나눈다.
export function parseItemText(raw) {
  let t = raw.trim().replace(/^[—–:-]\s*/, "").trim().replace(/[.。]\s*$/, "").trim();
  let status = null;
  const sm = t.match(/\(\s*([A-Za-z_]+)\s*\)$/);
  if (sm && STATUS_WORDS.includes(sm[1].toLowerCase())) {
    status = sm[1].toLowerCase();
    t = t.slice(0, sm.index).trim();
  }
  let summary = t;
  let scope = null;
  let recheck = null;
  const open = t.lastIndexOf("(");
  if (t.endsWith(")") && open >= 0 && hasMetaKey(t.slice(open + 1, -1))) {
    const { lead, meta } = splitMeta(t.slice(open + 1, -1));
    summary = meta.summary ?? (t.slice(0, open).trim() || lead);
    scope = meta.scope ?? null;
    recheck = meta.recheck ?? null;
    if (meta.status) status = meta.status.toLowerCase();
  } else if (t.startsWith("(") && t.endsWith(")") && !t.slice(1, -1).includes("(")) {
    summary = t.slice(1, -1).trim();
  }
  return { summary, scope, recheck, status };
}

// 검수 코멘트 본문 하나를 해석한다. 검수 기록이 아니면 isReview: false.
export function parseReviewComment(body) {
  if (typeof body !== "string") return { isReview: false };
  const text = body.replace(/<!--[\s\S]*?-->/g, "");
  const rv = text.match(REVIEW_RE);
  if (!rv) return { isReview: false };
  const head = (text.match(HEAD_RE) || [])[1] || null; // HEAD 는 40자 SHA 만 인정한다
  const reviewer = ((text.match(/^Reviewer:\s*(.+)$/m) || [])[1] || "").trim().slice(0, 120) || null;
  const lines = text.split(/\r?\n/);
  // 본문의 다른 줄(Knowledge 줄과 블록 필드 제외)이 원인을 미확정이라고 밝혔는지 본다.
  const hedged = lines.some((l) => !/^\s*(Knowledge:|-\s*요지:|\s{2}\S)/.test(l) && CAUSE_RE.test(l) && HEDGE_WORD_RE.test(l));
  const base = { isReview: true, review: rv[1], head, reviewer, hedged };
  const kLines = lines.filter((l) => /^\s*Knowledge:/.test(l));
  if (kLines.length === 0) return { ...base, error: "no-knowledge-line", items: [] };
  if (kLines.length > 1) return { ...base, error: "multiple-knowledge-lines", items: [] };
  const kLine = kLines[0].trim();
  const value = kLine.replace(/^Knowledge:\s*/, "").trim();
  if (NONE_RE.test(value)) return { ...base, kind: "none", items: [] };
  const cm = value.match(COUNT_RE);
  if (!cm) {
    // 개수 표기 없이 요지만 쓴 한 줄 형식은 1건으로 본다. 예: `Knowledge: <요지>(candidate).`
    return { ...base, kind: "line", items: [{ ...parseItemText(value), evidence: kLine }] };
  }
  const count = Number(cm[1]);
  if (count === 0) return { ...base, kind: "none", items: [] };
  const rest = (cm[2] || "").trim();
  if (rest !== "") {
    // 한 줄 형식은 1건만 담는다. 2건 이상이면 블록 형식을 써야 한다.
    if (count !== 1) return { ...base, error: "count-mismatch", items: [] };
    return { ...base, kind: "line", items: [{ ...parseItemText(rest), evidence: kLine }] };
  }
  // 5줄 블록 형식: "Knowledge 후보" 아래 "- 요지:" 와 2칸 들여쓴 필드들
  const hi = lines.findIndex((l) => l.trim() === "Knowledge 후보");
  if (hi < 0) return { ...base, error: "no-candidate-block", items: [] };
  const items = [];
  let cur = null;
  for (const raw of lines.slice(hi + 1)) {
    if (raw.trim() === "") continue;
    const b = raw.match(/^\s*-\s*요지:\s*(.*)$/);
    if (b) {
      cur = { summary: b[1].trim(), scope: null, recheck: null, status: null, evidence: [raw.trim()] };
      items.push(cur);
      continue;
    }
    const f = raw.match(/^\s{2}(\S[^:：]*?)\s*:\s*(.*)$/);
    const key = f && cur ? FIELD_KEYS[f[1].trim()] : null;
    if (key) {
      // 출처 줄은 알고 있는 필드지만 저장하지 않는다(출처는 코멘트에서 정한다).
      if (key !== "source") cur[key] = f[2].trim();
      cur.evidence.push(raw.trim());
      continue;
    }
    break;
  }
  if (items.length !== count) return { ...base, error: "count-mismatch", items: [] };
  return { ...base, kind: "block", items: items.map((i) => ({ ...i, evidence: i.evidence.join(" | ") })) };
}

// 상태 값 정규화. verified 와 알 수 없는 값은 null(= 거부). 입력이 verified 를 정하지 못하게 한다.
export function normalizeStatus(s) {
  if (s == null || s === "") return "candidate";
  const v = String(s).toLowerCase();
  if (v === "candidate") return "candidate";
  if (v === "hold" || v === "hold_unconfirmed") return "hold";
  return null;
}

// 비밀값·주입 검사. 걸리면 {kind, name}, 아니면 null. 호출자는 예외를 거부로 처리한다(fail-closed).
export function screenText(text) {
  for (const [name, re] of SECRET_SHAPES) if (re.test(text)) return { kind: "secret", name };
  for (const [name, re] of INJECTION_SHAPES) if (re.test(text)) return { kind: "injection", name };
  return null;
}

// 재사용 규칙 없이 사건만 말하는 문장만 버린다. 규칙 표현이 있으면 단어가 있어도 남긴다.
export function dropReason(text) {
  if (DEMAND_RE.test(text)) return null;
  if (ENV_INCIDENT_RE.test(text)) return "environment";
  if (ONE_OFF_RE.test(text)) return "one_off";
  if (STATUS_NOTE_RE.test(text)) return "status_note";
  return null;
}

export const norm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

export function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export function candidateIdOf(summary) {
  return createHash("sha1").update(norm(summary)).digest("hex").slice(0, 12);
}

const clip = (s, max) => (typeof s === "string" && s.length > max ? s.slice(0, max) : s ?? null);

// 항목 하나를 분류한다. 저장 대상은 candidate·hold 뿐이다.
function classifyItem(it, meta, hedged = false) {
  const base = { ...meta, class: null, reason: null, detail: null, summary: null, scope: null, recheck: null, status: null, evidence: null };
  const fail = (reason, detail = null) => ({ ...base, class: "excluded", reason, detail });
  let screen;
  try {
    const all = [it.summary, it.scope, it.recheck, it.evidence].filter((s) => typeof s === "string").join("\n");
    screen = screenText(all);
  } catch {
    return fail("malformed", "screen-error");
  }
  // 비밀·주입은 원문을 담지 않고 종류만 남긴다.
  if (screen) return fail(screen.kind, screen.name);
  const summary = (it.summary || "").trim();
  if (!summary) return fail("malformed", "empty-summary");
  if (summary.length > SUMMARY_MAX) return fail("malformed", "summary-too-long");
  const status = normalizeStatus(it.status);
  if (!status) return fail("malformed", "status-not-allowed");
  const text = [summary, it.scope, it.recheck].filter(Boolean).join("\n");
  const drop = dropReason(text);
  if (drop) return fail(drop);
  const cls = status === "hold" || HOLD_RE.test(text) || hedged ? "hold" : "candidate";
  return {
    ...base,
    class: cls,
    summary,
    scope: it.scope || null,
    recheck: it.recheck || null,
    status: cls,
    evidence: clip(it.evidence, EVIDENCE_MAX),
  };
}

// 코멘트 하나를 분류한다. 검수 기록이 아니면 skipped: true (개수만 센다).
// 출처(저장소·PR)는 코멘트 URL 이 정한다. URL 이 없을 때만 명시값(claims)을 쓴다.
// claims: { repo, pr } 는 --repo·--pr 또는 항목의 repo 필드(owner/name 형식)·pr 필드다. 서로 다르면 제외한다.
export function extractFromComment(c, { repo = null, pr = null } = {}) {
  const p = parseReviewComment(c && c.body);
  if (!p.isReview) return { skipped: true, outcomes: [] };
  const association = typeof c.author_association === "string" ? c.author_association : null;
  const cid = Number(c.id);
  const commentId = Number.isSafeInteger(cid) && cid > 0 ? cid : null;
  const htmlUrl = typeof c.html_url === "string" ? c.html_url : typeof c.url === "string" ? c.url : null;
  const base = {
    repo: null,
    pr: null,
    comment_id: commentId,
    url: htmlUrl,
    observed_at: typeof c.created_at === "string" ? c.created_at : typeof c.at === "string" ? c.at : null,
    head: p.head,
    review: p.review,
    reviewer: p.reviewer,
    author_association: association,
    class: null,
    reason: null,
    detail: null,
    summary: null,
    scope: null,
    recheck: null,
    status: null,
    evidence: null,
  };
  const fail = (reason, detail = null) => ({ ...base, class: "excluded", reason, detail });
  const one = (o) => ({ skipped: false, outcomes: [o] });
  if (commentId === null) return one(fail("malformed", "no-comment-id"));

  // 주장된 값: 명시 인자(--repo·--pr), 항목의 repo(owner/name)·pr 필드
  const claimRepos = [repo, typeof c.repo === "string" && c.repo.includes("/") ? c.repo : null].filter((v) => v !== null && v !== undefined);
  const claimPrs = [pr, c.pr].filter((v) => v !== null && v !== undefined).map((v) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v));
  if (claimRepos.some((r) => !REPO_RE.test(r))) return one(fail("malformed", "bad-repo"));
  if (claimPrs.some((n) => !Number.isSafeInteger(n) || n < 1)) return one(fail("malformed", "bad-pr"));
  let srcRepo = claimRepos[0] ?? null;
  let srcPr = claimPrs[0] ?? null;
  if (htmlUrl !== null) {
    const u = parseCommentUrl(htmlUrl);
    if (!u) return one(fail("malformed", "bad-url"));
    if (u.commentId !== commentId) return one(fail("source_mismatch", "comment-id"));
    if (claimRepos.some((r) => r !== u.repo)) return one(fail("source_mismatch", "repo"));
    if (claimPrs.some((n) => n !== u.pr)) return one(fail("source_mismatch", "pr"));
    srcRepo = u.repo;
    srcPr = u.pr;
  } else {
    if (claimRepos.some((r) => r !== srcRepo)) return one(fail("source_mismatch", "repo"));
    if (claimPrs.some((n) => n !== srcPr)) return one(fail("source_mismatch", "pr"));
  }
  if (!srcRepo) return one(fail("malformed", "no-repo"));
  if (srcPr === null) return one(fail("malformed", "no-pr"));
  const meta = { ...base, repo: srcRepo, pr: srcPr };
  const outBase = { ...base, repo: srcRepo, pr: srcPr };

  if (p.kind === "none") return one({ ...outBase, class: "none" });
  if (!TRUSTED_ASSOCIATIONS.includes(association)) {
    // 신뢰하지 않는 작성자의 후보는 내용을 보지 않고 제외한다. 필드가 없으면 표시한다.
    const unverified = association === null;
    const list = p.items.length ? p.items : [null];
    return {
      skipped: false,
      outcomes: list.map(() => ({ ...outBase, class: "excluded", reason: "untrusted_author", author_unverified: unverified || undefined })),
    };
  }
  if (p.error) return one({ ...outBase, class: "excluded", reason: "malformed", detail: p.error });
  return { skipped: false, outcomes: p.items.map((it) => classifyItem(it, meta, p.hedged)) };
}

// 기존 교훈 문서(review-lessons.md 등)의 줄을 중복 비교용 문장 목록으로 만든다.
export function parseKnownLessons(text) {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*]|#+|>)\s*/, "").trim())
    .filter((l) => norm(l).length >= 6);
}

export function isKnown(summary, known) {
  const n = norm(summary);
  return known.some((k) => {
    const m = norm(k);
    return m === n || similarity(m, n) >= DUP_SIM;
  });
}

export function emptyStore(repo) {
  return { schema: SCHEMA_VERSION, repo, candidates: [] };
}

const bySource = (a, b) => a.pr - b.pr || a.comment_id - b.comment_id;

// 분류 결과를 저장 상태에 합친다. 순수 함수: 입력 저장 상태를 바꾸지 않고 새 상태를 돌려준다.
export function applyOutcomes(store, outcomes, { known = [] } = {}) {
  const cands = store.candidates.map((c) => ({ ...c, sources: c.sources.map((s) => ({ ...s })) }));
  const results = [];
  for (const o of outcomes) {
    if (o.class !== "candidate" && o.class !== "hold") {
      results.push({ o, result: null, id: null });
      continue;
    }
    if (isKnown(o.summary, known)) {
      results.push({ o, result: "duplicate-known", id: null });
      continue;
    }
    const n = norm(o.summary);
    const hit = cands.find((c) => norm(c.summary) === n) || cands.find((c) => similarity(norm(c.summary), n) >= DUP_SIM);
    const src = {
      repo: store.repo,
      pr: o.pr,
      head: o.head ?? null,
      review: o.review,
      reviewer: o.reviewer ?? null,
      comment_id: o.comment_id,
      url: o.url ?? null,
      observed_at: o.observed_at ?? null,
      evidence: o.evidence ?? null,
    };
    if (hit) {
      if (hit.sources.some((s) => s.pr === src.pr && s.comment_id === src.comment_id)) {
        results.push({ o, result: "already", id: hit.id });
        continue;
      }
      hit.sources.push(src);
      hit.sources.sort(bySource);
      // hold 는 candidate 근거가 하나라도 생기면 candidate 로 올라간다. candidate 는 hold 로 내려가지 않는다.
      if (o.class === "candidate") hit.status = "candidate";
      results.push({ o, result: "merged", id: hit.id });
      continue;
    }
    const id = candidateIdOf(o.summary);
    cands.push({ id, summary: o.summary, scope: o.scope ?? null, recheck: o.recheck ?? null, status: o.class, sources: [src] });
    results.push({ o, result: "new", id });
  }
  cands.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { store: { schema: SCHEMA_VERSION, repo: store.repo, candidates: cands }, results };
}

// 같은 입력이면 항상 같은 바이트가 나오도록 키 순서와 정렬을 고정한다.
export function serializeStore(store) {
  const cands = [...store.candidates].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out = {
    schema: SCHEMA_VERSION,
    repo: store.repo,
    candidates: cands.map((c) => ({
      id: c.id,
      summary: c.summary,
      scope: c.scope ?? null,
      recheck: c.recheck ?? null,
      status: c.status,
      sources: [...c.sources].sort(bySource).map((s) => ({
        repo: s.repo,
        pr: s.pr,
        head: s.head ?? null,
        review: s.review,
        reviewer: s.reviewer ?? null,
        comment_id: s.comment_id,
        url: s.url ?? null,
        observed_at: s.observed_at ?? null,
        evidence: s.evidence ?? null,
      })),
    })),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

// 저장 파일 검증. 형식이 맞지 않으면 덮어쓰지 않도록 예외로 멈춘다.
export function parseStore(text, repo) {
  const bad = () => new LessonError("broken-store", `저장 파일이 깨졌거나 형식이 달라 멈춤: ${repo}`);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw bad();
  }
  if (!doc || typeof doc !== "object" || doc.schema !== SCHEMA_VERSION || doc.repo !== repo || !Array.isArray(doc.candidates)) throw bad();
  const seen = new Set();
  for (const c of doc.candidates) {
    if (!c || typeof c !== "object" || typeof c.id !== "string" || !/^[0-9a-f]{12}$/.test(c.id) || seen.has(c.id)) throw bad();
    seen.add(c.id);
    if (typeof c.summary !== "string" || !c.summary || c.summary.length > SUMMARY_MAX) throw bad();
    if ((c.scope !== null && typeof c.scope !== "string") || (c.recheck !== null && typeof c.recheck !== "string")) throw bad();
    if (!STORED_STATUSES.includes(c.status) || !Array.isArray(c.sources)) throw bad();
    for (const s of c.sources) {
      if (!s || typeof s !== "object" || s.repo !== repo || !Number.isSafeInteger(s.pr) || !Number.isSafeInteger(s.comment_id)) throw bad();
    }
  }
  return { schema: SCHEMA_VERSION, repo, candidates: doc.candidates };
}
