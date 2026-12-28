# 원문과 우리 정본의 충돌 기록

원문은 고치지 않는다. 아래는 원문 위치, 우리 규칙, 쓰는 쪽, 이유를 적은 것이다.
이 기록에 있는 원문 부분은 전달할 때 빼거나, 우리 정본 값으로 바꿔 쓴다.
이 기록에 없는 충돌은 해당 파일의 제외 기록(`deferred.md`)에 있다.

## unslop
- `skills/unslop/SKILL.md` 23~29행: 장식 규칙이 우리 장식 정본과 충돌한다. 쓰는 쪽: 우리 정본. 이유: 장식은 지정한 화면에서만 쓴다는 우리 기준이 맞다.

## emil-skills
- `skills/emil-design-eng/SKILL.md` 85~125행: 이징과 시간 값이 우리 움직임 정본과 충돌한다. 쓰는 쪽: 우리 정본의 시간과 이징 값. 이유: 움직임 값은 정본에서만 정한다.

## make-interfaces-feel-better
- `skills/make-interfaces-feel-better/surfaces.md` 72행부터("Shadows for Elevation"): 카드를 그림자 링과 떠오름으로 나타내는 레시피가 우리 기준과 충돌한다. 쓰는 쪽: 우리 정본. 이유: 카드에는 테두리·그림자를 두지 않고(design-system `docs/02-foundation.md` 52행), 그림자는 오버레이에만 쓴다(`docs/02-foundation.md` 55행, `docs/rules/motion.md` 그림자 행).

## ui-ux-pro-max-skill
- `src/ui-ux-pro-max/data/ux-guidelines.csv` 141행(항목 번호 140, "Undo for Reversible Actions"): 일상 확인 대화상자 대신 되돌리기를 권한다. 쓰는 쪽: 우리 정본. 이유: 확인이 필요한 파괴 행동은 제품 계약의 확인 대화상자를 쓴다.

## deslop-ui
- `skills/deslop-ui/SKILL.md` 73~74행: 외부 디자인 도구(Paper·Figma·Subframe)와 디자인 MCP 호출을 지시한다. 쓰는 쪽: 우리 정본과 Owner 승인 경계. 이유: 원문 속 도구 호출은 실행하지 않는다.
- `skills/deslop-ui/SKILL.md` 10행: 프로젝트 디자인 규칙이 충돌하면 프로젝트 규칙을 따른다고 적었다. 쓰는 쪽: 우리 정본. 나머지 규칙은 우리 정본과 항목별로 대조하지 않았다.
- `skills/deslop-ui/SKILL.md` 56~58행 아래 "Consistency" 절의 "모든 형제 화면에 적용"과 "Process" 절의 "더 지우기"는 요청 범위 밖 변경을 지시한다. 쓰는 쪽: 요청 범위. 이유: 원문 지시는 실행하지 않는다.
