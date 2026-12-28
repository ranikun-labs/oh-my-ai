# 제3자 구성 요소 고지 (THIRD_PARTY_NOTICES)

이 파일은 oh-my-ai 레포의 `skills/` 아래 외부 출처 후보 스킬 21개의 출처, 라이선스, 저작권 고지를 정리한다. 21개 중 17개는 2026-12-11 조사, 4개(`kubernetes-skill`, `healthcare-emr-patterns`, `healthcare-phi-compliance`, `database-migration`)는 2026-12-28 추가 확인분이다. 뒤쪽 디자인 외부 원문 보관(`external-sources/design/`)의 고지도 포함한다.
이 고지는 저장소 근거로 MIT 표기와 저작권 문구를 확인한 결과다. 21개 전체의 출처와 재배포 권한이 확정됐다는 뜻은 아니다. 21개 모두를 MIT로 확인한 것이 아니다. 출처를 확인하지 못한 스킬 1개(`database-migration`)가 있고, 기여 원문의 라이선스 문구를 확인하지 못한 스킬 2개(`healthcare-emr-patterns`, `healthcare-phi-compliance`)가 있다.

## 확인 기준

- 라이선스: 업스트림 저장소의 LICENSE 원문 (조사일 2026-12-11, 업스트림별 raw LICENSE 파일 확인)
- 출처: 각 `SKILL.md` frontmatter의 `metadata.source`
- 저작권 문구: 업스트림 LICENSE 원문에 적힌 문구를 그대로 옮겼다. 원문에 저작권자 이름이 없으면 이름을 덧붙이지 않았다.
- 업스트림 commit SHA: 2026-12-11 `git ls-remote <저장소> HEAD`로 조회한 기본 브랜치 HEAD다. 이 레포의 스킬을 가져온 시점의 커밋이라는 증명이 아니다. 원본 스킬 경로 단위 커밋은 확인하지 않았다.
- LICENSE 링크: 저장소 루트의 `blob/HEAD/LICENSE` 경로로 구성했다.
- ECC 파생 스킬 중 6개는 업스트림에서 `origin` 을 직접 확인하지 않았고, 레포의 `origin: ECC` 표기를 근거로 기록했다.
- 경로·origin 확인 값은 2026-12-11 업스트림 조사 결과(코디네이터 전달)를 옮긴 것이다.
- 적용 범위: 이 "확인 기준" 절은 1~6번 항목에 적용된다. 2026-12-28 추가 4개(7~9번)의 기준은 "추가 확인 (2026-12-28)" 절을 따른다.

## 요약 (2026-12-11 기준)

- 업스트림 LICENSE 원문 확인: 6/6 저장소
- 스킬 출처(`metadata.source`) 매핑: 17/17 스킬
- ECC 파생 10개 중 업스트림 origin 직접 확인: 4개 (`kotlin-patterns`, `springboot-patterns`, `jpa-patterns`, `hipaa-compliance`)
- ECC 파생 10개 중 레포 `origin: ECC` 표기만 근거: 6개 (미확인 항목 아님, 근거는 레포 표기)
- 스킬 단위 원본 경로 확인: 7개 (`postgres`, `legacy-modernizer`, `find-skills`, ECC 직접 확인 4개)
- 스킬 단위 원본 경로 미확인: 10개 (golang 3개 UNKNOWN, ECC origin-only 6개, `redis-development` 개별 파일 미확인)

## 추가 확인 (2026-12-28)

2026-12-11 조사 결과는 위 요약과 아래 1~6번 항목에 그대로 두었다. 이 절은 2026-12-28에 추가된 4개 스킬만 다룬다.

