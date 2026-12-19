---
name: agent-review
description: Claude Code에서 고정 HEAD PR 또는 patch를 별도 서브에이전트(independent-reviewer)로 독립 검수(첫 검수 R1 또는 Delta 재검수)할 때 쓴다. Codex 독립 검수를 쓸 수 없을 때의 Claude 대체 경로다. 명시 호출(/agent-review)과 AI 제안으로만 실행한다. 질문·설명·단순 조회에는 쓰지 않는다.
metadata:
  source: born-here
  summary: Codex 없이 Claude 서브에이전트(independent-reviewer)로 고정 HEAD 독립 검수를 senior 기준에 맞춰 디스패치하고 결과를 받는다
---

# /agent-review — Claude 서브에이전트 독립 검수 디스패치

Writer 결과를 Writer와 다른 컨텍스트에서 고정 HEAD 기준으로 검수하게 한다.
이 Skill은 **디스패치 전략**만 소유한다. 누가 띄우는지, 프롬프트를 어떻게 만드는지, 결과를 어떻게 받는지다.

## 경계 (정본 참조, 복사 금지)
- 검수 기준은 `skills/senior/SKILL.md`가 정본이다. 여기서 "R1"은 첫 검수(senior Review 모드)를 뜻한다. 심각도, MAJOR 4유형, Finding 판정(CLOSED / OPEN / UNKNOWN), 재검수 범위가 senior 소관이다.
- 판정 어휘(`MERGE_READY` / `CHANGES_REQUIRED` / `BLOCKED`)와 저위험 병합 조건(RPL-290)은 `instructions/harness.md`의 "저위험 병합" 절과 `skills/dev-main-flow/SKILL.md`의 Review·Merge 계약이 정본이다. 이 Skill은 병합을 판단하거나 실행하지 않는다.
- 여기나 템플릿에 기준을 다시 쓰지 않고 참조만 한다.

## 언제
- Writer 결과가 고정 HEAD(전체 SHA)이고 필수 CI가 그 HEAD에서 통과했을 때.
- Codex 독립 검수를 쓸 수 없는 경로의 대체다. Codex 검수가 가능하면 기존 경로를 우선한다.
- 사소한 문서 PR은 첫 검수 1회로 끝낸다.

