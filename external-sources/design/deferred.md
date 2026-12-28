# 보류한 외부 원문 9개 기록

이 기록은 원문 보관 PR에서 뺀 9개 파일의 목록이다. 뺀 이유는 아래 표에 적었다.
사용처가 정해지지 않았거나, 우리 기준과 충돌하거나, 다른 원문과 중복되는 파일만 뺐다. 원문 내용은 버리지 않았고, 복구 가능한 위치(고정 커밋 URL)를 적어 두었다.

## 제외 사유 구분
- 사용처 미정: 요청문에 넣는 단계가 아직 없다.
- 기존 기준과 충돌: 우리 디자인 정본 또는 평가 형식과 값이나 규칙이 다르다.
- 중복: 다른 원문이나 우리 규칙이 같은 내용을 이미 맡고 있다.
(한 파일에 둘 이상 해당할 수 있다.)

## 파일 목록

| 파일 (출처/원래 경로) | 원본 URL (고정 커밋) | 고정 버전 | sha256 | 줄 | 글자 | 라이선스 | 제외 사유 | 근거 |
|---|---|---|---|---|---|---|---|---|
| `impeccable/skill/reference/harden.md` | https://raw.githubusercontent.com/pbakaus/impeccable/a80f04681feabc9dc5da8b0658a6abe35dc14d3d/skill/reference/harden.md | a80f04681feabc9dc5da8b0658a6abe35dc14d3d | 563b741443912fe55de72d12b80f687b4a1e588ad074d2a22cc63bf99ebeffc9 | 372 | 11314 | Apache-2.0 | 일부 충돌, 일부 중복, 나머지는 사용처 미정 | 움직임 표현 일부가 우리 움직임 정본과 다르다. 폼 검증만 웹 디자인 지침의 폼 절과 겹친다. 나머지 내용은 겹친다는 근거를 찾지 못했다 |
| `impeccable/skill/agents/impeccable-finish-reviewer.md` | https://raw.githubusercontent.com/pbakaus/impeccable/a80f04681feabc9dc5da8b0658a6abe35dc14d3d/skill/agents/impeccable-finish-reviewer.md | a80f04681feabc9dc5da8b0658a6abe35dc14d3d | 04d689e4e70ad613d6192586461cadc90b2543a1a94e8d6f5f2a77e7701c4808 | 49 | 16666 | Apache-2.0 | 기존 기준과 충돌 | 처분 용어와 재촬영 출력 형식이 우리 평가 형식과 충돌한다 |
| `unslop/skills/unslop/references/signs.md` | https://raw.githubusercontent.com/heydamir/unslop/7b01aa91a3f0074dadc00d6d4b3d098ab12dcbfd/skills/unslop/references/signs.md | 7b01aa91a3f0074dadc00d6d4b3d098ab12dcbfd | ed051b2ed17758145ff5563a3b20fbc9203380f882130b1f25bf6c2e22b69120 | 122 | 8488 | CC BY 4.0 | 사용처 미정 | 검수용 자료로만 쓰며, 요청문에 넣는 단계가 아직 없다 |
| `make-interfaces-feel-better/skills/make-interfaces-feel-better/SKILL.md` | https://raw.githubusercontent.com/jakubkrehel/make-interfaces-feel-better/9aa32c09fcc396e1bbcab01ab43eb25a7434f12d/skills/make-interfaces-feel-better/SKILL.md | 9aa32c09fcc396e1bbcab01ab43eb25a7434f12d | 1cbabbffea98c7577c89ec51be540cb0b29b3c5ff350a213d3a735b788a2ae23 | 75 | 4470 | MIT | 중복 | 원문의 목차 역할(라우터)이다. 개별 절은 표면, 타이포그래피, 아이콘, 피드백 파일로 직접 전달하므로 목차가 필요 없다 |
| `make-interfaces-feel-better/skills/make-interfaces-feel-better/animations.md` | https://raw.githubusercontent.com/jakubkrehel/make-interfaces-feel-better/9aa32c09fcc396e1bbcab01ab43eb25a7434f12d/skills/make-interfaces-feel-better/animations.md | 9aa32c09fcc396e1bbcab01ab43eb25a7434f12d | 6db12a3670b3f57febff4b9d9d1af4d131b0c094f6bcb69bd27c257aa7e20b75 | 130 | 5802 | MIT | 기존 기준과 충돌 | 우리 움직임 정본과 충돌한다. 닫힌 패널의 초점과 손가락 누름 고착은 원문에만 있고 우리 정본에 없어 빠짐으로 기록한다 |
| `make-interfaces-feel-better/skills/make-interfaces-feel-better/interactions.md` | https://raw.githubusercontent.com/jakubkrehel/make-interfaces-feel-better/9aa32c09fcc396e1bbcab01ab43eb25a7434f12d/skills/make-interfaces-feel-better/interactions.md | 9aa32c09fcc396e1bbcab01ab43eb25a7434f12d | a7cdaf1af28ebcbc93bab7b01a9cc808b8f380a8fa17cfd0c223d45318f92088 | 75 | 3821 | MIT | 사용처 미정 | 파일 전체는 움직임 정본과 충돌하지 않는다. 누르는 영역, 장식층 클릭 통과, 툴팁 묶음을 담고 있어 사용처를 정한 뒤 검토한다 |
| `emil-skills/skills/break-ui/SKILL.md` | https://raw.githubusercontent.com/emilkowalski/skills/82d613b20ae1ef6e8c1951232d8f8edabf784f95/skills/break-ui/SKILL.md | 82d613b20ae1ef6e8c1951232d8f8edabf784f95 | 350dec2a6b65dfa36d247e2d7091cb8a9fd121254b0a9a6f11f54c04f3de0683 | 181 | 14653 | MIT | 사용처 미정 | 나쁜 값으로 다시 재는 작성 단계가 아직 연결되지 않았다 |
| `emil-skills/skills/break-ui/CATALOG.md` | https://raw.githubusercontent.com/emilkowalski/skills/82d613b20ae1ef6e8c1951232d8f8edabf784f95/skills/break-ui/CATALOG.md | 82d613b20ae1ef6e8c1951232d8f8edabf784f95 | c1781f8966a05438e8923b589db5818fe78686ac9f6a01cda470466394da17bf | 135 | 8207 | MIT | 사용처 미정 | 나쁜 값으로 다시 재는 작성 단계가 아직 연결되지 않았다 |
| `ui-ux-pro-max-skill/.claude/skills/ui-ux-pro-max/references/quick-reference.md` | https://raw.githubusercontent.com/nextlevelbuilder/ui-ux-pro-max-skill/6ee57c6a2942d0ab868b022229f5a20c306e9f9a/.claude/skills/ui-ux-pro-max/references/quick-reference.md | 6ee57c6a2942d0ab868b022229f5a20c306e9f9a | 96abf9945ed3f0b14a304d45a4d0a1453cce37f8130977caad0940415167eb3c | 288 | 27915 | MIT | 일부 충돌, 일부 중복, 나머지는 사용처 미정 | 201행의 오류 요약이 우리 기준과 충돌한다. 나머지 행의 중복 여부는 줄별로 대조하지 않았다. 10개 분야 288행이며 사용처는 정하지 않았다 |

