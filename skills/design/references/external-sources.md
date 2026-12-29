# 외부 디자인 자료의 출처와 라이선스

이 파일은 실행 때 AI에 넣는 자료가 아니다. 출처와 라이선스를 사람이 확인하기 위한 기록이다.

## 현재 상태 (2026-12-28)

- 원문 보관: 실제 사용 단계가 설계된 원문 18개 파일을 `external-sources/design/`에 바이트 그대로 보관했다. 사용 단계가 없는 9개는 보관하지 않고 `external-sources/design/deferred.md`에 파일명, 고정 URL, sha256, 제외 사유를 기록했다. 목록과 해시는 `external-sources/design/manifest.json`에 있다. 상태는 "보관만, 실행에 연결 안 됨"이다. deslop-ui 원문 SKILL.md 1개는 보관만 하며 사용 단계는 설계하지 않았다. 보관 원문은 합계 19개다.
- 경로: `external-sources/design/<출처>/<원래 경로>`로 보관했다. 파일 이름은 `SKILL.md`를 포함해 그대로 두며, 스킬 탐색 폴더(`skills/`, `.claude/skills/`) 밖이라 색인되지 않고 링크도 없다.
- 실행에 들어가는 것은 우리 한국어 요약(`craft.md` 등)뿐이다. 보관한 원문은 아직 Design Agent 요청문에 들어가지 않는다.
- 9종 상태:
  - Impeccable: 원문 보관(Apache 2.0, NOTICE.md 포함). 우리 요약에 일부 반영.
  - Unslop: 원문 보관(CC BY 4.0, 저작자 표시). 우리 요약에 일부 반영.
  - Jakub(make-interfaces-feel-better): 원문 보관(MIT). 우리 요약에 일부 반영.
  - Taste: 원문 보관(MIT). 우리 요약은 제작 지침에 일부 반영되어 있고, 효과 비교 시험은 대기 중이다.
  - Emil: 원문 보관(MIT). 우리 요약에 일부 반영.
  - Vercel(web-interface-guidelines command.md): 원문 보관(정본 434b7f9 raw 주소의 sha256 일치, 같은 커밋 LICENSE 확인). 우리 요약에 일부 반영.
  - UI/UX Pro Max: 원문 보관(입력 폼·피드백 관련 CSV 1개, MIT). 참고 문서 1개는 보류.
  - deslop-ui: 원문 보관(MIT, 고정 버전 0215c2b, SKILL.md 1개와 LICENSE). 전달은 꺼짐, 선택 대상 아님. 옛 버전 cf18a312는 허가 표시가 없어 보관하지 않았다.
  - UIZZE: 보류(UNKNOWN). 원문을 확인하지 못해 복사하지 않았다. 고정된 버전과 주소를 확인하지 못해 manifest에도 항목을 두지 않았다.
- 작업별 원문 선택과 요청문 주입은 구현되어 있다. 기본값은 꺼짐이며, 화면 설정 externalGuidance.enabled가 true일 때만 켜진다.

## 결론

