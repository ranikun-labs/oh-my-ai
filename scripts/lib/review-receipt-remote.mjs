// RPL-401: GitHub 서버 측 병합 검증의 순수 판정 모듈.
// 입력(PR 코멘트 배열·repo·PR 번호·현재 HEAD·변경 파일 목록·정책 객체)만 받고, 네트워크·파일·git 을 쓰지 않는다.
// 워크플로·ruleset·PR 코멘트 발행은 이 모듈 범위 밖이다.
// 입력 계약:
// - trustedLogins: 영수증을 남길 수 있는 작성자 로그인 목록(필수, 비어 있으면 거부). 이 밖의 작성자가 단 마커 코멘트는
//   내용과 무관하게 무시한다. 그래서 외부인이 위조하거나 깨뜨린 마커로 병합을 막을 수 없다.
// - changedFiles: 문자열 경로 배열, 또는 {filename, previous_filename} 객체 배열. rename 은 두 경로를 모두 넣어야 한다.
//   previous_filename 을 빼면 rename 전 경로(경계 경로일 수 있다)가 하한 계산에서 빠진다.
// - policy: base 브랜치의 config/review-policy.json 을 읽은 값이어야 한다. PR head 의 정책을 쓰면 PR 이 자기 경계를 바꿀 수 있다.
//
// 한계(정직하게):
// - 공유 계정이면 검수자와 작성자는 구분하지 못한다. 다만 신뢰 목록 밖 계정은 배제한다(위 trustedLogins).
//   신뢰 목록 안의 계정이 검수자이면서 작성자인 경우는 여기서 막을 수 없다. checkReceipt 의 reviewer_id/writer_id 비교가 기록 값만 본다.
// - 서버는 비공개 review_grades 를 읽지 못하므로 검수자 모델·강도 등급 판정은 생략한다(skipReviewerPolicy).
//   RPL-460: 강도가 UNKNOWN(관측 미확인)인 영수증은 강도 조건이 없는 등급(low)만 통과한다. 관측 강도 값 자체는 서버가 검증하지 못한다(알려진 한계, 신뢰 작성자 모델에 기댐).
//   검수자가 그 등급을 낼 수 있었는지는 서버에서 확인되지 않는다. 로컬 검증(review-receipt.mjs)만 확인한다.
// - 마지막 영수증을 지우면 사슬로는 드러나지 않는다. 남은 마지막 영수증의 HEAD가 현재 HEAD와 같아야 통과하므로
//   그 영수증이 현재 HEAD에 대한 기록이면 통과할 수 있다.
// - 삭제 권한이 있는 사람은 같은 HEAD의 뒤따른 거부 판정 코멘트를 지울 수 있다(알려진 한계). 로직으로는 막지 않는다.
// - 마커를 지운 뒤 수정한 코멘트는 영수증으로 인식되지 않는다(사슬 밖).
// - 하한 등급은 변경 파일 목록에만 기대므로, 목록이 불완전하면 하한도 낮아진다. 호출자가 PR 전체 파일을 넘겨야 한다.
import { createHash } from "node:crypto";
import {
  GRADE_ORDER,
  RECEIPT_REASON,
  checkReceipt,
  isBoundaryPath,
  isLowRiskPath,
  isValidRepo,
  maxGrade,
  receiptShapeProblem,
} from "./review-receipt.mjs";

export const REMOTE_MARKER = "<!-- oh-my-ai:review-receipt v1 -->";
const MARKER_KEYWORD = "oh-my-ai:review-receipt";
const SHA_RE = /^[0-9a-f]{40}$/;
const FENCE_RE = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/g;
const RANK = (grade) => GRADE_ORDER.indexOf(grade);
const LOWEST = GRADE_ORDER[0];
// 경계 경로(또는 저위험 허용 목록 밖 파일)가 있으면 하한은 이 등급이다. 새 정책 값을 만들지 않고 기존 등급 이름만 쓴다.
const BOUNDARY_FLOOR = "gate";

const result = (ok, stopped_reason, message) => ({ ok, stopped_reason, message });
const fail = (reason, message) => result(false, reason, message);

// 키 순서와 무관하게 같은 값이면 같은 문자열을 만드는 정규 JSON. undefined 값은 빠진다.
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

