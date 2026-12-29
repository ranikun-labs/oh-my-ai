// 디자인 전용: 단계 이름·분기·최종 상태의 뜻. 범용 후보: 순서 강제, 단계 기록, 정지 처리.
// AI 호출과 도구는 모두 ops로 받는다. 이 파일은 어떤 실행 환경을 쓰는지 모른다.
export const WORKFLOW = { id: "design", version: "1", tier: "STANDARD" };
export const MAX_REVISIONS = 1;
export const STEP_STATUSES = ["PASS", "FAIL", "SKIPPED", "NOT_RUN", "BLOCKED"];

// after: 먼저 끝나 있어야 하는 단계(제작 뒤 단계는 같은 판끼리 비교한다).
export const STEPS = [
  { id: "context", after: [] },
  { id: "knowledge", after: ["context"] },
  { id: "produce", after: ["context", "knowledge"] },
  { id: "revise", after: ["context", "knowledge"], conditional: true },
  { id: "render", after: ["produce|revise"] },
  { id: "checks", after: ["render"] },
  { id: "evaluate", after: ["checks"] },
  { id: "deliver", after: ["evaluate"] },
];
const byId = Object.fromEntries(STEPS.map(step => [step.id, step]));
const SHARED = new Set(["context", "knowledge"]);
// 결함을 찾아도 "실행했다"로 인정하는 단계. 나머지 단계는 PASS만 인정한다.
const MAY_FAIL = new Set(["checks", "evaluate"]);

const find = (steps, spec, version) => steps.find(step => spec.split("|").includes(step.id)
  && (SHARED.has(step.id) || step.version === version));
const executed = step => Boolean(step) && (step.status === "PASS" || (step.status === "FAIL" && MAY_FAIL.has(step.id)));

/**
 * 디자인 지적인지. 평가의 must만 디자인이고, 기계 검사·여섯 게이트·필수 문구·콘텐츠 계약·근거 확인은 모두 필수 결함이다.
 * 위치가 "회귀"인 must는 상태의 뜻, 필수 안내, 행동이 나빠졌다는 답이라 필수로 센다.
 */
const isDesign = key => /^must\|/.test(key) && !/^must\|\d+\|\s*회귀/.test(key);
/** 정보 계층, 시각 완성도, 문구의 이해와 말투 같은 전문 판단. 객관 결함과 디자인 지적보다 뒤에 센다. */
// 근거를 못 찾은 콘텐츠 답을 확정된 결함과 같은 수로 세면, 모르던 것이 틀린 사실로 바뀐 판이 같은 점수가 된다. 그래서 따로 세고, 확정된 필수 결함과 디자인 지적 다음에 본다.
const classOf = key => (/^(?:visual|copy-quality)\|/.test(key) ? "visual" : /^copy-unsure\|/.test(key) ? "copyUnsure" : isDesign(key) ? "design" : "required");
/** 같은 요소의 같은 문제는 폭이 여러 개여도 한 건으로 센다. 가벼운 알림 문제(NOTICE)와 수정으로 풀 수 없는 결함(carry)은 판 비교에 넣지 않는다. 판 고르기에 쓰는 값만 남긴다. 기록에 그대로 저장해 나중에 같은 함수로 다시 계산한다. */
export const comparable = defects => [...new Set(defects.filter(defect => defect.status !== "NOTICE" && !defect.carry).map(defect => defect.key))];
/**
 * 고친 판을 쓸지 정한다. 아래 순서로 보고 처음 갈리는 곳에서 정한다. 이름이 같은 지적인지는 보지 않고 수만 센다.
 * 1 지켜지던 뜻·필수 안내의 회귀, 2 필수 결함 수, 3 디자인 지적 수, 4 근거를 확인하지 못한 콘텐츠 답 수(물었을 때만), 5 시각·문구 판단 수, 6 근거가 있는 품질 저하.
 * before·after는 결함의 key, fixes는 고칠 항목마다의 답, worse는 나빠졌다고 확인된 화면이다.
 */