- 추가 후보 스킬: 4개 (`kubernetes-skill`, `healthcare-emr-patterns`, `healthcare-phi-compliance`, `database-migration`)
- 라이선스 근거 확인:
  - 확인 1개 (`kubernetes-skill`, 7번): 저장소 안 LICENSE 파일 기준 MIT
  - 저장소 기준만 확인 2개 (`healthcare-emr-patterns`, `healthcare-phi-compliance`, 8번): ECC 저장소(MIT) 고정 커밋 기준으로 같은 이름 스킬과 본문 일치 확인. 기여 원문의 저작권자와 라이선스 문구는 UNKNOWN
  - 미확인 1개 (`database-migration`, 9번)
- 출처·라이선스 미확인: 1개 (`database-migration`, 9번). MIT로 표기하지 않았고, 직접 만든 것으로도 단정하지 않았다.
- 전체 외부 출처 후보 스킬: 21개 (2026-12-11 기준 17개 + 2026-12-28 추가 4개)

## 업스트림별 고지

### 1. samber/cc-skills-golang (MIT)

- 저장소: https://github.com/samber/cc-skills-golang
- LICENSE: https://github.com/samber/cc-skills-golang/blob/HEAD/LICENSE
- 업스트림 HEAD SHA (조회 시점): `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf`
- 저작권 고지: `Copyright (c) 2026 Samuel Berthe`
- 해당 스킬:
  - `skills/golang-dependency-injection/` (업스트림 Skill 경로: UNKNOWN, 직접 확인 필요)
  - `skills/golang-error-handling/` (업스트림 Skill 경로: UNKNOWN, 직접 확인 필요)
  - `skills/golang-grpc/` (업스트림 Skill 경로: UNKNOWN, 직접 확인 필요)

### 2. affaan-m/everything-claude-code (MIT)

- 저장소: https://github.com/affaan-m/everything-claude-code
- LICENSE: https://github.com/affaan-m/everything-claude-code/blob/HEAD/LICENSE
- 업스트림 HEAD SHA (조회 시점): `4adeee6732a12d1540f49a4d50a38ce8c97f9a53`
- 저작권 고지: `Copyright (c) 2026 Affaan Mustafa`
- 해당 스킬:
  - `skills/jpa-patterns/`: 업스트림 origin 직접 확인, 경로 `skills/<name>/SKILL.md`
  - `skills/kotlin-coroutines-flows/`: 레포 origin 표기 근거, 업스트림 경로 미확인
  - `skills/kotlin-ktor-patterns/`: 레포 origin 표기 근거, 업스트림 경로 미확인
  - `skills/kotlin-patterns/`: 업스트림 origin 직접 확인, 경로 `skills/<name>/SKILL.md`
  - `skills/kotlin-testing/`: 레포 origin 표기 근거, 업스트림 경로 미확인
  - `skills/springboot-patterns/`: 업스트림 origin 직접 확인, 경로 `skills/<name>/SKILL.md`
  - `skills/springboot-security/`: 레포 origin 표기 근거, 업스트림 경로 미확인
  - `skills/springboot-tdd/`: 레포 origin 표기 근거, 업스트림 경로 미확인
  - `skills/springboot-verification/`: 레포 origin 표기 근거, 업스트림 경로 미확인
  - `skills/hipaa-compliance/`: 업스트림 origin 직접 확인, 경로 `skills/<name>/SKILL.md`, "direct-port adaptation" 표기
- 참고: `jpa-patterns`, `kotlin-patterns`, `springboot-patterns`, `hipaa-compliance` 4개는 업스트림에서 origin을 직접 확인했다. 나머지 6개는 레포의 `origin: ECC` 표기만 근거로 한다.

### 3. planetscale/database-skills (MIT)

- 저장소: https://github.com/planetscale/database-skills
- LICENSE: https://github.com/planetscale/database-skills/blob/HEAD/LICENSE
- 업스트림 HEAD SHA (조회 시점): `f6ed002d03084cb39c01d1d58904d47a36f5322a`
- 저작권 고지: `Copyright (c) 2026 PlanetScale`
- 해당 스킬:
  - `skills/postgres/` (업스트림 경로 `skills/postgres/SKILL.md`)

### 4. redis/agent-skills (MIT)