// 사슬 해시: 영수증 객체 전체(prev_hash 포함)의 정규 JSON 을 sha256 한다. 다음 영수증의 prev_hash 가 된다.
export function receiptChainHash(receipt) {
  return createHash("sha256").update(canonicalJson(receipt), "utf8").digest("hex");
}

// 코멘트 본문에서 영수증을 꺼낸다. 영수증 코멘트가 아니면 null, 형식이 모호하거나 깨졌으면 { error }.
export function extractReceiptFromBody(body) {
  if (typeof body !== "string" || !body.includes(MARKER_KEYWORD)) return null;
  // 마커는 정확히 한 번, 키워드도 그 마커 안에서만 한 번 나와야 한다(변형 마커·중복 마커는 모호하므로 거부).
  if (body.split(REMOTE_MARKER).length !== 2 || body.split(MARKER_KEYWORD).length !== 2) {
    return { error: "검수 기록 마커는 한 코멘트에 정확히 한 번 있어야 합니다" };
  }
  const after = body.slice(body.indexOf(REMOTE_MARKER) + REMOTE_MARKER.length);
  const blocks = [...after.matchAll(FENCE_RE)];
  if (blocks.length !== 1) return { error: "마커 뒤에 JSON 코드블록이 정확히 하나 있어야 합니다" };
  let value;
  try {
    value = JSON.parse(blocks[0][1]);
  } catch {
    return { error: "검수 기록 JSON이 깨졌습니다" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "검수 기록 JSON이 객체가 아닙니다" };
  return { receipt: value };
}

function commentProblem(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return "객체가 아닙니다";
  if (c.id === undefined || c.id === null) return "id 누락";
  if (typeof c.user_login !== "string") return "user_login 누락";
  if (typeof c.created_at !== "string" || typeof c.updated_at !== "string") return "created_at/updated_at 누락";
  if (Number.isNaN(Date.parse(c.created_at)) || Number.isNaN(Date.parse(c.updated_at))) return "created_at/updated_at 형식 오류";
  if (c.body !== undefined && c.body !== null && typeof c.body !== "string") return "body 형식 오류";
  return null;
}

function isPolicyShape(p) {
  return Boolean(
    p && typeof p === "object" && p.version === 2 && p.delta && typeof p.delta === "object" &&
    Array.isArray(p.delta.boundary_paths) && Array.isArray(p.delta.boundary_path_keywords) && Array.isArray(p.delta.low_risk_paths),
  );
}

// 변경 파일 목록으로 PR 하한 등급을 계산한다. 경계 경로가 있거나 저위험 허용 목록 밖 파일이 있으면 gate,
// 모두 허용 목록 안이면 가장 낮은 등급. 목록이 없거나 비었거나 경로가 모호하면 실패(fail-closed).
// 입력: 경로 문자열, 또는 {filename, previous_filename} 객체(rename 은 두 경로 모두 포함). 객체면 두 경로를 펼친다.
function flattenChangedFiles(changedFiles) {
  if (!Array.isArray(changedFiles)) return null;
  const out = [];
  for (const entry of changedFiles) {
    if (typeof entry === "string") out.push(entry);
    else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      out.push(entry.filename);
      if (entry.previous_filename !== undefined) out.push(entry.previous_filename);
    } else out.push(entry);
  }
  return out;
}

export function requiredFloorGrade(changedInput, policy) {
  const invalid = (message) => ({ ok: false, reason: RECEIPT_REASON.invalid, message });
  const changedFiles = flattenChangedFiles(changedInput);
  if (!changedFiles || changedFiles.length === 0) {
    return invalid("변경 파일 목록이 없거나 비어 있어 하한 등급을 계산할 수 없습니다(fail-closed)");
  }
  for (const f of changedFiles) {
    // 상대 경로 탈출(..)·절대 경로는 glob 판정을 우회할 수 있으므로 모호한 입력으로 거부한다.
    if (typeof f !== "string" || f.length === 0 || f.startsWith("/") || f.split("/").includes("..")) {
      return invalid(`변경 파일 경로가 모호합니다: ${String(f)}`);
    }
  }
  const boundary = changedFiles.filter((f) => isBoundaryPath(f, policy.delta));
  if (boundary.length > 0) {
    return { ok: true, grade: BOUNDARY_FLOOR, why: `경계 경로 변경(${boundary.slice(0, 3).join(", ")})` };
  }
  const outside = changedFiles.filter((f) => !isLowRiskPath(f, policy.delta));
  if (outside.length > 0) {
    return { ok: true, grade: BOUNDARY_FLOOR, why: `저위험 허용 목록 밖 파일(${outside.slice(0, 3).join(", ")})` };
  }
  return { ok: true, grade: LOWEST, why: "모든 변경 파일이 저위험 허용 목록 안" };
}