export function chooseVersion({ before, after, fixes = [], worse = [], regressed = false }) {
  const count = (keys, kind) => keys.filter(key => classOf(key) === kind).length;
  // 고치지 못했다고 답하고 지적에는 적지 않았어도 줄어든 것으로 세지 않는다.
  const left = kind => Math.max(count(after, kind), count(fixes.filter(item => item.verdict !== "fixed").map(item => item.key), kind));
  // 확인하지 못하게 된 링크·제목(확인 필요)은 결함과 함께 세고, 확인하던 것을 확인 못 하게 만든 판은 쓰지 않는다.
  // 순서: 지켜지던 뜻 회귀 > 확인하던 것을 못 재게 됨 > 필수 결함 수 > 디자인 지적 수 > 확인하지 못한 콘텐츠 수 > 시각 판단 수 > 품질 저하.
  // 이전 판을 우선하는 것은 확인할 수 있던 링크·제목을 못 재게 된 경우뿐이다. 같은 이름 링크의 자리 바꿈·추가는 필수 결함 수에만 센다.
  const lost = key => /^contract-limit\|(link-not-listed|link-unmeasured|link-truncated|link-name-cut|title-|view-missing)/.test(key);
  const unverified = [before, after].map(keys => keys.filter(lost).length);
  const visual = [count(before, "visual"), left("visual")], copyUnsure = [count(before, "copyUnsure"), left("copyUnsure")];
  // 시각 판단을 묻지 않던 기록은 예전과 같은 값이 나와야 다시 확인할 수 있다.
  const counts = { required: [count(before, "required"), left("required")], design: [count(before, "design"), left("design")], worse: worse.length, ...(unverified.some(Boolean) ? { unverified } : {}), ...(copyUnsure.some(Boolean) ? { copyUnsure } : {}), ...(visual.some(Boolean) ? { visual } : {}) };
  const pick = (by, bad) => ({ use: bad ? "previous" : "revised", by, counts });
  if (regressed) return pick("regression", true);
  if (unverified[1] > unverified[0]) return pick("unverified", true);
  for (const by of ["required", "design", "copyUnsure", "visual"]) if (counts[by] && counts[by][0] !== counts[by][1]) return pick(by, counts[by][1] > counts[by][0]);
  return pick("quality", worse.length > 0);
}
const KEPT_NOTE = { unverified: "revision_unverified_previous_kept", regression: "revision_regressed_previous_kept", required: "revision_worse_previous_kept", copyUnsure: "revision_copy_unsure_previous_kept", design: "revision_worse_previous_kept", visual: "revision_visual_worse_previous_kept", quality: "revision_quality_worse_previous_kept" };
/** 이전 판을 둔 이유. 고친 판을 썼으면 없다. */
export const keptNote = ({ use, by }) => (use === "previous" ? KEPT_NOTE[by] : null);

/** 시각 판단만 고치려다 끝내지 못해 앞선 판을 쓴 경우. 두 판을 비교한 것이 아니라 더 나빠졌다는 뜻이 아니다. */
export const STOPPED_NOTE = "revision_incomplete_previous_kept";
/** 고칠 것이 시각 판단뿐인지. 필수 결함(FAIL)이나 기계 검사 결함이 하나라도 있으면 아니다. */
export const onlyVisualLeft = defects => defects.some(defect => defect.status === "BELOW") && defects.every(defect => defect.status === "BELOW" || (defect.fixable === false && defect.status !== "FAIL"));

/** 최종 상태의 유일한 판정. 기록을 다시 확인할 때도 이 함수를 쓴다. */
export function decideResult({ steps, finalVersion, openDefects, halt, deliverables }) {
  if (halt) return halt.result;
  const required = ["context", "knowledge", finalVersion > 1 ? "revise" : "produce", "render", "checks", "evaluate", "deliver"];
  const rows = required.map(id => find(steps, id, finalVersion));
  if (!rows.every(executed)) return "INCOMPLETE";
  // 시작할 때 정한 산출물을 전달 단계가 하나씩 확인했을 때만 끝난 것이다. 이 목록이 없던 이전 기록은 그대로 둔다.
  if (deliverables && !(deliverables.length > 0 && deliverables.every(file => rows.at(-1).delivered?.some(item => item.file === file)))) return "INCOMPLETE";
  return openDefects.length === 0 && rows.every(row => row.status === "PASS") ? "DELIVERED" : "DELIVERED_WITH_LIMITS";
}

const HALT_BY_STATUS = { BLOCKED: "BLOCKED", NOT_RUN: "INCOMPLETE", FAIL: "FAILED" };

/**
 * ops: context, knowledge, produce, revise, render, checks, evaluate, deliver, guard, reviseBlocked?(수정을 시작할 수 없는 이유)
 * 각 op는 {status, reason?, halt?, detail?, defects?, adopted?, unchanged?}를 돌려준다.
 * save(state)는 단계마다 불려 중단돼도 어디까지 했는지 남긴다.
 */