## Main 절차
1. HEAD 고정: `gh api repos/<owner>/<repo>/pulls/<n>`로 `head.sha`(전체 SHA)와 `base.sha`·`base.ref`를 읽고, `gh api repos/<owner>/<repo>/commits/<sha>/check-runs`로 CI를 읽는다. Writer가 보고한 SHA와 다르면 디스패치하지 않고 BLOCKED로 보고한다.
2. 프롬프트 작성: `references/review-prompt-template.md`의 첫 검수 또는 Delta 템플릿에 자리표시자를 채운다. 양식 라벨(`PR:`, `고정 HEAD(전체 SHA):`, `검수자 id:`, `Writer id:`, `nonce(…):`)은 지우거나 바꾸지 않는다(RPL-556). 건네기 전 `senior` Prompt Preflight를 1회 실행하고 `Preflight: senior 1회 완료` 줄을 남긴다.
3. 등급과 검수자 지정: 디스패치 전에 Main이 잠정 등급(low/standard/high/gate/expert, `harness.md` 위험도별 검수 깊이 기준, 등급별 기준은 `config/review-policy.json`의 `grades`)을 정한다. 그 등급의 검수자(provider·model·effort)는 비공개 모델 정책의 `review_grades` 허용 목록에서 고른다. 공개 문서에는 모델 이름을 적지 않는다. 허용 목록 밖이거나 더 높은 검수자는 위험 사유를 기록할 때만 쓴다. Reviewer는 등급을 올릴 수만 있고, 올리면 새 등급의 허용 검수자로 다시 검수한다.
3a. 한도 오류와 같은 등급 대체: 검수자가 사용 한도(usage limit) 오류를 내면 같은 호출을 반복하지 않는다. 같은 등급의 다른 Provider 허용 검수자가 활성 비공개 정책에서 허용되고, 독립 실행이 가능하며, 요청 강도가 적용되고, Writer·Main과 독립이며, 같은 고정 HEAD를 보는 경우에만 그 검수자로 한 번 넘긴다. 같은 등급 대체는 하향이 아니다. 대체가 없으면 그 검수 Lane만 BLOCKED로 보고하고 다른 Lane은 계속한다.
4. 디스패치: `independent-reviewer` 에이전트를 백그라운드로 띄운다. PR이 여러 개면 PR당 1개씩 병렬로 띄운다. 같은 HEAD에 대해 중복 디스패치하지 않는다.
5. 결과 수신: 결과가 2개 이상이면 `batch-report`(final)로 한 장에 종합한다. 1개면 F1 형식으로 보고한다. Reviewer가 낸 판정·위험 등급·Finding·미확인 항목을 바꾸지 않는다.
6. Finding 처리: Finding은 같은 Writer에게 돌려보낸다. Reviewer는 고치지 않는다. 수정 후 HEAD가 바뀌면 바뀐 범위만 Delta로 1회 디스패치한다.
7. merge: 판단은 `harness.md` 저위험 병합 절과 `dev-main-flow` 계약에 맡긴다. 이 Skill의 결과는 입력일 뿐 병합 권한이 아니다.
7a. Delta 검수(RPL-395): 이미 PASS(MERGE_READY)인 HEAD 뒤에 작은 변경만 추가됐으면 전체 검수 대신 delta 검수를 한다. 변경이 없으면 Reviewer를 다시 부르지 않는다. delta 등급은 문서·표기 low(또는 정적 검증), 일반 기능 standard, 복잡한 기능 high다. delta 등급을 PR 등급보다 낮추려면 (1) 같은 PR의 이전 SHA에 PR 등급 이상의 full 검수 기록이 있고, (2) delta 검수자가 독립적으로 delta 등급을 판정에 명시했고, (3) 변경이 `config/review-policy.json`의 `delta.boundary_paths`·`boundary_path_keywords`(보안·권한·DB·병합 가드·Owner 확인 경로)를 건드리지 않아야 한다. 경계가 건드려지거나 확인할 수 없으면 PR 전체 등급으로 검수한다. Main과 Writer는 등급을 낮출 수 없다. 기록은 `--review-kind delta --base-sha <이전 full SHA> --delta-grade <g>`로 한다.
8. 검수 기록 남기기(RPL-366, RPL-395): 변경 등급(low/standard/high/gate/expert)별 허용 검수자는 비공개 모델 정책의 `review_grades`가 정본이다. 비공개 정책이 없으면 `config/review-policy.json`의 legacy 블록을 쓰며, HIGH·EXPERT는 비공개 정책이 있어야 인정된다. legacy에서 모델 이름은 `opus`처럼 계열 단어 하나이거나 `claude-opus-4`처럼 `claude`로 시작하는 공식 형태여야 인정되며, `fake-opus`처럼 임의 접두어가 붙은 이름은 인정되지 않는다. 그 기준을 맞춘 `independent-reviewer`로 검수한 뒤 결과를 `node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <HEAD> --verdict <V> --grade <g> --reviewer-provider <codex|claude> --reviewer-model <m> --reviewer-effort <e> --round <n> --blocker <n> --major <n> --minor <n> --reviewer-id <id> --writer-id <id>`로 기록한다. 병합 시 `pr-finish`와 PreToolUse 훅이 이 검수 기록을 확인하며, 검수 기록이 없거나 맞지 않으면 병합을 막는다. 강도 증거(RPL-460): `--reviewer-effort`는 요청 강도다. 검수 런타임이 실제로 확인한 강도를 `--reviewer-effort-effective <e>`로 함께 넘긴다. 생략하면 관측 강도는 UNKNOWN으로 기록된다. 이것만으로 자동 차단하지 않는다(RPL-544 P2): 병합 판정은 요청 강도(`--reviewer-effort`)가 비공개 정책상 해당 등급에 적격이면 요청 적격(`requested-eligible`)으로 통과시킨다. 이 통과는 관측 증거가 아니며 관측 강도는 UNKNOWN 그대로 남는다. 요청 강도가 없거나 정책 밖·비활성·미등록 모델이거나 실행 결과가 성공이 아니면 차단한다. 실제로 관측하지 못했으면 `--reviewer-effort-effective`를 생략한다. 요청 강도를 관측 강도로 복사해 넣지 않는다. RPL-544: `--reviewer-effort-effective`로 넣은 값은 검수자 자기 신고(`effort_evidence=self_reported`)로 저장되며, high·gate 등 STRICT 등급에서도 관측 강도로 인정하지 않는다. 관측 UNKNOWN과 같이 취급하며, 요청 강도가 적격이면 요청 적격으로만 통과한다. 기존 저장 영수증 파일은 바꾸지 않고, 바인딩 없는 `runtime_observed`는 읽을 때 `self_reported`로 해석한다. 검수 기록은 로컬 파일이라 서명이 없다(깜빡 방지 장치, 보안 경계 아님). 개인 모델 정책이 더 높은 기준을 주면 그쪽이 우선한다. `--reviewer-provider codex` 기록은 `--codex-runner-result <json>`(Codex 실행 결과, reviewBinding이 repo·pr·sha·reviewer-id와 일치하고 결과가 성공)로 기록해야 병합 가드를 통과하며, 없으면 거부된다(RPL-401).

