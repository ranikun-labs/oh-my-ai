# 제3자 구성 요소 고지 (THIRD_PARTY_NOTICES)

이 파일은 oh-my-ai 레포의 `skills/` 아래 외부 출처 스킬 중 **MIT 라이선스가 저장소 근거로 확인된** 스킬의 출처, 라이선스, 저작권 고지를 정리한다.

## 확인 기준

- 라이선스: 각 `SKILL.md` frontmatter의 `license: MIT` 필드
- 출처: `metadata.source` (없던 경우 `metadata.author` 또는 `metadata.homepage` 근거로 채움)
- 저작권 문구: 저장소 안에 원문 저작권 고지가 없다. 아래 표의 "저작권 고지"는 `metadata.author` 값만 기재한 것이며, 업스트림 원문 고지가 확보되면 교체해야 한다.

## 확인된 스킬 (MIT)

| 스킬 경로 | 업스트림 출처 | 라이선스 | 저작권 고지 |
| --- | --- | --- | --- |
| `skills/golang-dependency-injection/` | `samber/cc-skills-golang` | MIT | 원문 미확보 (metadata.author: samber) |
| `skills/golang-error-handling/` | `samber/cc-skills-golang` | MIT | 원문 미확보 (metadata.author: samber) |
| `skills/golang-grpc/` | `samber/cc-skills-golang` | MIT | 원문 미확보 (metadata.author: samber) |
| `skills/postgres/` | `planetscale` | MIT | 원문 미확보 (metadata.author: planetscale) |
| `skills/redis-development/` | `redis` | MIT | 원문 미확보 (metadata.author: redis) |
| `skills/legacy-modernizer/` | `https://github.com/Jeffallan` | MIT | 원문 미확보 (metadata.author: https://github.com/Jeffallan) |

## 미확인 스킬 (고지 미추가)

아래 스킬은 저장소 안에서 라이선스 근거를 찾지 못해 이 파일에 고지를 추가하지 않았다. 확인 전까지 재배포 판단을 보류한다.

- ECC 파생 (`origin: ECC` 표기만 있음, 라이선스 근거 없음): `jpa-patterns`, `kotlin-coroutines-flows`, `kotlin-ktor-patterns`, `kotlin-patterns`, `kotlin-testing`, `springboot-patterns`, `springboot-security`, `springboot-tdd`, `springboot-verification`, `hipaa-compliance`
- 출처 불명: `find-skills` (frontmatter에 license·origin 없음)

## MIT License 원문

아래 라이선스 본문은 위 "확인된 스킬" 전체에 공통으로 적용된다. 각 스킬의 저작권 고지는 위 표를 따른다.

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
