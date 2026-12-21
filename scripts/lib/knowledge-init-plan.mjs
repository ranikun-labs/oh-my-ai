// RPL-506 u1a: init 계획 판정의 순수 함수. 파일 시스템·git·child_process·네트워크를 import 하지 않는다.
// 입력은 메모리 스냅샷이다. 로컬 CLI(scripts/lib/knowledge.mjs planInit)는 fs로 스냅샷을 만들어 넘기고,
// 서버(로컬 클론 없음)는 원격 트리로 같은 형태의 스냅샷을 만들어 넘긴다. 두 경로가 같은 규칙을 쓴다.
// 근거: docs/architecture/knowledge-mcp-tools.md §4(판정 코어는 원천 인터페이스만 안다), §5.2(README 덮어쓰기 금지, manual 자동 작성 금지).
//
// 스냅샷 형태:
//   root      string  결과의 root 필드(절대 경로 문자열)
//   label     string  입력 문자열(오류 메시지용)
//   repoName  string  README 기본 문구에 쓰는 레포 이름
//   kinds     { [rel]: "dir" | "file" | "symlink" | "other" }  lstat 종류. 없는 경로는 키가 없다. 루트는 "."
//   source    knowledge-core 원천: listMarkdown(), readFile(rel), exists(rel), isIgnored(rel, report)
import { MANIFEST_FILE, TEMPLATE_FILE, bodyAfterFrontmatter, buildManifestFromSource, serializeManifest } from "./knowledge-core.mjs";

// 판정이 kinds 에서 읽는 경로 목록. 어댑터는 이 목록만 lstat 하면 된다.
export const INIT_PROBE_PATHS = Object.freeze([
  ".",
  "docs",
  "adr",
  "decisions",
  "history",
  "decision-log.md",
  "docs/adr",
  "docs/decisions",
  "docs/history",
  "docs/decision-log.md",
  "README.md",
  TEMPLATE_FILE,
  MANIFEST_FILE,
]);

const SLOT_README = {
  adr: "# ADR\n\n설계 결정 기록. 확정 후 본문은 바꾸지 않는다. 바꿀 땐 새 ADR을 쓰고 기존 ADR은 `status: superseded`, 새 ADR은 `supersedes: [<기존 id>]`.\n",
  decisions: "# Decisions\n\nOwner 의사결정 로그. 추가만 한다. 한 줄 형식: 날짜 · 결정 · 근거 링크 · Jira 키.\n",
  history: "# History\n\n폐기안·조사 기록. 추가만 한다.\n",
};

export const FRONTMATTER_TEMPLATE = `---
id: <레포 안에서 유일. 예: ADR-0001, DEC-0001, spec.auth-token>
type: <spec | adr | decision | history>
status: <draft | accepted | superseded | deprecated>
owner: <책임 역할 또는 팀>
supersedes: []
---

<!--
oh-my-ai knowledge 머리말 템플릿 (RPL-295).
- id 가 있는 문서만 knowledge-manifest.json 에 들어간다. adr/·decisions/·history/ 의 문서는 id 가 없으면 파일명에서 추론한다.
- 기존 키도 그대로 읽는다: adr_id·decision_id·document_id → id, document_status·lifecycle_status → status, artifact_type → type.
- superseded_by 는 적지 않는다. 목록 생성 때 supersedes 로부터 계산한다.
- 목록 갱신: ohmyai knowledge manifest <docs-repo> --apply / 검사: ohmyai knowledge check <docs-repo>
-->
`;

const README_FIRST_LINE = /^이 레포는 .+의 정본 spec이다\.?$/;

// 경로 스냅샷에서 기록 칸 폴더를 찾는다. 루트 바로 아래를 먼저 보고, 없으면 docs/ 아래를 본다(lstat 기준: 심볼릭 링크는 폴더가 아니다).
function findDir(kinds, name) {
  for (const b of ["", "docs"]) {
    const rel = b ? `${b}/${name}` : name;
    if (kinds[rel] === "dir") return rel;
  }
  return null;
}

function findFile(kinds, name) {
  for (const b of ["", "docs"]) {
    const rel = b ? `${b}/${name}` : name;
    if (kinds[rel] === "file") return rel;
  }
  return null;
}