8a. 검수자 본인 기록과 Main 확인(RPL-401, Owner 2026-12-10 "한정 허용"): 검수 기록은 독립 검수 AI(`independent-reviewer`)가 판정 직후 고정 HEAD에 대해 `record`를 1회만 실행해 직접 쓴다. Main은 기록을 대신 만들지 않는다. 검수자의 쓰기 허용과 금지 목록은 `.claude/agents/independent-reviewer.md`의 "판정 기록" 절이 정본이다. 거부되면 검수자는 원문을 보고하고 멈춘다. Main은 우회하지 않는다.
   - Main 절차(RPL-401): (1) 디스패치 전에 `node scripts/review-receipt.mjs nonce --repo <o/r> --pr <n> --sha <HEAD 전체 SHA> --round <n>`으로 nonce를 발급받아 검수 프롬프트의 `nonce` 줄에 넣는다. nonce는 요청마다 새로 발급하고 재사용하지 않는다. (2) 검수 Agent 결과를 받으면 그 Agent의 agentId로 `node scripts/review-receipt.mjs bind --repo <o/r> --pr <n> --sha <HEAD 전체 SHA> --nonce <nonce> --agent-id <agentId>`를 1회 실행한다. 검수자는 `record --reviewer-id <nonce>`로 기록한다. (3) 그 다음 아래 `verify`로 확인하고 병합한다. bind 전 기록은 병합 가드를 통과하지 못한다.
   - 결합(bind)은 검수 Agent 실행과 영수증을 잇는 실수 방지 장치다. 서명이나 인증이 아니다. 강제는 서버 측 필수 체크와 병합 가드가 맡는다.
   - Main은 병합 전에 `node scripts/review-receipt.mjs verify --repo <o/r> --pr <n> --sha <HEAD 전체 SHA>`를 읽기로만 실행하고 아래 항목을 확인한다. 쓰기 명령을 붙이지 않는다.
     - 검수 주체: 기록의 reviewer id가 Main이 준 검수자 id이고, writer id와 다르다.
     - 검수자 id(nonce): 영수증 reviewer_id가 요청 때 준 nonce와 같은지 확인한다. 같은 nonce를 재사용하지 않았는지도 확인한다.
     - HEAD: 기록의 SHA가 병합 대상 HEAD 전체 SHA와 같다. 이전 HEAD 기록이면 거부된다.
     - 등급: 기록 등급이 PR의 최대 등급과 같고, `config/review-policy.json`(또는 비공개 정책)의 등급 기준을 충족한다.
     - 모델: 기록 모델이 등급의 허용 목록에 있다. 서버는 모델 정책을 검증하지 않으므로 이 확인은 로컬 Main의 몫이다.
     - CI: `verify`는 CI를 보지 않는다. Main이 같은 HEAD의 필수 check-runs를 `gh api repos/<o/r>/commits/<sha>/check-runs`로 따로 읽는다.
     - 보고 대조: 검수자가 낸 보고의 판정·등급·BLOCKER/MAJOR/MINOR 개수를 기록의 `verdict`·`grade`·`findings`와 대조한다. 하나라도 다르면 병합하지 않고 검수자 기록을 BLOCKED로 보고한다. 기록을 Main이 고치거나 다시 쓰지 않는다.
   - 실행 위치 확인: 검수자는 PR HEAD 코드로 record를 실행하지 않는다(base 브랜치 전체 SHA의 임시 클론 또는 설치된 런타임). Main은 보고에 적힌 실행 위치가 이 조건과 맞는지 확인한다.
   - 한계: `verify`는 기록이 있는 로컬 상태 디렉터리를 읽는다. 검수 기록이 다른 머신에 있으면 Main은 확인할 수 없고, 확인 불가는 통과가 아니다(UNKNOWN으로 보고하고 병합하지 않는다).
   - 한계: 공유 GitHub 계정에서는 작성자와 검수자를 구분할 수 없다. 기록은 서명이 없어서 같은 머신의 쓰기 권한이 있으면 위조할 수 있다(기존 한계와 같다). 서버 측 필수 체크 연결은 보호 파일이라 이 범위 밖이다.