export async function runWorkflow({ ops, save = () => {}, now = Date.now, deliverables }) {
  const state = { deliverables, steps: [], finalVersion: null, revisions: 0, openDefects: [], halt: null, revisionNote: null, selection: null, result: null };

  async function step(id, version = null, input = {}) {
    if (state.halt) return null;
    const missing = byId[id].after.filter(spec => !executed(find(state.steps, spec, version)));
    const entry = { id, version, required: !byId[id].conditional, status: "NOT_RUN", reason: "running", ms: 0 };
    state.steps.push(entry);
    save(state);
    const startedAt = now();
    let out;
    if (missing.length > 0) out = { status: "NOT_RUN", reason: `previous_step_missing:${missing.join(",")}` };
    else if (typeof ops[id] !== "function") out = { status: "NOT_RUN", reason: "step_not_available" };
    else {
      try { out = await ops[id]({ version, ...input }); } catch (error) {
        out = { status: "NOT_RUN", halt: "FAILED", reason: `internal_error:${error.code || error.name}:${String(error.message).slice(0, 200)}` };
      }
    }
    let { status, reason = null } = out ?? {};
    if (!STEP_STATUSES.includes(status)) { status = "NOT_RUN"; reason = "step_status_invalid"; }
    if (status === "SKIPPED") { status = "NOT_RUN"; reason = `required_step_skipped:${reason ?? ""}`; }
    Object.assign(entry, out?.detail ?? {}, { status, reason, ms: now() - startedAt });
    if (out?.halt || !executed(entry)) state.halt = { step: id, version, result: out?.halt ?? HALT_BY_STATUS[status], reason };
    save(state);
    return { ...out, status, entry };
  }

  /** 한 판을 렌더 → 기계 검사 → 평가까지 진행한다. */
  async function inspect(version, earlier = null) {
    await step("render", version);
    const checks = await step("checks", version);
    const evaluation = await step("evaluate", version, { checks });
    if (state.halt) return null;
    const found = checks.defects ?? [];
    const adopted = new Set(evaluation.adopted ?? []);
    const machine = found.filter(defect => !(defect.exceptionId && adopted.has(defect.exceptionId)));
    if (checks.status === "FAIL" && found.length > 0 && machine.length === 0) {
      Object.assign(checks.entry, { status: "PASS", reason: "exceptions_adopted_by_evaluator" });
    }
    const own = [...machine, ...(evaluation.defects ?? [])];
    // 사람이 정할 결함(carry)은 이번 평가가 말하지 않아도 앞선 판의 것을 이어 붙인다.
    const carried = (earlier?.defects ?? []).filter(defect => defect.carry && !own.some(item => item.key === defect.key)).map(defect => ({ from_version: earlier.version, ...defect }));
    return { version, defects: [...own, ...carried], regressed: evaluation.regressed === true, fixes: evaluation.fixes ?? [], worse: evaluation.worse ?? [] };
  }

  await step("context");
  await step("knowledge");
  await step("produce", 1);
  let best = null;
  if (!state.halt) {
    state.finalVersion = 1;
    best = await inspect(1);
    if (best) state.openDefects = best.defects;
  }

  while (best && !state.halt && state.revisions < MAX_REVISIONS && best.defects.some(defect => defect.fixable !== false)) {
    // 고친 판을 다시 평가할 돈까지 없으면 시작하지 않는다. 평가를 마친 이번 판을 남은 결함과 함께 전달한다.
    const blocked = ops.reviseBlocked?.();
    if (blocked) { state.revisionNote = blocked; break; }
    state.revisions += 1;
    const version = best.version + 1;
    const revised = await step("revise", version, { from: best.version, defects: best.defects });
    if (state.halt) break;
    if (revised.unchanged) { state.revisionNote = "revision_unchanged"; break; }
    const next = await inspect(version, best);
    if (!next) break;
    // 지켜지던 뜻이나 필수 안내가 나빠진 판은 결함 수가 적어도 앞선 판을 대신하지 못한다.
    const inputs = { before: comparable(best.defects), after: comparable(next.defects), fixes: next.fixes, worse: next.worse, regressed: next.regressed }, choice = chooseVersion(inputs);
    state.selection = { from: best.version, to: version, inputs, ...choice };
    if (choice.use === "previous") { state.revisionNote = keptNote(choice); break; }
    best = next;
    state.finalVersion = version;
    state.openDefects = next.defects;
  }

  // 의견 때문에 시작한 수정이나 재평가가 멈췄다고 평가를 마친 앞선 판까지 잃지 않는다. 권한 거부(BLOCKED)와 내부 오류(FAILED)는 그대로 멈춘다.
  if (best && state.revisions > 0 && state.halt?.result === "INCOMPLETE" && onlyVisualLeft(best.defects)) {
    const { step: id, version, reason } = state.halt;
    Object.assign(state, { revisionNote: STOPPED_NOTE, revisionStop: { step: id, version, reason }, halt: null });
  }
  if (best) await step("deliver", state.finalVersion);
  // 어떤 경로로 끝나든 제품 저장소가 그대로인지 확인한다.
  let guard;
  try { guard = await ops.guard(); } catch (error) { guard = { ok: false, reason: `guard_error:${error.code || error.name}` }; }
  if (!guard?.ok) state.halt = { step: "guard", version: null, result: "FAILED", reason: guard?.reason ?? "guard_missing" };
  state.result = decideResult(state);
  save(state);
  return state;
}
