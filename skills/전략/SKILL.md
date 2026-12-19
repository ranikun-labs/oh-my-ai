---
name: 전략
description: 명시 호출 전용 별칭. 사용자가 /전략을 직접 입력했을 때만 strategy Skill로 넘긴다. 자연어 전략 판단 요청은 strategy Skill의 description이 맡는다.
disable-model-invocation: true
metadata:
  source: born-here
  summary: /전략 명시 호출을 strategy Skill로 연결하는 얇은 별칭(본문 복제 없음)
---

# /전략 — strategy 별칭

명시 호출 전용이다. 이 Skill은 판단 로직을 갖지 않는다.

## 할 일
- Skill 도구로 `strategy`를 호출하고, 사용자가 입력한 ARGUMENTS를 그대로 넘긴다.
- Skill 도구를 쓸 수 없으면 같은 저장소의 `skills/strategy/SKILL.md`를 읽고 그 절차를 따른다.

## 하지 않을 일
- 이 파일에 strategy 본문을 복사하지 않는다. 정본은 `skills/strategy/SKILL.md` 하나다.
- 자연어 요청을 이 별칭으로 라우팅하지 않는다. 자연어 라우팅은 strategy의 description이 맡는다.