8b. 외부 검수(RPL-511, Owner 2026-12-11): 외부 GPT 검수를 쓸 때의 절차다. 기본 독립 검수는 내부 검수(INTERNAL)이며, 외부는 8c의 모드가 `EXTERNAL`이거나 Owner가 고른 경우에만 쓴다. 내부 영수증 규칙은 그대로이고, 외부 기록은 `config/review-policy.json`의 `external_review.allowed_grades`(현재 값 low·standard·gate, 코드 외부 상한 밖은 무시, 키가 없거나 깨지면 외부 검수 거부)가 허용한 등급에서만 인정된다. 상한 두 개를 구분한다. ADVISORY(강도 UNKNOWN 허용) 상한은 low·standard이고 코드가 정한다. 외부 검수 허용 상한은 low·standard·gate이다. gate 등급은 예외적으로 `gate_repos`에 등록된 저장소이고 base가 정확히 `dev`인 PR에서만 인정된다(RPL-366). 모든 등급에서 보호 규칙 파일·경계 파일·신뢰 루트가 바뀌었으면 외부 검수를 거부한다. 이때도 강도는 UNKNOWN이며 근거로 쓰지 않는다. 같은 PR·HEAD에는 Owner 확인 1회면 충분하다(재확인 요구 금지).
   - Main이 외부 검수용 프롬프트를 준다. Owner가 외부 판정 원문을 가져온다. 여러 PR·SHA가 있으면 Main이 한 번에 묶어 Owner 확인("맞다"/"확인했다")을 1회 받는다.
   - Main이 판정 원문을 파일로 저장하고 기록한다: `node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <HEAD 전체 SHA> --verdict MERGE_READY --grade <low|standard|gate> --reviewer-provider external --external-reviewer <예: gpt> --owner-confirmation "<Owner 확인 원문 또는 참조>" --recorded-by <예: main> --verdict-text-file <경로> --round <n> --blocker <n> --major <n> --minor <n> --writer-id <id>`. 원문과 sha256이 영수증에 남는다(sha256은 기록 무결성용이며 신원 인증이 아니다). 필드는 owner_confirmation(원문)·verdict_text(원문+해시)·recorded_by(기록 주체)·external_reviewer(검수자 라벨)로 나뉜다. 모델·강도는 UNKNOWN으로 기록된다(지어내지 않는다).
   - 거부되는 경우: Owner 확인 없음, HEAD 불일치(이전 HEAD 기록 재사용), BLOCKER·MAJOR > 0, 판정이 MERGE_READY 아님, 검수자·기록자가 작성자와 같음, 원문 sha256 불일치, high·expert 등급, dev 이외 대상의 gate 외부 검수(master·main 포함), gate_repos 밖 저장소의 gate 외부 검수, main 승격·base 불명. 모든 등급의 외부 검수는 Owner 확인 경로(보호 규칙 파일·신뢰 루트)나 경계 파일이 바뀌었으면 거부한다(등급을 낮춰 기록해도 같다). 기존 규칙(CI 실패·검수 없음·자기 검수·HEAD 미고정 차단)도 그대로다.
   - 외부 Delta(RPL-395 체계 그대로): `--review-kind delta --base-sha <이전 HEAD> --delta-grade <g>`를 더해 기록한다. 이전 HEAD에 유효한 full 영수증(내부·외부 모두 가능)이 있고, 이전 HEAD가 신규 HEAD의 조상이며, 이전 영수증과 Delta 모두 BLOCKER·MAJOR가 0이어야 한다. 안전 경계 파일이 바뀌면 기존 규칙대로 PR 등급으로 검수해야 하고, high·expert 는 거부된다. 기준 full 이 외부면 Delta 가 내부든 외부든 기준 SHA 가 조상이어야 한다. gate 는 Delta 에서도 dev 대상 gate_repos 조건을 그대로 따른다.
   - 원문과 구조화 기록의 분리: Owner가 전달하는 외부 GPT 원문은 형식이 자유이고 형식 검사를 하지 않는다. 원문 전체와 sha256을 그대로 보존한다. 하네스가 대조하는 것은 Main이 원문에서 확인해 채운 구조화 요약이다(저장소·PR·base·head·등급·판정·BLOCKER/MAJOR/MINOR/NOTE 개수, delta면 이전 HEAD). 영수증에는 원문+sha256, 구조화 요약, 요약의 정규화 문자열 sha256(`structured_summary_sha256`)이 남는다.
   - 절차: (1) Owner가 원문을 전달한다. (2) Main이 원문에서 확인한 값만으로 구조화한다. 원문에 없는 SHA·모델·강도·개수를 만들거나 추정하지 않는다. 필수 값이 원문에도 Owner 확인에도 없으면 UNKNOWN으로 두고 기록하지 않으며 병합 근거로 쓰지 않는다. (3) `node scripts/review-receipt.mjs summary <record 와 같은 옵션> --summary-base <PR base 브랜치> --summary-note <NOTE 개수>`로 요약과 해시를 출력해 Owner에게 보여 주고 1회 확인받는다(여러 PR·SHA는 묶어서 1회). 확인 문구는 요약 해시(또는 요약 문자열)를 포함해야 한다. (4) `record ... --owner-confirmation "<확인 문구 + 요약 해시>"`를 실행한다. (5) `verify`를 실행한다.
   - 검증(record·verify 공통): 요약의 head가 영수증 대상 HEAD와 같아야 하고, 요약 필드로 다시 계산한 해시가 `structured_summary_sha256`과 같아야 하며, `owner_confirmation`이 그 해시를 가리켜야 한다. 요약 필드를 바꾸면 해시가 달라져 Owner 확인이 무효가 되고, 다른 HEAD의 판정을 재사용할 수 없다. `verify`는 요약의 base가 실제 PR base와 같은지도 확인한다. 원문 sha256이 다르면 거부한다. 해시는 기록 무결성 확인용이며 검수자 신원을 증명하지 않는다.
   - 안전 경계 확인: 외부 영수증의 등급 값은 기록하는 사람이 적으므로, `verify`가 PR base(`origin/<base>`)와의 merge-base부터 HEAD까지의 변경 파일을 직접 본다. `delta.boundary_paths` 등 안전 경계 파일이 하나라도 있거나, 변경 파일을 확인할 수 없으면(base ref 없음, git 저장소 아님) 외부 영수증은 full·delta 모두 거부한다. 그런 PR은 관측 가능한 독립 검수가 필요하다.
   - 소급 등록(이미 받은 외부 전체 검수 + Delta): 순서는 "이전 HEAD에 외부 full 영수증 기록 → 새 HEAD에 Delta 영수증 기록"이다. 이전 전체 검수도 같은 절차(Main 구조화 → Owner 요약 해시 1회 확인 → record)로 `--sha <이전 HEAD>` full 기록한다. 원문에도 Owner 확인에도 필수 값이 없으면 UNKNOWN으로 두고 병합 근거로 쓰지 않는다. 이전 HEAD에 유효한 full이 없으면 Delta 기록은 거부된다.
   - 한계: `owner_confirmation`은 비어 있으면 거부하지만 내용의 진위는 확인하지 않는다(서명 없는 로컬 기록). 서버 측 검증은 PR base를 알 수 없어 외부 영수증을 항상 거부한다(안전한 방향). 외부 검수 기록에는 `--reviewer-id`를 쓸 수 없다(`--external-reviewer`만 쓴다).
   - Owner 확인은 판정의 출처와 수용을 확인하는 것이지 모델·강도를 관측한 것이 아니다. 전달(relay)은 Owner Gate 대상(main 승격·보호 규칙 파일 등)의 병합 승인이 되지 않는다.
   - 묶음 규칙(RPL-531): 한 시점에 대기 중인 외부 검수 요청은 PR별 파일로 흩지 않고 한 문서로 묶어 Owner에게 전달한다. 목적은 Owner가 한 번에 훑고 원문을 붙여 넣는 부담을 줄이는 것이다. 묶음은 전달 편의이고 검수 계약을 바꾸지 않는다.
     - 문서 안에서 PR마다 항목을 나눈다. 항목마다 PR별 고정 HEAD(전체 SHA), Delta 범위(full이면 full, delta면 이전 HEAD와 범위), 위험 등급, 개별 판정 출력(판정·BLOCKER/MAJOR/MINOR 개수)을 따로 적는다.
     - 검수 결과는 기존 계약대로 PR별 고정 HEAD에 묶인다. 기록(`record`·`summary`)도 PR·HEAD마다 따로 한다. Owner 확인 1회로 여러 PR을 묶더라도 각 기록의 요약 해시는 자기 PR·HEAD를 가리켜야 한다.
     - 묶음 판정 하나로 여러 PR을 통과시키지 않는다. "전체 MERGE_READY" 같은 합산 판정은 쓰지 않는다. 한 PR의 판정은 다른 PR에 전파되지 않는다.
     - 항목 하나가 HEAD 불일치·필드 누락·거부 조건(8b)에 걸리면 그 PR만 UNKNOWN 또는 BLOCKED로 두고, 나머지 PR의 판정은 바꾸지 않는다.
     - 보호 규칙 파일·경계 파일이 바뀐 PR은 묶음에 들어가도 외부 인정 대상이 아니다. 8b 거부 조건을 그대로 따른다.
     - 문구 테스트는 런타임 강제의 증거가 아니다. 이 단락은 지침이며, 실제 강제는 영수증 `record`·`verify`의 HEAD 고정과 PR별 판정 규칙이 맡는다(`scripts/test-agent-review-external-bundle.mjs`는 문구 회귀만 본다).

