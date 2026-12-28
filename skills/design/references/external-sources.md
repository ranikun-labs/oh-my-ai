# 외부 디자인 자료의 출처와 라이선스

이 파일은 실행 때 AI에 넣는 자료가 아니다. 출처와 라이선스를 사람이 확인하기 위한 기록이다.

## 결론

- 외부 스킬을 통째로 설치하거나 원문을 복사한 것은 없다. 외부 방법은 우리 말로 다시 써서 규칙에 넣었다.
- 외부 방법에서 온 규칙은 4개다. 규칙 1·5·6은 oh-my-ai 디자인 실행기에, deslop-ui 규칙은 design-system 저장소 `docs/rules/motion.md` §1.11에 들어갔다.
- 규칙 2·3·4는 비교 시험 대기 상태이며 아직 반영하지 않았다.
- 이 기록은 원본 자료를 다시 받아 확인한 날(2026-12-28) 기준이다. 라이선스 해석은 법률 판단이 아니다.

## 원본별 기록

| 원본 (저장소, 확인한 커밋) | 저작권자 | 라이선스와 확인한 파일 | 반영된 방법과 위치 | 반영하지 않은 것 |
|---|---|---|---|---|
| [pbakaus/impeccable](https://github.com/pbakaus/impeccable), `a80f0468` | UNKNOWN (LICENSE 원문에 이름 없음, NOTICE 파일 없음: 404) | Apache License 2.0. `LICENSE` 확인. README에 frontend-design 계열에서 출발했다는 문장이 있으나 그 원본의 라이선스는 확인하지 않음 | 규칙 1: 지킬 것 전달과 고침별 판정 (`scripts/design-agent/prompts.mjs`의 지킬 것 블록) | 규칙 2·4는 비교 시험 대기. 세부 문서별 고지는 확인하지 않음 |
| [emilkowalski/skills](https://github.com/emilkowalski/skills), `82d613b2` | Emil Kowalski | MIT. `LICENSE` 확인 | 규칙 1의 보조 근거. 규칙 6: 나쁜 값으로 다시 재기 (`scripts/design-agent/content.mjs`의 dataFields 칸, `measure.mjs`의 긴 값·빈 값 화면) | 없음 (규칙 6의 측정기 자체는 우리 기존 구현이며 외부에서 가져오지 않음) |
| [jakubkrehel/make-interfaces-feel-better](https://github.com/jakubkrehel/make-interfaces-feel-better), `9aa32c09` | Jakub Krehel | MIT. `LICENSE` 확인 | 규칙 5: 짧은 한국어 제목 줄 고르기 (`scripts/design-agent/prompts.mjs`의 TITLE_RULES) | 없음 |
| [heydamir/unslop](https://github.com/heydamir/unslop), `7b01aa91` | Damir Sokolovsky | CC BY 4.0. `LICENSE` 확인. README도 같은 라이선스와 저작자 표시를 요구함 | 규칙 5의 보조 근거. 규칙 4(제품다운 요소 고르기)는 비교 시험 대기 | 규칙 4 미반영 |
| [leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill), `033b4aa6` | Leonxlnx | MIT. `LICENSE` 확인. README에 사진·글꼴은 별도 라이선스라는 문장이 있음(해당 파일은 확인하지 않음) | 없음 | 규칙 2(먼저 볼 것 하나를 뚜렷하게), 규칙 3(제목만 읽어도 이어지게)은 비교 시험 대기. 사진·글꼴 자산은 가져오지 않음 |
| [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills), `18e8440f` | UNKNOWN (LICENSE 파일 없음: 404). README 맨 아래 License 항목에 "MIT"라고만 적혀 있음 | MIT(README 표기만 확인, 라이선스 원문 파일은 없음) | 규칙 6의 근거 중 하나 | 웹 디자인 지침 파일의 세부 문장은 가져오지 않음 |
| [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill), `6ee57c6a` | Next Level Builder (2024) | MIT. `LICENSE` 확인 | 없음 | 규칙 3(제목만 읽어도 이어지게)은 비교 시험 대기 |
| [gwevans/skills](https://github.com/gwevans/skills), `cf18a312` (`skills/deslop-ui/SKILL.md`) | 저작권 표기 없음 (저장소 소유 계정만 확인) | 허가 표시 없음. `LICENSE` 파일 404. README와 SKILL.md 머리말에 라이선스 문구 없음 | design-system 저장소 `docs/rules/motion.md` §1.11 (불러오는 화면을 실제 배치에 맞춤). 이 규칙은 시험 뒤 승인으로 들어간 규칙이다 | 전체 40개 규칙 중 나머지는 전부 보류. 원문은 복사하지 않음 |

## 출처 표시 문장

- 규칙 4·5의 일부 방법은 unslop(저자 Damir Sokolovsky, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), 원본: https://github.com/heydamir/unslop)을 참고해 우리 말로 다시 썼다. 원문은 옮기지 않았다.
- deslop-ui(https://github.com/gwevans/skills)는 허가 표시가 없어 라이선스를 확인하지 못했다. 원문을 복사하지 않았고, 허가를 확인하기 전에는 원문을 복사하지 않는다.

## 원문을 옮긴 흔적 확인

- 확인 범위: `skills/design/**`와 `scripts/design-agent/*.mjs`에서 deslop-ui 원문(`SKILL.md`) 대표 문구 11개(예: "zero-padded", "eyebrow", "Show each fact once", "Buttons name the exact action")를 검색했다. 0건이다.
- 검색 결과 1건은 우리 Skill 설명문이며 외부 원문과 무관하다.
- 다른 원본(impeccable, taste, emil, MIFB, unslop, Vercel, ui-ux-pro-max)의 `SKILL.md` 원문은 이번에 받지 않았다. 원문 대조는 NOT_RUN이다.
- design-system 저장소의 `docs/rules/motion.md`는 이 worktree에 없어 문장 대조를 하지 못했다. NOT_RUN.

## 확인하지 못한 것 (UNKNOWN)

- impeccable NOTICE 파일: 해당 커밋에 없음(404). 다른 고지 파일이 있는지는 확인하지 못함.
- vercel-labs/agent-skills 저작권자: LICENSE 파일이 없어 확인하지 못함.
- deslop-ui 라이선스: 확인되지 않음. 표시 의무가 법적으로 있는지는 판단하지 않는다.
