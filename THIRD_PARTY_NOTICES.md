# 제3자 구성 요소 고지 (THIRD_PARTY_NOTICES)

이 파일은 oh-my-ai 레포의 `skills/` 아래 외부 출처 스킬 17개의 출처, 라이선스, 저작권 고지를 정리한다.

## 확인 기준

- 라이선스: 업스트림 저장소의 LICENSE 원문 (조사일 2026-12-11, 업스트림별 raw LICENSE 파일 확인)
- 출처: 각 `SKILL.md` frontmatter의 `metadata.source`
- 저작권 문구: 업스트림 LICENSE 원문에 적힌 문구를 그대로 옮겼다. 원문에 저작권자 이름이 없으면 이름을 덧붙이지 않았다.
- ECC 파생 스킬 중 6개는 업스트림에서 `origin` 을 직접 확인하지 않았고, 레포의 `origin: ECC` 표기를 근거로 기록했다.

## 업스트림별 고지

### 1. samber/cc-skills-golang (MIT)

- 저장소: https://github.com/samber/cc-skills-golang
- LICENSE: https://github.com/samber/cc-skills-golang/blob/HEAD/LICENSE
- 저작권 고지: `Copyright (c) 2026 Samuel Berthe`
- 해당 스킬:
  - `skills/golang-dependency-injection/`
  - `skills/golang-error-handling/`
  - `skills/golang-grpc/`

### 2. affaan-m/everything-claude-code (MIT)

- 저장소: https://github.com/affaan-m/everything-claude-code
- LICENSE: https://github.com/affaan-m/everything-claude-code/blob/HEAD/LICENSE
- 저작권 고지: `Copyright (c) 2026 Affaan Mustafa`
- 해당 스킬:
  - `skills/jpa-patterns/`
  - `skills/kotlin-coroutines-flows/`
  - `skills/kotlin-ktor-patterns/`
  - `skills/kotlin-patterns/` (업스트림 origin 직접 확인)
  - `skills/kotlin-testing/`
  - `skills/springboot-patterns/` (업스트림 origin 직접 확인)
  - `skills/springboot-security/`
  - `skills/springboot-tdd/`
  - `skills/springboot-verification/`
  - `skills/hipaa-compliance/` (업스트림 origin 직접 확인, "direct-port adaptation" 표기)
- 참고: `jpa-patterns`, `kotlin-patterns`, `springboot-patterns`, `hipaa-compliance` 4개는 업스트림에서 origin을 직접 확인했다. 나머지 6개는 레포의 `origin: ECC` 표기만 근거로 한다.

### 3. planetscale/database-skills (MIT)

- 저장소: https://github.com/planetscale/database-skills (경로 `skills/postgres`)
- LICENSE: https://github.com/planetscale/database-skills/blob/HEAD/LICENSE
- 저작권 고지: `Copyright (c) 2026 PlanetScale`
- 해당 스킬:
  - `skills/postgres/`

### 4. redis/agent-skills (MIT)

- 저장소: https://github.com/redis/agent-skills (경로 `plugins/redis-development`)
- LICENSE: https://github.com/redis/agent-skills/blob/HEAD/LICENSE
- 저작권 고지: `Copyright (c) 2026 Redis, Inc.`
- 해당 스킬:
  - `skills/redis-development/`

### 5. Jeffallan/claude-skills (MIT)

- 저장소: https://github.com/Jeffallan/claude-skills (경로 `plugin/skills/legacy-modernizer`)
- LICENSE: https://github.com/Jeffallan/claude-skills/blob/HEAD/LICENSE
- 저작권 고지: `Copyright (c) 2025` (원문에 저작권자 이름 없음)
- 해당 스킬:
  - `skills/legacy-modernizer/`

### 6. vercel-labs/skills (MIT)

- 저장소: https://github.com/vercel-labs/skills (경로 `skills/find-skills`)
- LICENSE: https://github.com/vercel-labs/skills/blob/HEAD/LICENSE
- 저작권 고지: `Copyright (c) 2026 Vercel, Inc.`
- 해당 스킬:
  - `skills/find-skills/`

## MIT License 원문

아래 라이선스 본문은 위 모든 업스트림에 공통으로 적용된다. 각 스킬의 저작권 고지는 위 업스트림별 항목을 따른다.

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