8c. 검수 실행 모드(RPL-511): 위험 등급과 별개 축으로 "어느 검수자를 쓸지"를 고른다. 환경 변수 `HARNESS_REVIEW_MODE`(`INTERNAL`|`EXTERNAL`|`ADAPTIVE`, 기본 `INTERNAL`, 알 수 없는 값은 `INTERNAL`)로 정하고, 해석은 `scripts/lib/review-mode.mjs`가 한다.
   - `INTERNAL`: 기존 내부 독립 검수 그대로다.
   - `EXTERNAL`: Owner가 고르면 외부 검수(8b 절차, 같은 영수증 경로)를 쓴다. 외부 인정 조건(허용 등급·ADVISORY·통합 브랜치·경계 파일 없음·변경 파일 확인 가능)을 못 채우면 `INTERNAL`로 강등하고 강등 사유를 출력한다.
   - `ADAPTIVE`: 결정적 규칙으로 `INTERNAL`/`EXTERNAL`을 추천만 한다(사용 한도 도달·검수자 판단 충돌·같은 PR 지적 2회 이상 반복이면 외부 추천, 외부 불가면 내부). 외부 AI를 자동으로 부르지 않으며 최종 선택은 Owner가 한다.
   - 모드는 영수증 판정 규칙을 바꾸지 않는다. 외부 허용 등급·STRICT 증거·경계 파일 거부는 `review-receipt.mjs`의 기존 규칙 그대로다. 모드는 검수 경로 선택만 정한다.
   - 기본값 `INTERNAL`이므로 이중 검수(내부+외부)를 강제하지 않는다. 8b와 같은 기본값이다(외부는 선택).
   - 검수 전 확인: `node scripts/review-receipt.mjs eligibility --repo <o/r> --pr <n> --sha <HEAD> --grade <g> --base <PR base> [--review-kind delta]`는 쓰기 없이 외부 인정 가능 여부와 사유를 출력한다. 판정은 verify와 같은 함수를 쓴다.
   - 현재 모드 표시: `scripts/lib/review-mode.mjs`의 `reviewModeStatusLine(env, { repoRoot })`. 읽는 순서는 환경 변수 → `profiles/local/<HARNESS_PROFILE>/PROFILE.md`의 `HARNESS_REVIEW_MODE=` 한 줄 → 기본 `INTERNAL`이다.