## 파일별 제외로 잃는 역량
- `harden.md`: 긴 값, 빈 값, 번역 길이, 동시 실행, 끊긴 손동작, 고대비처럼 실패하기 쉬운 입력을 점검하는 절차.
- `impeccable-finish-reviewer.md`: 재촬영 뒤 고침별 처분을 기록하는 출력 형식.
- `signs.md`: AI 티가 나는 신호를 한 줄씩 점검하는 검수 목록.
- `SKILL.md`(Jakub): 원문의 목차 역할. 잃는 것은 목차뿐이며 개별 절은 이미 따로 전달된다.
- `animations.md`: 닫힌 패널이 키보드 초점을 받는 문제와 손가락 누름 고착 처리.
- `interactions.md`: 누르는 영역 확장, 장식층 클릭 통과, 툴팁 묶음 같은 상호작용 규칙.
- `break-ui/SKILL.md`: 빈 값·아주 긴 값·숫자 변형으로 다시 재는 작성 절차.
- `break-ui/CATALOG.md`: break-ui가 쓰는 나쁜 값 사례 목록.
- `quick-reference.md`: 10개 분야 빠른 참조. 줄별 대조를 하지 않아 어떤 행이 빠지는지 확정하지 못한다.

## 손실 위험
- 원본 저장소가 삭제되거나 옮겨지면 위 URL이 끊긴다. 이 경우 이 저장소에 남은 기록으로는 원문을 되찾을 수 없다.
- 복구 경로는 위 고정 커밋 URL 하나다. 이 저장소의 커밋 번호는 병합 방식에 따라 바뀌므로 복구 경로로 쓰지 않는다.

## 라이선스 제약
- Impeccable: Apache-2.0. 복구할 때 `LICENSE`와 `NOTICE.md`를 함께 둔다.
- Unslop: CC BY 4.0. 저작자 표시가 필요하다(고지 D2). 복구할 때 `LICENSE`를 함께 둔다.
- Make Interfaces Feel Better, Emil, UI/UX Pro Max: MIT. 저작권 고지와 `LICENSE`를 함께 둔다.

## 복구 절차
1. 사용 단계를 정한다. 어느 요청 유형에 어떤 조건으로 넣을지 설계 문서에 적는다.
2. 라이선스를 다시 확인한다. 원본 저장소의 `LICENSE`가 기록과 같은지 본다.
3. 위 고정 커밋 URL에서 받아 sha256을 대조한다. 전체 값이 맞아야 한다.
4. `manifest.json`의 `files`에 넣고, 제외 기록에서 뺀다. 이 기록에서도 해당 항목을 지운다.
5. 별도 PR로 올리고 독립 검수를 받는다. 복구는 자동 도구로 하지 않는다.