- 외부 스킬을 통째로 설치한 것은 없다.
- 대조한 범위(아래 "원문 대조 방법")에서 외부 원문 문장을 그대로 옮긴 흔적은 찾지 못했다. 겹친 것은 표준 주소 2건과 코드 토큰 2건뿐이다.
- 반영한 방법은 네 가지다. 이 저장소에는 세 가지(짧은 한국어 제목 줄 고르기, 지킬 것 전달, 나쁜 값으로 다시 재기)가 있고, 불러오는 화면 규칙은 design-system 저장소 `docs/rules/motion.md` §1.11에 있다.
- 네 방법 모두 원문 문단을 직접 읽어 비교했다. 어느 것도 원문 문장의 직역이 아니다. 같은 아이디어를 우리 말로 다시 썼다.
- "나쁜 값으로 다시 재기"는 원문에도 같은 방법이 있다(emilkowalski/skills `break-ui`, Vercel의 웹 인터페이스 지침, impeccable `harden.md`). 다만 어느 글을 보고 우리 규칙을 만들었는지는 증명되지 않는다.
- 고침별 판정(해결·일부·미해결)은 같은 방법이 원문에 있다(impeccable `.claude/skills/impeccable/reference/degraded/finish-reviewer.md` 36~38행 "Verdict Pass": 고침마다 resolved·partial·unresolved로 판정). 같은 38행의 "고친 뒤 새로 나빠진 것을 최대 3개 적기"와 "미해결·일부가 남으면 완료로 하지 않기"도 우리 재평가와 겹치는 방법이다. 우리 문장과 코드로 다시 썼다. 어느 글을 보고 만들었는지는 증명되지 않는다.
- 우리가 만든 설계는 어느 판을 쓸지 고르기(`scripts/design-agent/workflow.mjs`의 `chooseVersion`)다. 확인한 범위: impeccable `.claude/skills` 아래 마크다운을 검색했고, 다른 원본은 같은 선택 규칙이 있는지 찾아보지 않았다.
- 먼저 볼 것 하나를 뚜렷하게, 제목만 읽어도 이어지게, 제품다운 요소 고르기는 비교 시험 대기 중이다. 이 세 가지는 위 목록의 "반영"에 넣지 않는다.
- 이 기록은 2026-12-28에 확인한 고정 커밋 기준이다. 라이선스 해석은 법률 판단이 아니다.

## 원문 대조 방법

- 1차: 8개 원본의 고정 커밋에 있는 마크다운 파일 1,802개 전체(숨김 폴더 포함), design-system `docs/rules/motion.md`(`origin/main` 3718cb5a)에서 영어 단어 연속 6개 이상이 같은 구간을 기계로 찾았다. 우리 쪽은 `skills/design/**`, `scripts/design-agent/*.mjs`, `motion.md`다. 결과는 표준 주소 2건과 코드 토큰 2건이다.
- 2차: 반영한 네 방법은 원문 해당 줄을 직접 열어 비교했다. 아래 표의 줄 번호가 그 위치다.
- 한계: 한국어 문장끼리는 기계로 비교하지 않았다.

## 원본별 기록

