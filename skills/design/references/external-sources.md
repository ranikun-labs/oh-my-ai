# 외부 디자인 자료의 출처와 라이선스

이 파일은 실행 때 AI에 넣는 자료가 아니다. 출처와 라이선스를 사람이 확인하기 위한 기록이다.

## 결론

- 외부 스킬을 통째로 설치한 것은 없다.
- 대조한 범위(아래 "원문 대조 방법")에서 외부 원문을 옮긴 흔적은 찾지 못했다. 공통으로 나온 것은 표준 주소 2건과 코드 토큰 2건뿐이고, 원문 문장은 없다.
- 반영한 방법 네 가지는 원문 문장을 직역한 것이 아니다. 같은 아이디어를 우리 말로 다시 썼다. 직접 읽어 비교했다.
- 반영한 것은 세 곳이다: 짧은 한국어 제목 줄 고르기, 지킬 것과 고침별 판정, 나쁜 값으로 다시 재기. 불러오는 화면 규칙은 design-system 저장소 `docs/rules/motion.md` §1.11에 있다.
- 나머지 방법(먼저 볼 것 하나를 뚜렷하게, 제목만 읽어도 이어지게, 제품다운 요소 고르기)은 비교 시험 대기 중이며 아직 반영하지 않았다.
- 이 기록은 2026-12-28에 확인한 고정 커밋 기준이다. 라이선스 해석은 법률 판단이 아니다.

## 원문 대조 방법

- 대상: 8개 원본의 고정 커밋에 있는 마크다운 파일 1,802개 전체(숨김 폴더 포함), design-system `docs/rules/motion.md`(`origin/main` 3718cb5a).
- 방법: 영어 단어 연속 6개 이상이 같은 구간을 기계로 찾았다. 우리 쪽은 `skills/design/**`, `scripts/design-agent/*.mjs`, `motion.md`다.
- 결과: 원본 8곳 중 2곳에서 2건씩, 모두 표준 주소(WCAG 지침 링크)와 코드 토큰(`items filter item id` 같은 코드 예)이다. 산문 문장은 없다.
- 한계: 한국어 문장끼리는 기계로 비교하지 않았다. 반영한 네 방법은 원문 해당 문단을 직접 읽어 비교했다.

## 원본별 기록