// 반환 형식은 분리 전 planInit 과 같다: { root, actions: [{kind: create|exists|manual, path, note, content?}], errors, warnings, coverage? }
export function planInitFromSnapshot(snapshot) {
  const { root, label, repoName, kinds, source } = snapshot;
  const actions = [];
  if (kinds["."] !== "dir") return { root, actions, errors: [`not a directory: ${label}`], warnings: [] };
  const base = kinds["docs"] === "dir" ? "docs" : "";
  const at = name => (base ? `${base}/${name}` : name);

  actions.push({ kind: "exists", path: ".", note: "정본: 현재 위치 유지 (이동하지 않음)" });
  for (const slot of ["adr", "decisions", "history"]) {
    const dir = findDir(kinds, slot);
    if (dir) {
      actions.push({ kind: "exists", path: `${dir}/`, note: `${slot} 칸: 기존 폴더 사용` });
      continue;
    }
    if (slot === "decisions") {
      const log = findFile(kinds, "decision-log.md");
      if (log) {
        actions.push({ kind: "exists", path: log, note: "decisions 칸: 기존 decision-log.md 사용" });
        continue;
      }
    }
    actions.push({ kind: "create", path: `${at(slot)}/README.md`, note: `${slot} 칸 신설`, content: SLOT_README[slot] });
  }

  // README 존재는 어떤 lstat 종류든 있으면 있는 것으로 본다(분리 전 safeLstat truthy 판정과 같다).
  if (kinds["README.md"] === undefined) {
    actions.push({
      kind: "create",
      path: "README.md",
      note: "README 첫 줄 안내",
      content: `이 레포는 ${repoName}의 정본 spec이다.\n\n# ${repoName}\n\n문서 머리말 형식: \`${TEMPLATE_FILE}\`. 문서 목록: \`${MANIFEST_FILE}\`.\n`,
    });
  } else {
    // 맨 앞 YAML 머리말을 건너뛴 뒤 첫 비어 있지 않은 줄로 판단한다(RPL-306). 맞지 않아도 덮어쓰지 않고 manual 로만 남긴다.
    const first = bodyAfterFrontmatter(source.readFile("README.md")).find(l => l.trim()) ?? "";
    if (README_FIRST_LINE.test(first.trim())) actions.push({ kind: "exists", path: "README.md", note: "README 첫 줄 안내 있음" });
    else actions.push({ kind: "manual", path: "README.md", note: `첫 줄에 "이 레포는 <제품>의 정본 spec이다." 추가 필요 (덮어쓰지 않음)` });
  }

  if (kinds[TEMPLATE_FILE] !== undefined) actions.push({ kind: "exists", path: TEMPLATE_FILE, note: "머리말 템플릿 있음" });
  else actions.push({ kind: "create", path: TEMPLATE_FILE, note: "머리말 템플릿", content: FRONTMATTER_TEMPLATE });

  const built = buildManifestFromSource(source);
  if (kinds[MANIFEST_FILE] !== undefined) {
    actions.push({ kind: "exists", path: MANIFEST_FILE, note: "문서 목록 있음 (갱신은 knowledge manifest --apply)" });
  } else if (built.errors.length > 0) {
    actions.push({ kind: "manual", path: MANIFEST_FILE, note: `구조 오류 ${built.errors.length}건으로 목록 생성 보류 (knowledge check 참고)` });
  } else {
    actions.push({ kind: "create", path: MANIFEST_FILE, note: `문서 목록 (${built.manifest.documents.length}건)`, content: serializeManifest(built.manifest) });
  }
  return { root, actions, errors: [], warnings: built.warnings, coverage: built.coverage };
}

// RPL-506 F1: 매니페스트 구조 검사 결과만 따로 낸다. planInitFromSnapshot 출력은 바꾸지 않는다(골든 테스트가 전체 출력을 비교한다).
// 중복 id 같은 구조 오류는 planInitFromSnapshot에서 manual 메모로만 남으므로, 응답 계약은 이 결과로 검증 상태를 정한다.
export function manifestCheckFromSnapshot(snapshot) {
  const built = buildManifestFromSource(snapshot.source);
  return { errors: built.errors.slice(), warnings: built.warnings.slice() };
}
