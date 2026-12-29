// 디자인 전용: 제품의 언어를 설계하고 검수하게 하는 요청문, 콘텐츠 답의 판정. 규칙 문장은 정본 자료에만 있다.
// 콘텐츠 계약(content.mjs)은 제품이 정한 필수 문구다. 여기서는 그 밖의 문구를 다루고 필수 문구 판정은 되풀이하지 않는다.
const json = value => JSON.stringify(value).replace(/</g, "\\u003c");

export const COPY = {
  fact: "사실과 제품 계약", guidance: "행동 안내", clarity: "이해하기 쉬움", value: "가치 전달", voice: "제품 말투",
};
/** 필수 결함이 될 수 있는 것은 사실과 행동 안내뿐이다. 나머지는 어떤 답이 와도 의견이다. */
const OBJECTIVE = ["fact", "guidance"];
/** 가치 전달은 소개 화면에서만, 말투는 견줄 제품 말투 정본이 있을 때만 묻는다. */
export const copyIds = copy => (copy?.on ? Object.keys(COPY).filter(id => (id !== "value" || copy.intro?.on) && (id !== "voice" || copy.voice === "given")) : []);

const given = (copy, id) => copy.sections?.some(item => item.id === id && item.status === "PASS");
/** 제작·수정·평가가 함께 받는 우선순위와 경계. 문구와 관계없는 요청에는 아무것도 더하지 않는다. */
export function copyBlock(copy) {
  if (!copy?.on) return [];
  const absent = (copy.sections ?? []).filter(item => item.status === "NOT_RUN");
  return [["<콘텐츠>",
    "- 우선순위: 필수 보안·접근성·디자인 계약, 승인된 제품 정본(고지·정책·용어), UX 문구 규칙, 소개 문구 후보 순서다. 부딪치면 앞의 것을 따른다.",
    "- 원문 그대로 둘 문구와 약관·동의·결제·투자 고지는 바꾸지 않는다. 제품에 없는 기능, 근거 없는 수치·효과·보장을 쓰지 않는다. 확인하지 못한 것은 화면에 사실처럼 쓰지 않는다.",
    copy.voice === "given" ? "- 말투와 용어는 제품 말투·용어 자료를 따른다. 말투·용어 자료는 표현의 기준이지 기능·가격·보장·정책의 근거가 아니다." : "- 제품 말투 정본이 없다. 지금 화면의 말투와 UX 문구 규칙을 지키고, 새로 정한 말투는 확정이 아니라 후보안이다.",
    ...(given(copy, "intro") ? ["- 소개 문구 절차는 정식 규칙이 아니라 후보이며 필수가 아니다. 버린 후보나 이유를 따로 적어 내지 않는다."] : []),
    ...(copy.reason === "copy_edit" ? ["- 문구를 고치는 요청이다. 요청하지 않은 배치·색·기능은 그대로 둔다."] : []),
    ...absent.map(item => `- 받지 못한 문구 기준: ${item.label}, ${item.reason}. 추측해서 채우거나 근거로 들지 않는다.`),
    "</콘텐츠>"].join("\n")];
}

const ASK = {
  fact: "화면의 주장(기능, 수치, 효과, 보장, 고지)이 제품 정본·요청과 맞는가. 정본과 어긋나면 below이고 source에 어긋난 정본 구절을 그대로 옮긴다. 정본에서 근거를 찾지 못했을 뿐이면 틀린 것이 아니라 unknown이다.",
  guidance: "버튼과 안내가 누르면 되는 일을 맞게 말하는가. 다른 일을 하게 하거나 돈·개인정보·삭제·되돌리기에 대해 실제로 오해하게 할 때만 below다.",
  clarity: "처음 보는 사람이 한 번에 이해하는가. 추상적이거나 어색하거나 제목이 약속한 것을 그 구역이 보여 주지 않으면 below다.",
  value: "사용자에게 달라지는 점이 먼저 보이는가. 기능이나 절차만 늘어놓았으면 below다.",
  voice: "제품 말투·용어 자료와 같은 말투인가.",
};
export const copyEvaluateBlock = copy => (copy?.on ? [`<콘텐츠 답>
content에 아래 id마다 답한다. meets, below, unknown 가운데 하나다. evidence에는 실제로 연 지금 화면 이미지, reason에는 본 것을 적는다. screen에는 문제가 된 화면 글자를 그대로 옮긴다. source는 fact에서만 쓴다. 옮길 것이 없으면 빈 문자열이다.
${copyIds(copy).map(id => `- ${id}(${COPY[id]}): ${ASK[id]}`).join("\n")}
- fact와 guidance는 문제마다 한 줄씩 여러 번 답한다. 나머지는 한 번만 답한다. 답이나 근거가 없거나 옮긴 글자를 코드가 찾지 못하면 확인하지 못한 것으로 남는다.
- fact와 guidance만 필수 결함이 될 수 있다. 나머지는 의견이다. 말투와 표현의 취향을 issues의 must로 적지 않는다. 필수 문구가 빠졌는지, 버튼을 찾기 쉬운지처럼 다른 항목에 답한 것을 여기에 되풀이하지 않는다.
</콘텐츠 답>`] : []);