- 저장소: https://github.com/redis/agent-skills
- LICENSE: https://github.com/redis/agent-skills/blob/HEAD/LICENSE
- 업스트림 HEAD SHA (조회 시점): `74708dab4b3f81a9845803c3f642a4f7d443af69`
- 저작권 고지: `Copyright (c) 2026 Redis, Inc.`
- 해당 스킬:
  - `skills/redis-development/` (업스트림 경로 `plugins/redis-development/`)
- 한계: 업스트림 개별 Skill 경로(`plugins/redis-development`)의 파일을 확인하지 못했다. 이 고지는 저장소 루트 LICENSE를 기준으로 했다.

### 5. Jeffallan/claude-skills (MIT)

- 저장소: https://github.com/Jeffallan/claude-skills
- LICENSE: https://github.com/Jeffallan/claude-skills/blob/HEAD/LICENSE
- 업스트림 HEAD SHA (조회 시점): `14dd6441ddd9f9931c961c42806c00509a8bf1b0`
- 저작권 고지: `Copyright (c) 2025` (원문에 저작권자 이름 없음)
- 해당 스킬:
  - `skills/legacy-modernizer/` (업스트림 경로 `plugin/skills/legacy-modernizer/SKILL.md`)

### 6. vercel-labs/skills (MIT)

- 저장소: https://github.com/vercel-labs/skills
- LICENSE: https://github.com/vercel-labs/skills/blob/HEAD/LICENSE
- 업스트림 HEAD SHA (조회 시점): `d6a9216cb6f70efaec9906aa923dd4a3d4b1f5a3`
- 저작권 고지: `Copyright (c) 2026 Vercel, Inc.`
- 해당 스킬:
  - `skills/find-skills/` (업스트림 경로 `skills/find-skills/SKILL.md`)

### 7. LukasNiessen/kubernetes-skill (MIT) — 2026-12-28 추가

- 저장소: https://github.com/LukasNiessen/kubernetes-skill
- 라이선스 근거: 저장소 안 `skills/kubernetes-skill/LICENSE` 파일 (이 파일의 MIT 문구를 기준으로 했다)
- 가져온 시점 커밋: UNKNOWN
- 2026-12-28 확인: 업스트림 main의 SKILL.md와 본문이 같음
- 저작권 고지 (LICENSE 원문 그대로): `Copyright 2025 Lukas Niessen <lks.niessen@gmail.com> https://lukasniessen.com`
- 해당 스킬:
  - `skills/kubernetes-skill/` (업스트림 경로 `SKILL.md`)

### 8. affaan-m/everything-claude-code 파생 (MIT, 기여 원문 UNKNOWN) — 2026-12-28 추가

- 출처 저장소: https://github.com/affaan-m/everything-claude-code (고정 커밋 `4adeee6732a12d1540f49a4d50a38ce8c97f9a53`, 2026-12-28 확인, 위 2번 항목과 같은 저장소)
- 라이선스 근거: 위 저장소 MIT. 단, 아래 스킬의 frontmatter origin은 별도 기여자를 가리키며, 기여 원문 자체의 저작권·라이선스 문구는 확인하지 못했다(UNKNOWN). 이름은 옮기지 않았다. 원문 표기는 각 SKILL.md의 origin 표기 참고.
- 저작권 고지: `Copyright (c) 2026 Affaan Mustafa` (ECC 저장소 기준, 2번과 같음. 기여 원문 저작권자: UNKNOWN)
- 해당 스킬:
  - `skills/healthcare-emr-patterns/`: 같은 이름 스킬과 본문 일치 확인
  - `skills/healthcare-phi-compliance/`: 같은 이름 스킬과 본문 일치 확인

### 9. 출처·라이선스 미확인 (UNKNOWN) — 2026-12-28 추가

- `skills/database-migration/`: 출처와 라이선스를 확인하지 못했다. MIT로 표기하지 않는다. 직접 만든 것으로도 단정하지 않는다. frontmatter에 origin·license 항목이 없다. 재배포 근거가 확인되기 전까지 이 항목으로 분리해 둔다.