// 서버 측 병합 검증의 단일 진입점.
// 순서: 입력 형식 → 영수증 코멘트 수집(수정본 거부) → 시각 순 정렬 → 사슬(prev_hash) 검증
//       → 마지막 영수증 HEAD 일치 → 하한 등급 → 기존 checkReceipt(검수자 등급 판정만 생략).
export function verifyRemoteReviewReceipts({ comments, repo, pr, headSha, changedFiles, policy, trustedLogins }) {
  try {
    return verifyInner({ comments, repo, pr, headSha, changedFiles, policy, trustedLogins });
  } catch (e) {
    return fail(RECEIPT_REASON.invalid, `검수 기록 검증 중 예상하지 못한 입력 오류가 났습니다: ${e.message}`);
  }
}

// 신뢰 작성자 목록은 필수다. 없거나 비었거나 문자열이 아닌 항목이 있으면 거부한다(fail-closed).
export const REMOTE_TRUST_MISSING = "review_receipt_trust_missing";

function verifyInner({ comments, repo, pr, headSha, changedFiles, policy, trustedLogins }) {
  if (!Array.isArray(trustedLogins) || trustedLogins.length === 0 || !trustedLogins.every((l) => typeof l === "string" && l.length > 0)) {
    return { ok: false, stopped_reason: REMOTE_TRUST_MISSING, message: "신뢰 작성자 목록(trustedLogins)이 없거나 비어 있습니다. 검수 기록 작성자를 확인할 수 없어 거부합니다" };
  }
  const trusted = new Set(trustedLogins);
  if (!isValidRepo(repo)) return fail(RECEIPT_REASON.invalid, "repo 형식이 맞지 않습니다");
  if (!Number.isInteger(pr) || pr < 1) return fail(RECEIPT_REASON.invalid, "pr 번호가 맞지 않습니다");
  if (typeof headSha !== "string" || !SHA_RE.test(headSha)) {
    return fail(RECEIPT_REASON.invalid, "현재 HEAD SHA는 40자리 소문자 hex여야 합니다");
  }
  if (!isPolicyShape(policy)) return fail(RECEIPT_REASON.policy, "검수 정책 객체 형식이 맞지 않습니다");
  if (!Array.isArray(comments)) return fail(RECEIPT_REASON.invalid, "코멘트 목록이 배열이 아닙니다");

  // 1. 영수증 코멘트 수집. 마커가 있는 코멘트는 수정본이면 거부한다.
  const found = [];
  const seenIds = new Set();
  for (const c of comments) {
    // 신뢰 목록 밖 작성자의 마커 코멘트는 무시한다(위조·깨진 마커로 병합을 막지 못하게). 신뢰 작성자 것만 판정한다.
    if (c && typeof c === "object" && typeof c.body === "string" && c.body.includes(MARKER_KEYWORD) && !trusted.has(c.user_login)) continue;
    const problem = commentProblem(c);
    if (problem) return fail(RECEIPT_REASON.invalid, `코멘트 형식 오류: ${problem}`);
    const key = String(c.id);
    if (seenIds.has(key)) return fail(RECEIPT_REASON.invalid, `코멘트 id가 중복됩니다(${key})`);
    seenIds.add(key);
    const body = c.body ?? "";
    if (!body.includes(MARKER_KEYWORD)) continue;
    if (c.updated_at !== c.created_at) {
      return fail(RECEIPT_REASON.invalid, `수정된 검수 기록 코멘트는 거부합니다(id ${key}). 검수 기록은 수정하지 말고 새로 기록하세요`);
    }
    const extracted = extractReceiptFromBody(body);
    if (!extracted || extracted.error) return fail(RECEIPT_REASON.invalid, `${extracted?.error ?? "검수 기록 추출 실패"}(id ${key})`);
    found.push({ key, at: Date.parse(c.created_at), receipt: extracted.receipt });
  }
  if (found.length === 0) {
    return fail(RECEIPT_REASON.missing, `검수 기록이 없습니다(PR #${pr}, HEAD ${headSha.slice(0, 12)}). 독립 검수 기록을 PR 코멘트로 남기세요`);
  }

  // 2. 시각 순 정렬. 같은 시각의 영수증은 순서를 정할 수 없으므로 거부한다.
  found.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 1; i < found.length; i++) {
    if (found[i].at === found[i - 1].at) {
      return fail(RECEIPT_REASON.invalid, "같은 시각에 남긴 검수 기록 두 개는 순서를 정할 수 없습니다");
    }
  }

  // 3. 사슬 검증: 첫 영수증 prev_hash 는 null, 이후는 직전 영수증 정규 JSON 의 sha256 이어야 한다(중간 삭제·변조 탐지).
  const chain = [];
  for (let i = 0; i < found.length; i++) {
    const r = found[i].receipt;
    const shape = receiptShapeProblem(r);
    if (shape) return fail(RECEIPT_REASON.invalid, `검수 기록 형식 오류: ${shape}`);
    if (r.repo !== repo || r.pr !== pr) {
      return fail(RECEIPT_REASON.mismatch, `검수 기록 대상 불일치: ${r.repo}#${r.pr} / 요청 ${repo}#${pr}`);
    }
    const expectedPrev = i === 0 ? null : receiptChainHash(chain[i - 1]);
    if (r.prev_hash !== expectedPrev) {
      return fail(
        RECEIPT_REASON.invalid,
        i === 0
          ? "첫 검수 기록의 prev_hash는 null이어야 합니다"
          : `검수 기록 사슬이 끊겼습니다(${i + 1}번째 항목의 prev_hash 불일치: 중간 삭제 또는 변조 의심)`,
      );
    }
    chain.push(r);
  }

  // 4. 마지막 영수증이 현재 HEAD 에 대한 기록이어야 한다. 과거 HEAD 의 통과 기록으로 새 HEAD 를 덮을 수 없다.
  const last = chain[chain.length - 1];
  if (last.head_sha !== headSha) {
    return fail(
      RECEIPT_REASON.mismatch,
      `마지막 검수 기록의 검수 HEAD(${last.head_sha.slice(0, 12)})가 현재 HEAD(${headSha.slice(0, 12)})와 다릅니다. 현재 HEAD에 대해 다시 기록하세요`,
    );
  }

  // 5. 하한 등급: PR 최대 등급과 (delta 면) delta 등급이 모두 하한 이상이어야 한다.
  const floor = requiredFloorGrade(changedFiles, policy);
  if (!floor.ok) return fail(floor.reason, floor.message);
  const fulls = chain.filter((r) => r.review_kind !== "delta");
  if (fulls.length === 0) {
    return fail(RECEIPT_REASON.insufficient, "기준 full 검수 기록이 없습니다. 이 PR의 full 검수 기록이 먼저 있어야 합니다");
  }
  const prGrade = maxGrade(fulls);
  const gradesToCheck = [prGrade, ...(last.review_kind === "delta" ? [last.delta_grade] : [])];
  const below = gradesToCheck.find((g) => RANK(g) < RANK(floor.grade));
  if (below !== undefined) {
    return fail(
      RECEIPT_REASON.insufficient,
      `검수 기록 등급 ${below}이 하한 ${floor.grade}보다 낮습니다(${floor.why}). 하한 이상 등급으로 다시 검수하세요`,
    );
  }

  // 6. 기존 판정 재사용. 검수자 등급 판정만 생략한다(서버는 비공개 review_grades 를 읽을 수 없다).
  const ctx = {
    fulls,
    changedPaths: null, // delta 등급을 낮추는 판정은 base..head 변경 파일이 필요하다. 서버는 없으므로 낮추지 않는다(fail-closed).
    tailMatches: last.review_kind === "delta" || fulls[fulls.length - 1] === last,
  };
  const verdict = checkReceipt(last, { repo, pr, sha: headSha }, policy, null, ctx, { skipReviewerPolicy: true });
  if (!verdict.ok) return fail(verdict.reason, verdict.message);
  return result(true, null, `PR #${pr} 검수 기록 ${chain.length}건의 사슬과 HEAD ${headSha.slice(0, 12)} 판정이 통과했습니다(하한 ${floor.grade})`);
}
