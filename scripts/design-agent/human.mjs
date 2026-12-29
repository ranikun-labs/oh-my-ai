// 사람이 읽는 출력 문장을 만든다. 문장은 구조화된 필드에서 한 곳(openLine·choiceLine)으로만 만든다.
// 없는 필드는 빼서 "undefined"·"null"이 출력에 나오지 않게 한다.

// 기존 출력과 같은 이름을 유지한다. 나머지(must·claim 등)는 id를 그대로 쓴다.
const LABEL = { notice: "알림 문제", context: "자료 부족", deliverable: "산출물", content: "콘텐츠", plan: "구조안 대조", quality: "UX 품질(객관 결함)", visual: "사람이 볼 미해결 품질 판단", copy: "콘텐츠", "copy-quality": "사람이 볼 미해결 문구 의견" };
const KIND = { action: "조작", text: "문구" };
const present = value => value !== undefined && value !== null && String(value).trim() !== "";
const clean = parts => parts.filter(present).map(part => String(part).trim()).join(" ");

/** 한계 사유 "화면:종류:항목..."에서 화면과 나머지를 나눈다. */
export function limitParts(reason) {
  const text = String(reason ?? "");
  const at = text.indexOf(":");
  return at === -1 ? { view: null, rest: text } : { view: text.slice(0, at), rest: text.slice(at + 1) };
}

/** 확인 못 한 항목의 종류와 항목 이름까지만 남긴 키. 실제 순서·주소는 글에만 둔다. */
export function limitKey(reason) {
  const [kind, ids = ""] = limitParts(reason).rest.split(":");
  if (kind === "view-missing") return "view-missing";
  return `${kind}:${ids.trim().split(/\s/)[0] ?? ""}`;
}

/** 남은 결함·확인 필요 한 줄. 필드가 없으면 그 칸만 뺀다. */
/** withView가 false면 화면 이름을 뺀다(같은 내용을 화면 수로 묶을 때 쓴다). */
export function openLine(item, { withView = true } = {}) {
  if (present(item.check)) return clean(["기계 검사", item.check, present(item.view) ? `(${item.view})` : "", item.selector, item.detail]);
  if (item.required) {
    const required = item.required;
    return clean(["필수 항목", required.id, KIND[required.kind], Array.isArray(required.states) && required.states.length ? `상태 ${required.states.join(", ")}` : "", present(required.text) ? `원문 "${required.text}"` : "", item.reason]);
  }
  if (String(item.key ?? "").startsWith("contract-limit|")) {
    const { view, rest } = limitParts(item.reason);
    return clean(["확인 못 한 링크·제목", withView && present(view) ? `화면 ${view}` : "", rest]);
  }
  if (/^G\d+$/.test(String(item.id ?? ""))) return clean(["게이트", item.id, item.reason]);
  return clean([LABEL[item.id] ?? item.id, item.area, item.reason, present(item.from_version) ? `(${item.from_version}판 평가에서 나옴)` : ""]);
}

/** 고른 판을 설명하는 한 줄. 사유 문장과 실제로 센 수를 함께 쓴다. */
const WHY = {
  regression: "지켜지던 뜻이나 필수 안내가 나빠짐",
  unverified: "확인하던 링크·제목을 확인하지 못하게 되어",
};
export function choiceLine({ use, by, counts = {} }) {
  const pair = values => (Array.isArray(values) ? values.join("→") : "?");
  const why = WHY[by] ?? (by === "required" ? `필수 결함이 ${use === "previous" ? "늘어남" : "줄어듦"}` : by === "copyUnsure" ? `필수 결함과 디자인 지적 수는 같고 근거를 확인하지 못한 콘텐츠가 ${use === "previous" ? "늘어남" : "줄어듦"}` : by === "design" ? `필수 결함 수는 같고 디자인 지적이 ${use === "previous" ? "늘어남" : "줄어듦"}` : by === "visual" ? `결함과 디자인 지적 수는 같고 시각·문구 판단에서 모자란 것이 ${use === "previous" ? "늘어남" : "줄어듦"}` : use === "previous" ? "결함 수는 같고 품질이 나빠진 화면이 있음" : "결함 수가 같고 나빠졌다고 확인된 화면이 없음");
  const head = use === "previous" ? "이전 판을 유지함" : "고친 판을 씀";
  const unverified = Array.isArray(counts.unverified) ? `, 확인 못 한 링크·제목 ${pair(counts.unverified)}건` : "", unsure = Array.isArray(counts.copyUnsure) ? `, 근거를 확인하지 못한 콘텐츠 ${pair(counts.copyUnsure)}건` : "", visual = Array.isArray(counts.visual) ? `, 시각·문구 판단 ${pair(counts.visual)}건` : "";
  return `${head}: ${why}(필수 결함 ${pair(counts.required)}건, 디자인 지적 ${pair(counts.design)}건, 품질이 나빠진 화면 ${Number.isInteger(counts.worse) ? counts.worse : "?"}개${unverified}${unsure}${visual})${use === "revised" && counts.worse > 0 ? ". 나빠진 품질은 한계로 남김" : ""}`;
}

/** 수정 때문에 이전 판을 남긴 경우의 안내 문장. 알 수 없는 사유면 빈 값이다. */
const KEPT = {
  revision_unverified_previous_kept: "수정했더니 확인하던 링크·제목을 확인하지 못하게 되어 이전 판을 유지했습니다.",
  revision_regressed_previous_kept: "수정했더니 지켜지던 뜻이나 필수 안내가 나빠져 이전 판을 유지했습니다.",
  revision_worse_previous_kept: "수정했더니 결함이 늘어 이전 판을 유지했습니다.",
  revision_incomplete_previous_kept: "시각·문구 판단만 고치려던 수정이나 재평가가 끝나지 않아 평가를 마친 이전 판을 남겼습니다. 그 판단은 해결되지 않았습니다.",
  revision_copy_unsure_previous_kept: "수정했더니 근거를 확인하지 못한 콘텐츠가 늘어 이전 판을 유지했습니다.",
  revision_visual_worse_previous_kept: "수정했더니 시각·문구 판단에서 모자란 것이 늘어 이전 판을 유지했습니다.",
};
export const keptLine = note => KEPT[note] ?? "";