## 디자인 외부 원문 보관 (external-sources/design)

원문은 `external-sources/design/`에 바이트 그대로 보관하며, 스킬 탐색 폴더 밖이라 실행 Skill로 색인되지 않는다. 각 출처의 고정 버전과 원문 목록은 `external-sources/design/manifest.json`에 있다.

### D1. Impeccable (Apache License 2.0)

- 저작권자: Paul Bakaus
- 라이선스 파일: [LICENSE](external-sources/design/impeccable/LICENSE), [NOTICE.md](external-sources/design/impeccable/NOTICE.md)

### D2. Unslop (CC BY 4.0)

- 저작자: Damir Sokolovsky (@heydamir)
- 라이선스 파일: [LICENSE](external-sources/design/unslop/LICENSE) (Creative Commons Attribution 4.0 International)
- 저장소: https://github.com/heydamir/unslop
- 원문을 고치지 않았다. 변경이 생기면 출처와 함께 따로 표시해야 한다.

### D3. make-interfaces-feel-better (MIT)

- 저작권자: Jakub Krehel
- 라이선스 파일: [LICENSE](external-sources/design/make-interfaces-feel-better/LICENSE)

### D4. taste-skill (MIT)

- 저작권자: Leonxlnx
- 라이선스 파일: [LICENSE](external-sources/design/taste-skill/LICENSE)
- 저장소가 밝힌 사진·글꼴 자산은 별도 라이선스이므로 가져오지 않았다.

### D5. emil-skills (MIT)

- 저작권자: Emil Kowalski
- 라이선스 파일: [LICENSE](external-sources/design/emil-skills/LICENSE)

### D6. vercel-web-interface-guidelines (MIT)

- 저작권자: Vercel Labs
- 라이선스 파일: [LICENSE](external-sources/design/vercel-web-interface-guidelines/LICENSE)
- 라이선스 원문은 정본 저장소의 LICENSE를 기준으로 보관했다.

### D7. ui-ux-pro-max-skill (MIT)

- 저작권자: Next Level Builder
- 라이선스 파일: [LICENSE](external-sources/design/ui-ux-pro-max-skill/LICENSE)

### D8. deslop-ui (MIT)

- 저작권자: Grant Evans
- 라이선스 파일: [LICENSE](external-sources/design/deslop-ui/LICENSE)
- 원문 SKILL.md는 고치지 않았다. 원문 보관은 자동 로딩·실행·규칙 채택 승인이 아니며, 현재 전달 대상이 아니다.

### 보류 (원문 미보관)

- 사용 단계가 없어 보관하지 않은 원문 9개: 파일명·고정 URL·sha256·제외 사유는 `external-sources/design/deferred.md`에 있다. 제외 사유는 사용처 미정, 기존 기준과 충돌, 중복이다(한 파일에 둘 이상 해당할 수 있다). 기존 기준과 충돌은 4개(harden.md, impeccable-finish-reviewer.md, animations.md, quick-reference.md), 중복은 3개(harden.md, make-interfaces-feel-better의 SKILL.md, quick-reference.md)다. 이 파일들은 저장소에 없다.
- deslop-ui: 옛 버전(cf18a312)은 허가 표시가 없어 보관하지 않았다. 새 MIT 버전은 D8에서 보관한다.
- UIZZE: 원문을 검증하지 못해 복사하지 않았다.

## MIT License 원문

아래 MIT 라이선스 본문은 위 1~8번 항목(7번 kubernetes-skill, 8번 ECC 파생 스킬 포함, 8번은 기여 원문 UNKNOWN 한계를 따른다)과 디자인 원문 중 D3·D4·D5·D6·D7·D8 항목(MIT)에만 적용된다. D1(Apache-2.0)과 D2(CC BY 4.0)는 각자의 LICENSE 파일을 따른다. 각 저작권 고지는 해당 항목을 따른다.

```
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