| 원본 (저장소, 확인한 고정 커밋) | 저작권자 | 라이선스와 확인한 파일 | 우리에게 반영된 것과 위치 | 반영하지 않은 것 |
|---|---|---|---|---|
| [pbakaus/impeccable](https://github.com/pbakaus/impeccable), `a80f04681feabc9dc5da8b0658a6abe35dc14d3d` | UNKNOWN (LICENSE 원문에 이름 없음, NOTICE 파일 없음: 404) | Apache License 2.0 (`LICENSE`) | 지킬 것과 고침별 판정: 고치면서 지킬 것을 전달하고, 결함과 겹치면 결함을 고치는 쪽을 우선한다 (`scripts/design-agent/prompts.mjs`, 지킬 것 블록) | 먼저 볼 것 하나를 뚜렷하게. 제품다운 요소 고르기. 세부 문서별 고지는 확인하지 않음 |
| [emilkowalski/skills](https://github.com/emilkowalski/skills), `82d613b20ae1ef6e8c1951232d8f8edabf784f95` | Emil Kowalski | MIT (`LICENSE`) | 없음. 지킬 것 판정과 나쁜 값 재기에 해당하는 문단을 찾지 못함 (아래 "확인하지 못한 것" 참고) | 없음 |
| [jakubkrehel/make-interfaces-feel-better](https://github.com/jakubkrehel/make-interfaces-feel-better), `9aa32c09fcc396e1bbcab01ab43eb25a7434f12d` | Jakub Krehel | MIT (`LICENSE`) | 짧은 한국어 제목 줄 고르기: 두 줄로 꺾이는 짧은 제목에 줄 균형 맞춤을 쓰되 긴 제목과 본문에는 쓰지 않는다 (`scripts/design-agent/prompts.mjs`, 제목 규칙). 원문 `typography.md`의 줄바꿈 표와 같은 아이디어 | 제목 줄 외 나머지 타이포그래피 규칙 |
| [heydamir/unslop](https://github.com/heydamir/unslop), `7b01aa91a3f0074dadc00d6d4b3d098ab12dcbfd` | Damir Sokolovsky | CC BY 4.0 (`LICENSE`). README도 같은 라이선스와 저작자 표시를 요구 | 짧은 한국어 제목 줄 고르기의 참고 출처 (위 MIFB와 함께). 우리 문장으로 다시 씀 | 제품다운 요소 고르기는 비교 시험 대기 |
| [leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill), `033b4aa63209158a6a8dd90c8a20bc2e782efbca` | Leonxlnx | MIT (`LICENSE`). README에 사진·글꼴은 별도 라이선스라는 문장이 있음(해당 파일은 확인하지 않음) | 없음 | 먼저 볼 것 하나를 뚜렷하게, 제목만 읽어도 이어지게는 비교 시험 대기. 사진·글꼴 자산은 가져오지 않음 |
| [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills), `18e8440f8e9eebe072fe1617bf19af957e942a97` | UNKNOWN (LICENSE 파일 없음: 404). README 맨 아래 License 항목에 "MIT"만 있음 | MIT (README 표기만 확인) | 없음. 나쁜 값으로 다시 재기와 관련된 원문 문단을 찾지 못함 | 웹 디자인 지침의 세부 문장 |
| [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill), `6ee57c6a2942d0ab868b022229f5a20c306e9f9a` | Next Level Builder (2024) | MIT (`LICENSE`) | 없음 | 제목만 읽어도 이어지게는 비교 시험 대기 |
| [gwevans/skills](https://github.com/gwevans/skills), `cf18a3126f4f20687a6a667b62dd0fbf161a2667` (`skills/deslop-ui/SKILL.md`) | 저작권 표기 없음 (저장소 소유 계정만 확인) | 허가 표시 없음. `LICENSE` 파일 404. README와 SKILL.md에 라이선스 문구 없음 | design-system 저장소 `docs/rules/motion.md` §1.11 (불러오는 화면의 배치를 실제 화면과 맞춤). 원문 "one skeleton that matches the final layout"의 아이디어를 우리 문장으로 다시 씀 | 나머지 규칙은 전부 보류. 원문은 복사하지 않음 |

## 출처 표시 문장

- 짧은 한국어 제목 줄 고르기 규칙은 MIFB(Jakub Krehel, MIT)와 unslop(Damir Sokolovsky, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), 원본: https://github.com/heydamir/unslop)의 방법을 우리 말로 다시 쓴 것이다. 원문은 옮기지 않았다.
- deslop-ui(https://github.com/gwevans/skills)는 허가 표시가 없어 라이선스를 확인하지 못했다. 원문을 복사하지 않았고, 허가를 확인하기 전에는 원문을 복사하지 않는다.

## 확인하지 못한 것 (UNKNOWN)

- impeccable NOTICE 파일: 해당 커밋에 없음(404). 다른 고지 파일이 있는지는 확인하지 못함.
- vercel-labs/agent-skills 저작권자: LICENSE 파일이 없어 확인하지 못함.
- "나쁜 값으로 다시 재기"의 원문 출처: emilkowalski/skills와 vercel-labs/agent-skills 어디에서도 긴 값·빈 값을 넣어 보라는 문단을 찾지 못함. 출처 귀속은 UNKNOWN.
- deslop-ui 라이선스: 확인되지 않음. 표시 의무가 법적으로 있는지는 판단하지 않는다.
- 비교 시험 대기 세 방법(먼저 볼 것 하나, 제목만 읽어도 이어짐, 제품다운 요소)의 반영 여부는 시험 뒤 결정한다.