| 원본 (저장소, 확인한 고정 커밋) | 저작권자 | 라이선스와 확인한 파일 | 우리에게 반영된 것과 위치 | 반영하지 않은 것 |
|---|---|---|---|---|
| [pbakaus/impeccable](https://github.com/pbakaus/impeccable), `a80f04681feabc9dc5da8b0658a6abe35dc14d3d` | Paul Bakaus (`LICENSE` 179행 "Copyright 2025 Paul Bakaus") | Apache License 2.0 (`LICENSE`). 고지 파일 `NOTICE.md`: 플랫폼 디자인 스킬(MIT, ehmo), 브라우저 확장의 글꼴(SIL OFL 1.1), 자동 동의 규칙(MPL-2.0, DuckDuckGo). 보관 원문: `external-sources/design/impeccable/`(5개와 고지 파일 NOTICE.md). 우리 요약은 이 원문과 별도로 쓴다 | 지킬 것 전달: 원문 `.claude/skills/impeccable/reference/degraded/finish-reviewer.md` 34행 `keep`("naming what must not be diluted while fixing")이 우리 방법에 가장 가깝고, `skill/reference/quieter.md` 28~29행("What's working?", "Preserve what matters")과도 같은 아이디어다. 우리 문장으로 다시 씀 (`scripts/design-agent/prompts.mjs` 지킬 것 블록). 고침별 판정(해결·일부·미해결)은 같은 방법이 원문에 있다(impeccable `.claude/skills/impeccable/reference/degraded/finish-reviewer.md` 36~38행 "Verdict Pass": 고침마다 resolved·partial·unresolved로 판정). 같은 38행의 "고친 뒤 새로 나빠진 것을 최대 3개 적기"와 "미해결·일부가 남으면 완료로 하지 않기"도 우리 재평가와 겹치는 방법이다. 우리 문장과 코드로 다시 썼다. 어느 글을 보고 만들었는지는 증명되지 않는다. 나쁜 값으로 다시 재기도 원문 `skill/reference/harden.md` 7행과 329행("Test with extreme inputs", "very long, very short, empty")에 같은 방법이 있다 | 먼저 볼 것 하나를 뚜렷하게. 제품다운 요소 고르기 |
| [emilkowalski/skills](https://github.com/emilkowalski/skills), `82d613b20ae1ef6e8c1951232d8f8edabf784f95` | Emil Kowalski | MIT (`LICENSE`) | 나쁜 값으로 다시 재기. 원문 `skills/break-ui/SKILL.md` 66~68행(빈 값·한 개·아주 많은 값)과 127행("Never truncate numbers, amounts, dates")에 같은 방법이 있다. 우리 규칙의 "숫자·금액·날짜는 줄이거나 반올림하거나 말줄임하지 않는다"(`scripts/design-agent/content.mjs`)가 127행과 같은 뜻이다. 우리 문장은 다시 쓴 것이다 | 원문의 나머지 항목(이메일·URL 긴 값 등 목록)은 가져오지 않음 |
| [jakubkrehel/make-interfaces-feel-better](https://github.com/jakubkrehel/make-interfaces-feel-better), `9aa32c09fcc396e1bbcab01ab43eb25a7434f12d` | Jakub Krehel | MIT (`LICENSE`) | 짧은 한국어 제목 줄 고르기. 원문 `skills/make-interfaces-feel-better/typography.md`의 줄바꿈 표(짧은 제목은 `text-wrap: balance`)와 같은 아이디어 (`scripts/design-agent/prompts.mjs` 제목 규칙) | 나머지 타이포그래피 규칙 |
| [heydamir/unslop](https://github.com/heydamir/unslop), `7b01aa91a3f0074dadc00d6d4b3d098ab12dcbfd` | Damir Sokolovsky | CC BY 4.0 (`LICENSE`). README도 같은 라이선스와 저작자 표시를 요구 | 짧은 한국어 제목 줄 고르기. 원문 `skills/unslop/references/cjk.md` 22행(`word-break: keep-all`, `overflow-wrap: anywhere`)과 24행(짧은 제목에 `text-wrap: balance`). 세 방법 모두 우리 제목 규칙에 있다 (`scripts/design-agent/prompts.mjs` 45~46행) | 제품다운 요소 고르기는 비교 시험 대기. 23행(일본어·중국어 줄바꿈)은 반영하지 않음 |
| [vercel-labs/web-interface-guidelines](https://github.com/vercel-labs/web-interface-guidelines), `434b7f91364665f2f733b310ec54809bf8f37937` (글자가 같음을 확인한 다른 사본: vercel-labs/agent-skills `18e8440f8e9eebe072fe1617bf19af957e942a97`. 정본은 `434b7f91`(위 고정 커밋)이다) | Vercel Labs (2025) | MIT (정본 LICENSE, raw 주소에서 직접 확인) | 나쁜 값으로 다시 재기. `skills/web-design-guidelines/references/command.md` 73~76행(긴 내용 처리, 빈 상태 처리, 짧음·보통·아주 긴 입력 예상)은 원본 `vercel-labs/web-interface-guidelines` `434b7f91364665f2f733b310ec54809bf8f37937`의 같은 줄과 글자 단위로 같다. 이 파일의 저작권자는 Vercel Labs(2025, MIT, `LICENSE`)이다 | 웹 디자인 지침의 나머지 문장 |
| [leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill), `033b4aa63209158a6a8dd90c8a20bc2e782efbca` | Leonxlnx | MIT (`LICENSE`). README에 사진·글꼴은 별도 라이선스라는 문장이 있음(해당 파일은 확인하지 않음) | 제작 지침에 일부 반영(위 9종 상태와 같다. 줄 단위 위치는 아직 대조하지 않음) | 먼저 볼 것 하나를 뚜렷하게, 제목만 읽어도 이어지게는 비교 시험 대기. 사진·글꼴 자산은 가져오지 않음 |
| [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill), `6ee57c6a2942d0ab868b022229f5a20c306e9f9a` | Next Level Builder (2024) | MIT (`LICENSE`) | 없음 | 제목만 읽어도 이어지게는 비교 시험 대기 |
| [gwevans/skills](https://github.com/gwevans/skills), `0215c2b578d84263fdcf993e3200d635beeb04e6` (`skills/deslop-ui/SKILL.md`) | Grant Evans (2026, LICENSE) | MIT (`LICENSE`, 고정 버전에서 확인). 옛 버전 `cf18a312`은 허가 표시가 없어 보관하지 않음 | 옛 버전 cf18a312 50행(새 버전 58행)의 뼈대 아이디어를 우리 문장으로 다시 써 §1.11에 반영함. 원문 문장은 인용하지 않음 | 이번 보관으로 새로 채택한 규칙 없음. 원문 속 외부 디자인 도구 호출·더 지우기 지시는 실행하지 않음 |

## 출처 표시 문장

- 짧은 한국어 제목 줄 고르기 규칙은 MIFB(Jakub Krehel, MIT)와 unslop(Damir Sokolovsky, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), 원본: https://github.com/heydamir/unslop)의 방법을 우리 말로 다시 쓴 것이다. 원문은 옮기지 않았다.
- 나쁜 값으로 다시 재기 규칙은 emilkowalski/skills(Emil Kowalski, MIT), Vercel Labs의 웹 인터페이스 지침(MIT), impeccable(Paul Bakaus, Apache 2.0)에 있는 같은 방법을 참고해 우리 말로 다시 쓴 것이다. 어느 글을 보고 만들었는지는 증명되지 않는다. 원문 문장은 옮기지 않았다.
- 지킬 것 전달 규칙은 impeccable(Paul Bakaus, Apache 2.0)의 `finish-reviewer.md` 34행과 `quieter.md` 28~29행의 방법을 참고해 우리 말로 다시 쓴 것이다. 고침별 판정(해결·일부·미해결)은 같은 방법이 원문에 있다(impeccable `.claude/skills/impeccable/reference/degraded/finish-reviewer.md` 36~38행 "Verdict Pass": 고침마다 resolved·partial·unresolved로 판정). 같은 38행의 "고친 뒤 새로 나빠진 것을 최대 3개 적기"와 "미해결·일부가 남으면 완료로 하지 않기"도 우리 재평가와 겹치는 방법이다. 우리 문장과 코드로 다시 썼다. 어느 글을 보고 만들었는지는 증명되지 않는다.
- deslop-ui(https://github.com/gwevans/skills)의 옛 버전 cf18a312는 허가 표시가 없어 보관하지 않았다. 새 MIT 버전 0215c2b의 SKILL.md와 LICENSE만 보관했다. 보관은 자동 로딩·실행·규칙 채택 승인이 아니다.

## 확인하지 못한 것 (UNKNOWN)

- Vercel 저작권자: 정본 LICENSE 기준 `Copyright (c) 2025 Vercel Labs`(raw 주소에서 직접 확인, sha256 6cd1609c…).
- deslop-ui 라이선스: 새 버전 LICENSE(MIT, Copyright (c) 2026 Grant Evans)를 고정 버전에서 확인했다. 법적 해석은 판단하지 않는다.
- 비교 시험 대기 세 방법(먼저 볼 것 하나, 제목만 읽어도 이어짐, 제품다운 요소)의 반영 여부는 시험 뒤 결정한다.