const badness = verdict => ["below", "unknown", "meets"].indexOf(verdict);
/**
 * 콘텐츠 답을 판정한다. onScreen(글자, 이미지들)은 그 화면에 글자가 보이는지, inSource(구절, 답 번호)는 제품 정본에 그 구절이 있는지 답한다.
 * 사실이 틀렸다는 답은 화면 글자와 정본 구절이 모두 실제로 있을 때만 확정한다. 나쁜 답의 근거가 틀렸다고 좋은 답으로 넘어가지 않는다.
 */
export function judgeCopy(answers, { ids, images, readFiles, onScreen, inSource }) {
  const list = (answers ?? []).map((row, index) => ({ ...row, index }));
  const seen = row => row.reason.trim() !== "" && row.evidence.length > 0 && row.evidence.every(file => images.includes(file) && readFiles.includes(file));
  return ids.flatMap(id => {
    const rows = list.filter(row => row.id === id).sort((a, b) => badness(a.verdict) - badness(b.verdict));
    const none = [{ id, verdict: "unanswered", evidence: [], reason: "", screen: "", source: "" }];
    if (rows.length === 0) return none;
    if (!OBJECTIVE.includes(id)) return rows[0].verdict === "unknown" || seen(rows[0]) ? [rows[0]] : none;
    const open = rows.filter(row => row.verdict !== "meets").filter((row, at, all) => all.findIndex(item => item.verdict === row.verdict && item.screen.trim() === row.screen.trim() && item.reason === row.reason) === at);
    if (open.length === 0) return seen(rows[0]) ? [rows[0]] : none;
    return open.map(row => {
      if (row.verdict === "unknown") return row;
      const sourced = id !== "fact" || inSource(row.source, row.index);
      return seen(row) && onScreen(row.screen, row.evidence) && sourced ? { ...row, sourced } : { ...row, verdict: "unconfirmed", sourced };
    });
  });
}

const WHY = { unanswered: "평가 AI의 답이나 근거 이미지가 없어 확인하지 못함", unknown: "평가 AI가 근거를 찾지 못함", unconfirmed: "문제라고 했으나 옮긴 화면 글자나 정본 구절을 찾지 못해 확인하지 못함" };
/** 확정된 사실·안내 문제만 FAIL이다. 나머지 below는 BELOW(의견)이고, 모르는 것은 확인하지 못함으로 남아 정상 완료를 막는다. */
export function copyDefects(judged) {
  const count = {};
  return judged.filter(item => item.verdict !== "meets").map(({ id, verdict, evidence, reason, screen, source }) => {
    const objective = OBJECTIVE.includes(id), kind = objective ? "copy" : "copy-quality", below = verdict === "below", at = count[id] = (count[id] ?? -1) + 1;
    const quote = screen.trim() === "" ? "" : `화면 ${json(screen.slice(0, 200))}${id === "fact" && below ? `, 정본 ${json(source.slice(0, 200))}` : ""}. `;
    return { id: kind, area: COPY[id], evidence, key: `${objective && !below ? "copy-unsure" : kind}|${id}${objective ? `|${at}` : ""}`, status: below ? (objective ? "FAIL" : "BELOW") : "UNKNOWN", ...(below ? {} : { fixable: false }), reason: `${quote}${WHY[verdict] ? `${WHY[verdict]}. ` : ""}${reason}`.trim() };
  });
}
/** 기록에 남기는 답. 글은 평가 파일에만 둔다. index는 평가 파일에서 몇 번째 답인지다. */
export const copyRecord = judged => judged.map(({ id, verdict, evidence, index = null, sourced }) => ({ id, verdict, index, evidence, ...(sourced === undefined ? {} : { sourced }) }));