## 검수 요청 id 공급 (RPL-366)
- Writer id: Main이 이미 아는 실제 실행 식별자를 쓴다. harness-writer 서브에이전트는 Agent 도구가 돌려준 agentId, Codex는 runner threadId, Main이 직접 작성한 경우는 세션 id다. 값을 지어내거나 바꿔 적지 않는다.
- Reviewer id: Main이 요청 직전에 `node scripts/review-receipt.mjs nonce --repo <o/r> --pr <n> --sha <HEAD 전체 SHA> --round <n>`으로 요청별 nonce를 발급받아 쓴다. nonce를 직접 지어 만들지 않는다. 형식: `rv-<pr>-<head12>-r<round>-<hex16>`. 같은 nonce를 두 요청에 쓰지 않는다.
- 요청을 보낸 뒤 Main은 실제 검수자 agentId와 그 nonce의 짝을 보고에 남긴다.
- nonce는 신원 증명이 아니다. nonce와 실제 실행 식별자의 결합(binding)은 구현됐다(RPL-401, #508): Main이 검수 Agent 결과의 agentId로 `bind`를 1회 실행하며, bind 전 Claude 기록은 병합 가드를 통과하지 못한다. 결합은 서명·인증이 아니라 실수 방지 장치다.
- 두 id 중 하나라도 없으면 디스패치하지 않는다(템플릿 필수 항목).

## 검수 프롬프트 필수 요소
템플릿에 이미 들어 있으며, 빠뜨리면 디스패치하지 않는다.
- `Preflight: senior 1회 완료`와 요약 한 줄.
- 역할, 병렬 분할, 테스트 1회, 시간 제한.
- 읽기 전용 범위: `git fetch`, `git diff`, `git show`, `git log`, `gh api` GET만. 체크아웃으로 작업 트리를 바꾸거나 커밋·push·코멘트·merge·쓰기 메서드를 쓰지 않는다.
- HEAD 전체 SHA 고정. 실제 HEAD가 다르면 BLOCKED.
- 모드: 첫 검수(R1), 또는 Delta R<n>(이전 HEAD와 이전 Finding 목록 포함).
- 판정 줄: `MERGE_READY` / `CHANGES_REQUIRED` / `BLOCKED` 중 하나와, `위험 등급: 보고만/Owner 확인` (`harness.md` Owner 확인 대상 목록 기준, 애매하면 Owner 확인).
- Writer 주장은 믿지 않고 diff로 확인한다.
- 출력 순서: 판정·위험 등급 → (Delta) Finding별 CLOSED/OPEN/UNKNOWN 표 → 신규 Findings(심각도·파일:줄·문제·반례·수정안) → 통합표(PR | HEAD | 판정 | 위험 등급 | MAJOR | MINOR | 미확인).

## 독립성
- 별도 서브에이전트 컨텍스트에서 고정 HEAD를 직접 읽은 검수만 독립 검수로 센다. Main 자기 점검과 Writer 자기 점검은 독립 검수가 아니다.
- 판단 근거: 서브에이전트는 Writer의 대화 이력 없이 소스와 diff만 읽으므로 Writer 자기 점검과 구분된다. 같은 Claude 모델 계열이라 공통 편향이 남는다.
- agent-review 결과는 `harness.md` 저위험 병합 절의 독립 Reviewer 판정으로 인정한다. Owner 확인 대상 변경은 기존 게이트대로 Owner 명시 승인이 필요하며, agent-review 판정은 그 입력일 뿐 승인을 대신하지 않는다. 같은 모델 계열 편향이 우려되는 Owner 확인 대상 변경은 Owner가 Codex·사람 검수 추가를 요구할 수 있다.

## 비용
- Delta는 바뀐 범위와 이번 변경의 회귀만 본다(범위 규칙은 `senior` 정본).
- 같은 HEAD 재검수 금지.
- 사소한 문서 PR은 첫 검수 1회.

## 한계
- 위협 모델(RPL-366, Owner 결정: 깜빡 방지 장치로 범위 확정): 대상은 협조적인 AI가 병합 전에 독립 검수를 깜빡하는 경우다. 이 훅과 `pr-finish` 확인은 그 실수를 막는 장치다.
- 범위 밖: 의도적인 셸 우회와 검수 기록 위조. 같은 머신의 AI가 검수 기록 파일을 직접 만들 수 있고, 셸 우회는 허용 목록으로 막는 데 한계가 있다. 실제 강제는 서버 측 필수 체크(별도 티켓)로 한다.
- 알려진 비용: 따옴표 밖 gh 단어와 병합 텍스트(merge, pulls/)가 같은 명령에 있으면 gh 호출이 아니어도 차단된다(예: `ls gh; git merge origin/master`). Codex 실행 경로에는 이 훅이 연결되지 않아 `pr-finish`를 거칠 때만 확인된다.
- 표준이 아닌 병합 API는 잡지 못한다: `gh api graphql` mergePullRequest, `POST .../merges` 등.
- 따옴표로 감싼 `"gh"`로 gh 개수를 상쇄하는 의도적 우회는 잡지 못한다(위협 모델 범위 밖).
- heredoc 본문 한 줄이 `gh pr merge`로 시작하면 명령으로 오인돼 차단된다(알려진 오탐).
- 읽기 전용은 지시 수준의 통제다. Reviewer는 git fetch와 gh api GET을 위해 Bash가 필요해서 도구 목록만으로 쓰기를 막을 수 없다. `disallowedTools`로 Write·Edit·NotebookEdit를 막고, Bash를 통한 쓰기 금지는 에이전트 지시와 이 Skill의 프롬프트에 의존한다.
- 검수 기록 병합 훅(RPL-366)은 Claude PreToolUse(Bash)에만 연결돼 있다. Codex에서는 `pr-finish`를 거칠 때만 검수 기록을 확인한다. gh 밖의 병합 호출(curl PUT 등)은 잡지 못한다. 허용 목록 밖의 gh 하위 명령(예: `gh pr close`, `gh pr review`)은 병합과 무관해도 차단된다. 목록은 훅 모듈 주석이 정본이다.
- 모델과 추론 강도는 활성 모델 정책을 따른다. 등급별 검수자의 정본은 비공개 모델 정책의 `review_grades`다. 공개 `config/review-policy.json`의 `legacy` 블록은 DEC-077 이행용이며 비공개 정책이 설치되면 제거한다. `independent-reviewer`의 frontmatter model·effort는 호출자가 아무것도 넘기지 않을 때만 쓰는 안전 기본값이다. 정책과 맞지 않으면 정책을 우선하고 에이전트 정의를 고친다.
