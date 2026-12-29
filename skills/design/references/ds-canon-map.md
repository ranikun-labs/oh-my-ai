# DS 정본 지도 (internal 프로필)

상태: 내부 검증용. 정본은 `ranikun-labs/design-system`(private)이 소유한다. 이 표는 경로만 가리키며 토큰 값·규칙 문장을 복사하지 않는다. 읽기 전에 SKILL.md §1처럼 정본 HEAD 전체 SHA를 확인해 기록한다. 시작점은 정본의 `AI_START_HERE.md` 읽는 순서다.

| 관심사 | 정본 경로 | 언제 읽나 | 하지 말 것 |
|---|---|---|---|
| 화면 기본 구성(인증·폼 절) | `docs/rules/screen-patterns.md` (`{#auth}`, `{#form}`) | 제작 전, 화면 유형이 인증·폼일 때 | 절 전체를 요청문에 옮겨 적지 않는다. 실행기가 고른 절만 전달된다 |
| Foundation(값·계층) | `tokens/*.tokens.json`, `docs/02-foundation.md`, `docs/04-guidelines.md`, `docs/05-specs.md` | 새 색·간격·글자·반경이 필요해 보일 때, 컴포넌트 명세를 확인할 때 | 값을 이 Skill이나 제품 문서에 옮겨 적기. 새 값 임의 생성 |
| Theme(제품별 값) | `themes/theme-contract.md`, `themes/theme.<product>.<mode>.css`(`scripts/theme-gen.mjs`로 생성), `packages/react-ui/theme-bridge.css`. 적용 선택자는 `[data-product][data-mode]` | 제품 화면의 색·반경·밀도를 쓸 때 | 생성된 CSS 손편집. 제품 Theme 값을 컴포넌트에 하드코딩. `pilots/devai-candidate`를 정본으로 취급(후보일 뿐) |
| 제품별 방향(분위기·정보 밀도·공간 리듬·글자 위계·배치) | 제품이 정할 수 있는 범위 `docs/11-integration-architecture.md` §1.3. 글자 위계 `docs/02-foundation.md` §6·§10.1, 리듬 §10.3, 화면 유형별 출발점 §10.5. 구성 패턴 `docs/rules/responsive-layout.md` §1.1, 두 칸 `docs/rules/wide-layout.md`. 제품 프로필 칸은 `docs/rules/motion.md` §1.13 끝의 링크(비규범) | 새 제품·새 화면의 분위기와 배치를 정할 때 | 한 제품의 결정이나 시안의 숫자를 공통 규칙으로 쓰기. 출발점 표를 정답으로 쓰기 |
| 강약과 브랜드 표현 강도 | `docs/02-foundation.md` §10.3의 "평면적으로 보일 때: 강약 고르기", `docs/rules/decoration.md` §1.3 "화면 목적별 브랜드 표현 강도". 확인한 정본에 절이 없으면 `UNKNOWN(정본 미포함)` | 새 화면을 만들 때, 기존 화면이 평면적으로 보일 때, 시안을 승인받기 전 | 절의 내용을 기억이나 시안에서 채우기. 기본 권장을 필수로 올리거나 개수·px만으로 위반 판정하기. 시안 승인을 규칙 변경 승인으로 쓰기 |
| React UI | `packages/react-ui/README.md`, `PUBLISHING.md`, `CHANGELOG.md`. 패키지 `@ranikun-labs/react-ui`(private GitHub Packages, ESM 전용) | 화면을 구현하기 전. 제품이 이 패키지에 의존하는지 확인한 뒤 | 같은 역할의 로컬 사본 새로 만들기. 설치·게시 가능 여부를 추측으로 단정(확인 못 하면 `UNKNOWN`) |
| Content System | `docs/11-integration-architecture.md`(결정 CT1~CT6), `docs/rules/` | 용어·다국어·문구 검사 범위를 정할 때 | 새 `docs/content/` 규범 만들기. 제품 용어집을 DS에 복사(용어집은 제품 소유) |
| UX Writing | `docs/rules/ux-writing.md`, `docs/04-guidelines.md`. Skill 쪽 `references/ux-writing.md` | 화면 문구·카피 작업 | 규칙 문장 복사. 취향 지적을 필수로 올리기 |
| QA | `docs/06-qa-checklist.md`, `docs/rules/README.md`(등급·검증 방법) | 검수 모드, 제작 후 확인 | 항목 ID 없이 판정. 근거 없이 PASS |
| 사례 | `docs/cases/README.md`(규범 아님) | 같은 주제 사례 조회 | 사례를 규칙으로 인용 |

## 제작 전 연결 확인 (internal)

1. 제품 `package.json`에 `@ranikun-labs/react-ui` 의존이 있는지, Theme CSS를 import하는지 확인한다.
2. 있으면 export된 컴포넌트와 Theme 변수를 먼저 쓴다. 없는 역할만 로컬로 만들고 이유를 기록한다.
3. 제품의 AI 지침이 DS와 다르면(예: 패키지가 없다고 적힘) `CONFLICTED`로 보고한다. 제품 지침을 따르고, 제품 담당이 고칠 때까지 조용히 덮어쓰지 않는다.
4. Skill 파일이 있다는 것과 런타임이 실제로 읽었다는 것은 다르다. 적용 여부는 작업 기록에 관찰한 근거로만 적는다.
