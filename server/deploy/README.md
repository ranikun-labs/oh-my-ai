# 원격 하네스 시범 서버 배포 (AWS Lambda Function URL)

`server/`의 MCP 서버를 개인 시범용으로 AWS Lambda Function URL에 올리는 스크립트다 (RPL-292).
스크립트는 `lambda-pilot.sh` 하나이고, 명령은 `deploy`, `status`, `stop`, `resume`, `delete-url`, `destroy`, `fetch-token`이다.
이 문서는 배포 절차가 아니라 **긴급 정지 절차**와 **각 단계가 실제로 하는 일**, 그리고 **알아 두어야 할 한계**를 적는다.
배포 후 연결 절차는 `docs/architecture/remote-harness-local-client-test.md` 13절을 본다.

## 먼저 알아 둘 사실

- 동시 실행 상한(reserved concurrency)은 비용 상한이 아니다. 동시에 돌 수 있는 실행 수를 제한할 뿐이고, 시간이 지나며 쌓이는 호출 비용은 막지 못한다.
- 비용 알림(Budgets)은 실시간이 아니다. 실제 비용이 기준을 넘은 뒤 알림이 늦게 올 수 있다.
- 비용 알림의 필터는 태그(`Project=remote-harness-pilot`)다. 이 태그를 비용 할당 태그로 켜야 동작하며, 켠 뒤 반영까지 최대 24시간 걸린다. 켜기 전 비용은 필터에 안 잡힌다. 태그가 붙지 않은 비용(예: 일부 데이터 전송)도 빠질 수 있다 (UNKNOWN: 실제 청구 항목별 태그 적용 범위는 실행 후 확인 필요).
- 태그 필터를 고른 이유: 이 계정에 다른 Lambda가 있어도 시범 비용만 본다. 대안인 Lambda 서비스 필터(`AWS Lambda`)는 계정 안의 모든 Lambda 비용을 합산하므로 더 넓게 잡히고, 다른 작업의 비용에도 알림이 울린다.
- 소유 확인: 스크립트는 `Project=remote-harness-pilot`과 `ManagedBy=script` 태그가 맞는 리소스만 고치거나 지운다. Budgets는 이름과 태그 필터(`TagKeyValue`)가 둘 다 맞아야 한다. 태그가 다른 리소스는 중단하고 건드리지 않는다.
- 조회 오류 구분: 리소스가 없다는 응답(ResourceNotFound·NoSuchEntity·NotFound)만 "없음"으로 본다. 권한 거부·조절·네트워크 오류는 모두 중단한다. 리전을 잘못 주면 함수가 없다고 나오고 0이 아닌 값으로 끝난다.
- 리전 이름: 역할(`<이름>-<리전>-exec`)과 Budgets 이름에 리전을 넣는다. 같은 이름의 역할 정책을 리전끼리 덮어쓰지 않게 하려는 것이다. Budgets는 계정 단위라서 필터(Project 태그)가 모든 리전의 시범 비용을 합산한다.
- 함수 URL은 공개(AuthType NONE)다. 공개 호출 권한은 두 개 추가한다(`lambda:InvokeFunctionUrl`과 `lambda:InvokeFunction --invoked-via-function-url`). 둘 다 delete-url과 destroy에서 지운다. 인증은 서버 코드의 고정 토큰(Bearer)이 맡는다. 토큰이 새면 누구나 도구를 호출할 수 있으므로, 토큰은 Lambda 환경변수와 Owner 로컬 파일 외 어디에도 두지 않는다.
- `deploy`는 동시 실행 값을 바꾸지 않는다. 기존 함수가 정지(0) 상태면 시작 전에 중단하고 코드를 올리지 않는다. 배포 도중 정지가 들어와도 끝에서 0을 그대로 두고 실패로 끝낸다. 정지를 풀려면 `resume`을 명시적으로 실행한 뒤 `deploy`를 다시 돌린다. 함수가 새로 만들어질 때만 동시 실행 2가 초기값으로 들어간다.
- 배포 후 함수 Description이 `src=<배포한 git HEAD 전체 SHA>`인지 확인한다. Description은 마지막으로 성공한 설정 갱신이 적은 기록이다. 코드 해시(CodeSha256) 대조는 다음 단계다.
- 함수 URL 호스트는 만든 뒤에야 정해진다. 그 전까지 허용 호스트가 비어 있어 서버는 모든 요청에 고정 500을 돌려준다(fail closed). 배포 마지막 단계에서 호스트를 넣으면 정상 응답한다.
- 함수 URL 공개 호출 권한은 위 목록의 두 개(`lambda:InvokeFunctionUrl`, `lambda:InvokeFunction --invoked-via-function-url`)를 모두 추가한다. 두 권한 중 하나라도 빠지면 호출이 403이 될 수 있다 (UNKNOWN: 두 권한만으로 충분한지 실행 전 공식 문서 확인 필요. 런북 13절의 401 확인으로 판별한다).
- 신규 계정은 계정 동시 실행 한도가 낮아 reserved concurrency 설정이 실패할 수 있다 (UNKNOWN: 실제 계정 한도는 실행 전 확인 필요). 실패하면 스크립트는 중단하고 이미 만든 리소스 목록을 보여준다. resume 후 `deploy`하면 이어서 맞춘다.
- 기존 함수의 동시 실행이 설정돼 있지 않으면(None) `deploy`는 중단한다. `resume`으로 값을 설정한 뒤 다시 `deploy`한다(시범 함수는 옵션 없이 2, 시범 함수가 아니면 `--reserved-concurrency`가 필수이며 공개 함수는 5). AWS 조회 실패로 중단된 경우에는 `resume`하지 않는다(값을 모르는 상태이므로 먼저 권한·네트워크를 확인한다).

## 긴급 정지 절차

순서대로 한다. 각 단계는 앞 단계보다 강하다.

| 단계 | 명령 | 하는 일 | 되돌리기 |
|---|---|---|---|
| 1. 정지 | `lambda-pilot.sh stop --account <ID>` | 동시 실행을 0으로 바꾼다. 새 요청은 Lambda 단계에서 거부된다(429). 함수·URL·토큰은 그대로다. 확인 질문 없이 바로 실행한다. | `resume` (시범 함수는 동시 실행 2, 시범 함수가 아니면 `--reserved-concurrency` 필수, 공개 함수는 5) |
| 2. URL 제거 | `lambda-pilot.sh delete-url --account <ID>` | Function URL과 공개 호출 권한을 지운다. 외부에서 주소로 접근할 길이 없어진다. 함수와 토큰은 남는다. | `deploy` 재실행 (새 URL이 생기며 주소가 바뀐다) |
| 3. 완전 삭제 | `lambda-pilot.sh destroy --account <ID>` | 함수·URL·로그 그룹(로그 포함)·역할·Budgets를 지운다. 함수를 먼저 지우고 다시 조회해 확인한 뒤에만 역할과 Budgets를 지운다. `DESTROY <이름> <리전>` 문구를 입력해야 실행하고, `--yes`로 생략할 수 있다. | 되돌릴 수 없다. 다시 쓰려면 `deploy`로 새로 만든다. |

- 토큰을 폐기해야 하면 3단계 뒤에 Lambda 쪽에 남은 값이 없는지 `status`로 확인한다. 새 토큰은 다음 `deploy`에서 만들어진다.
- 로컬 토큰 파일(`~/.config/remote-harness/pilot-token`)은 스크립트가 지우지 않는다. 정지 뒤에 직접 지운다.
- 클라이언트 쪽 등록(`claude mcp remove`, `codex mcp remove`)은 런북 9절을 따른다. 스크립트 범위 밖이다.

## GitHub Actions 배포

Owner가 장기 AWS 키 없이 `.github/workflows/remote-harness-lambda-deploy.yml`로 배포·정지할 수 있다. 승인 버튼(Required reviewers)은 없다. **master 병합만으로는 배포되지 않는다(RPL-459).** 배포·정지·재개는 Owner가 workflow를 직접 실행(`workflow_dispatch`)할 때만 돈다. 배포 로직은 `lambda-pilot.sh` 하나만 쓴다.
**`destroy`와 `delete-url`은 이 workflow에 없다.** 파괴적 작업은 계속 Owner 로컬에서만 한다. 배포 역할에도 삭제 권한이 없다.

### 처음 한 번만 (Owner)

1. AWS 콘솔 CloudFormation에서 `github-oidc-deploy-role.yaml`로 스택을 만든다. 파라미터는 `FunctionName`(기본 `ranikun-remote-harness-pilot`), `Region`(기본 `ap-northeast-2`), `CreateOidcProvider`, `CreateExecRole`(기본 `true`, 5번 참고)다. 계정에 GitHub OIDC 공급자가 이미 있으면 `false`로 하고 `ExistingOidcProviderArn`을 채운다. IAM 리소스 생성 확인란을 체크한다.
2. 스택 출력 `DeployRoleArn`을 복사한다.
3. GitHub 저장소 Settings → Environments → `lambda-pilot`을 만들고 아래를 설정한다.
   - Required reviewers: **설정하지 않는다** (승인 버튼 없음). 배포 승인은 Owner가 Run workflow로 `deploy`를 고르는 행위다. 병합만으로는 배포되지 않는다.
   - Deployment branches: master만 (Selected branches). **필수다.** 다른 브랜치가 이 environment로 실행되는 것을 막는 것은 이 규칙이다. workflow의 `master` 조건만으로는 막을 수 없다. 다른 브랜치가 workflow 파일을 고쳐 그 조건을 빼면 environment 토큰을 받을 수 있으므로, 이 규칙이 실제 차단선이다.
   - Environment variables(secrets가 아니다): `AWS_DEPLOY_ROLE_ARN`, `AWS_REGION`, `AWS_ACCOUNT_ID`
4. 이 역할은 `GitHubOidcSubject` 파라미터와 정확히 같은 sub의 실행만 맡을 수 있다. 기본값은 이 조직의 불변 ID 형식 `repo:ranikun-labs@211108135/oh-my-ai@1253020391:environment:lambda-pilot`이다(기본 클레임을 쓰는 조직이라면 `repo:<owner>/<repo>:environment:lambda-pilot`). `AssumeRoleWithWebIdentity`가 `Not authorized`로 실패하면 먼저 이 값과 조직의 실제 sub 형식을 비교한다. 다른 environment와 fork PR은 sub 값이 달라 거부된다. 같은 environment를 쓰는 다른 브랜치는 sub로 구분되지 않으므로 위의 배포 브랜치 규칙이 막는다. 후속 강화 후보(미구현): OIDC sub에 `job_workflow_ref`를 넣는 sub 커스터마이징 (https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect#customizing-the-token-claims).
5. 실행 역할(`<이름>-<리전>-exec`)은 이 스택이 만든다. 배포 역할은 IAM 쓰기 권한이 없고, workflow는 `lambda-pilot.sh deploy --skip-role-write`로 이 역할을 읽기만 한다. 역할이 없거나 소유 태그가 다르면 아무것도 바꾸기 전에 중단한다. 스택이 만든 역할은 `destroy`가 지우지 않는다. 지우려면 스택을 삭제한다.
   - 이미 로컬 `lambda-pilot.sh deploy`로 배포해 이 역할이 있으면 `CreateExecRole=false`로 스택을 만든다. 같은 이름의 역할을 스택이 또 만들려 하면 AlreadyExists로 실패하기 때문이다. 기존 역할은 소유 태그(`Project=remote-harness-pilot`, `ManagedBy=script`)가 이미 맞으므로 그대로 쓸 수 있고, `--skip-role-write`가 그 역할을 읽기만 한다. 배포 역할 권한은 두 모드에서 같다.
   - `destroy` 동작은 모드마다 다르다. 로컬에서 만든 역할(`CreateExecRole=false`)은 로컬 `destroy`가 지운다. 스택이 만든 역할(`true`)은 `destroy`가 건너뛰고, 스택을 삭제해야 지워진다.
6. Budgets(비용 알림)는 CI가 만들지 않는다(`--budget-email`을 주지 않는다). 필요하면 Owner가 로컬에서 `deploy --budget-email <주소>`를 한 번 실행한다.
7. (선택) master 브랜치 보호에 필수 리뷰를 걸면 병합 자체가 게이트가 된다. 그러면 아래 "알려진 한계"의 병합 경로가 리뷰로 막힌다. 설정 여부는 Owner가 정한다.

### 실행

Actions 탭 → "Remote harness Lambda pilot deploy" → Run workflow(master) → `action` 선택. 승인 버튼 없이 바로 실행된다.
`status`·`stop`·`resume`·`deploy`는 수동 실행 시 즉시 돈다.

| action | 하는 일 |
|---|---|
| `status` (기본) | 상태 조회. 변경 없음 |
| `deploy` | 배포. 끝나면 토큰 없는 `POST /mcp`가 401인지, 동시 실행이 2인지 확인하고 아니면 실패한다 |
| `stop` | 긴급 정지(동시 실행 0). `resume`과 같은 제어 그룹(`remote-harness-lambda-control`)을 써서 `deploy`에 밀려 취소되지 않는다. 제어 그룹 안에서 대기 중인 실행은 가장 최근 것으로 대체된다. 러너 대기 시간은 있다. 가장 빨리 거는 길은 로컬 `lambda-pilot.sh stop`이다 |
| `resume` | 정지 해제(동시 실행 2) |

master 병합은 배포하지 않는다(RPL-459). 병합된 `server/**`, `contracts/**`, `scripts/lib/**`, `config/knowledge-repos.json` 변경은 Owner가 `deploy`를 실행하기 전까지 운영 함수에 올라가지 않는다.
- 병합된 소스와 배포된 코드는 달라질 수 있다. 병합을 여러 번 해도 배포본은 마지막으로 `deploy`한 시점의 소스다.
- 배포본 확인: 마지막 `deploy` 실행 로그의 `배포 SHA 확인 통과: src=<SHA>` 줄을 `git rev-parse origin/master`와 비교한다. 다르면 병합만 되고 배포되지 않은 변경이 있다. `status`는 SHA를 출력하지 않으므로 이 확인에 쓰지 않는다.
- `deploy` 실행은 끝에 토큰 없는 `POST /mcp` 401, 동시 실행 2, 함수 Description의 SHA를 검증한다. 정지 중이면 deploy가 중단하고 summary에 사유를 남기며, job은 실패로 끝난다.
`deploy`는 정지(`stop`) 상태를 풀지 않고, 정지 중이면 중단한다. 정지를 풀려면 `resume`을 쓴다. `stop`과 `deploy`가 겹쳐도 정지는 유지된다: `deploy`는 시작·코드 업로드 직전·끝에서 동시 실행을 다시 읽고, 0이면 중단하거나 0을 그대로 둔다.
`stop`과 `resume`은 같은 제어 그룹이라 순서가 뒤집히지 않는다. `deploy`와 `resume`이 겹쳐도 `deploy`는 기존 함수에 양수 동시 실행을 쓰지 않는다.
정지 해제 뒤에는 `resume` 후 `deploy`를 다시 실행해 401·동시 실행 2·Description SHA를 검증한다.

### 토큰

- workflow는 토큰을 출력하지 않고 `fetch-token`도 쓰지 않는다. 토큰은 첫 `deploy`에서 스크립트가 만들어 Lambda 환경변수에 둔다.
- 다만 재배포 때 토큰을 유지하려고, 스크립트가 기존 환경변수를 CI job 안에서 메모리와 600 임시 파일로 읽는다. 배포 역할은 이 값을 읽고 바꿀 수 있다.
- 토큰이 필요하면 Owner가 로컬에서 `lambda-pilot.sh fetch-token --account <ID>`를 실행하거나 Lambda 콘솔의 환경변수에서 본다.
- 계정 ID는 저장소에 적지 않고 environment 변수로만 둔다. Job summary에는 함수 이름과 검증 결과만 나온다. URL 호스트는 로그에서 가린다. 스크립트가 호스트를 알게 된 즉시(출력 전) `::add-mask::`를 내고, 검증 단계도 한 번 더 가린다.

### 알려진 한계

- 배포 역할은 함수 코드와 환경변수를 올리고 읽을 수 있다. 배포로 이어지는 경로는 두 가지뿐이다: master 병합(리뷰는 master 브랜치 보호 설정에 따른다) 또는 저장소 쓰기 권한자의 수동 실행(workflow_dispatch). 둘 다 추가 승인 없이 즉시 실행된다. 이 경계의 방어선은 다음과 같다.
  1. master 병합 (리뷰 필수 여부는 브랜치 보호 설정에 달려 있다).
  2. 배포 브랜치는 master만 허용하고, OIDC 신뢰 정책은 environment `lambda-pilot`의 정확한 subject로 제한한다.
  3. 배포 역할에는 IAM 쓰기·삭제 권한이 없다. 그래서 피해 범위는 이 함수와 그 토큰으로 한정된다.
- 알려진 한계: 승인 버튼(reviewer)이 없으므로, master에 도달한 커밋은 두 번째 확인 없이 배포된다. 자동 실행은 위 경로 변경으로 시작되지만, 배포 대상은 경로 필터와 무관하게 실행 시점의 master 전체다 (checkout에 ref를 지정하지 않는다).
- 알려진 한계: 수동 실행(`status`·`deploy`·`stop`·`resume`)은 저장소 쓰기 권한이 있으면 누구나 즉시 실행할 수 있다. 이 문서의 전제는 쓰기 권한이 Owner로 제한되어 있다는 것이다.
- 알려진 한계: 이 수정(RPL-372) 이전 실행 로그에 찍힌 URL 호스트는 지워지지 않는다. 지우려면 Owner가 이전 run 로그를 삭제하거나, `delete-url` 후 `deploy`로 URL을 새로 발급해야 한다.
- 토큰 노출 범위는 RPL-282 로그인으로 대체한다. 토큰·Secrets Manager 변경은 이 문서의 범위 밖이다.

## 명령 요약

| 명령 | 동작 |
|---|---|
| `deploy` | git HEAD의 추적 파일로 패키지(운영 의존성, `server/`·`scripts/lib/`·`contracts/`·`config/knowledge-repos.json`)를 만든다. 패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있으면 배포하지 않는다. 먼저 기존 리소스의 소유 태그를 전부 확인하고, 올리기 전에 같은 패키지로 실행 점검(tools/list에 knowledge_resolve 포함, tech_hive_check_draft, model_policy)을 한다. 점검이 실패하면 배포하지 않는다. 역할·로그 그룹(시범 배포 기준: 새로 만들 때 보관 7일, OAuth 모드는 14일. 이미 있는 그룹의 보관 기간은 바꾸지 않고, 보관 기간이 없는 자기 소유 그룹에만 설정한다. OAuth 배포 도구(`oauth-lambda-deploy.sh`)는 기존 그룹을 바꾸지 않는다)·함수(nodejs22.x, arm64, 256MB, timeout 10초)·동시 실행 2·Function URL·공개 권한·허용 호스트·Budgets 순으로 맞춘다. 같은 명령을 다시 실행해도 결과가 같다. 토큰은 처음에만 만들고 이후에는 기존 값을 유지한다. |
| `status` | 함수 상태, 토큰 설정 여부(값은 가림), 허용 호스트, 동시 실행, URL, 로그 보관, Budgets 존재 여부를 보여준다. |
| `stop` / `resume` | 동시 실행을 0으로 / 지정한 값으로 바꾸고 값을 다시 읽어 확인한다. 공개 함수는 `--reserved-concurrency 5`를 지정한다. 시범 함수가 아닌 이름은 `resume`과 최초 생성에 옵션이 필수다. |
| `delete-url` | URL과 공개 권한을 지운다. |
| `destroy` | 위 긴급 정지 3단계. 지우기 전에 모든 리소스의 소유 태그를 확인하고, 하나라도 맞지 않으면 아무것도 지우지 않는다. |
| `fetch-token` | 함수 환경변수의 토큰을 `~/.config/remote-harness/pilot-token`(권한 600)에 쓴다. stdout에는 아무것도 쓰지 않는다. |

`--reserved-concurrency N`은 1~10의 정수만 받는다(0·빈 값·앞자리 0·부호 불가). 최초 생성(`deploy`)과 `resume`에만 쓰며, 재배포와 `stop`에 주면 거부한다. 시범 함수의 기본값은 2다.

공통 옵션: `--account`(필수, 또는 `LAMBDA_PILOT_ACCOUNT`), `--region`(기본 `ap-northeast-2`), `--profile`, `--name`(기본 `ranikun-remote-harness-pilot`).
Budgets: `--budget-email`(없으면 건너뛰고 경고), `--budget-low`(기본 1 USD), `--budget-high`(기본 5 USD).

## 비밀 취급

- 토큰은 stdout·stderr·명령행 인자·로그에 나오지 않는다. 환경변수 값은 umask 077 임시 파일(`file://`)로 넘기고 종료 시 지운다.
- Lambda의 create·update 응답은 환경변수 값을 돌려주므로, 그 출력은 버린다.
- `set -x`를 쓰지 않는다. 시험(`scripts/test-lambda-pilot-script.mjs`)이 이를 확인한다.
- 계정 ID와 Budgets 이메일은 저장소에 적지 않는다. 이메일은 `--budget-email` 인자로만 받는다. 이메일 형식은 시작 직후 검사하고, 형식이 틀리면 AWS를 부르지 않는다.
- AWS CLI의 `cli_history`가 켜져 있으면 명령 응답이 `~/.aws/cli/history`에 남을 수 있다. 응답에는 Lambda 환경변수 값이 들어 있을 수 있으므로, 이 기능을 켜 둔 상태에서 deploy하지 않는다 (UNKNOWN: 이 기능이 켜졌는지 실행 전 확인 필요).

## 시험

`scripts/test-lambda-pilot-script.mjs`가 가짜 `aws`·`npm`·`zip`·`openssl`을 PATH 앞에 두고 호출 인자를 기록해 검증한다. AWS를 실제로 호출하지 않는다.
검증 항목: 토큰 비노출, 계정 불일치 시 중단, stop·resume 값, destroy 확인 문구, Budgets 이메일 없음 건너뜀, 재배포 시 토큰 유지, fetch-token 권한, 중간 실패 시 리소스 목록.
실제 AWS 배포와 실제 URL 호출은 이 시험에 없다 (NOT_RUN: Main이 검수 후 dev 계정에서 실행한다).

## GitHub 읽기 토큰 (선택, knowledge_resolve)

- 시범 단계는 공개 레포 읽기 전용 fine-grained PAT를 쓴다(Owner 결정 2026-12-08). 외부 사용자 단계에서 GitHub App으로 바꾼다.
- 저장소 secret 이름: `OHMYAI_GITHUB_TOKEN`. 등록 위치: GitHub 저장소 Settings → Secrets and variables → Actions → New repository secret. 값은 Owner가 직접 넣는다. 이 문서와 코드·로그에는 값을 쓰지 않는다.
- PAT 권한: Resource owner는 대상 조직/계정, Repository access는 Public repositories, Permissions는 Contents: Read-only 하나만. 만료일을 짧게(예: 90일) 잡는다.
- 전달 경로: 워크플로(`remote-harness-lambda-deploy.yml`)의 "Run lambda-pilot.sh" 단계 env → `lambda-pilot.sh deploy`가 함수 환경변수 `OHMYAI_GITHUB_TOKEN`으로 넣는다.
  - 실행 환경에 값이 있으면 그 값으로 설정한다.
  - 값이 없으면 함수에 이미 있는 값을 유지한다.
  - 둘 다 없으면 넣지 않는다. 도구는 비인증으로 동작하고 공개 레포 한도(낮음)를 쓴다.
  - 값은 600 권한의 임시 환경변수 파일로만 전달하고 stdout·stderr·로그에 쓰지 않는다. 형식이 영숫자·밑줄이 아니면 중단한다.
- 회전: 새 PAT를 만든 뒤 같은 이름으로 secret을 덮어쓰고, deploy를 다시 실행한다. 옛 PAT는 GitHub에서 폐기한다. deploy가 함수 환경변수를 다시 쓰므로 Owner가 함수 값을 따로 고칠 필요는 없다.

## 공개 베타 설정 (허용 목록 3개, Beta 모드, 지식 도구 노출 게이트)

- 두 값은 secret이 아니다. 저장소 Actions **변수**(Settings → Secrets and variables → Actions → Variables)로 준다. 값은 이 문서와 스크립트 출력에 쓰지 않는다. (Actions 실행 화면의 환경 변수 머리말에는 보인다.)
  - `OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST`: 공개로 읽을 `owner/repo` 목록, 쉼표로 구분.
  - `OH_MY_AI_BETA_MODE`: `1` 또는 `true`면 Beta 모드(허용 목록 3개(`BETA_TOOL_NAMES`: `harness_route`, `harness_procedure`, `harness_check`)만 노출). `harness_check`는 요청마다 Worker를 실행한다. 그 밖의 켜진 값도 켠 것으로 본다.
  - `OHMYAI_KNOWLEDGE_TOOL` (RPL-357, 노출 게이트): 값이 정확히 `on`일 때만 `knowledge_resolve`를 등록한다. 베타 배포에는 설정하지 않는다. 현재 `lambda-pilot.sh`와 workflow는 이 값을 함수에 넘기지 않는다. 넘기는 것은 운영 설정 변경이므로 Owner Gate다.
  - 문서 허브 도구는 별도 스위치로 정한다(`OHMYAI_DOCUMENT_HUB_TOOLS`, RPL-633, 기본 꺼짐). 켜면 Beta 모드에서도 보인다.
- 전달 경로: 워크플로 job `env`의 `vars.*` → `lambda-pilot.sh deploy`가 함수 환경변수로 넣는다. 배포마다 값을 다시 쓰므로, 실행 환경 값이 비면 함수에 이미 있는 값을 유지한다. 그래서 배포해도 설정이 사라지지 않는다.
- 빈 허용 목록 거부: 실행 환경 값과 함수 값이 모두 없으면 배포를 AWS 쓰기 전에 중단한다. 빈 목록이면 `knowledge_resolve`가 모든 레포를 거부하기 때문이다(조용한 전면 거부 방지).
  - 의도한 빈 목록이면 로컬에서 `ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1`을 주고 deploy를 실행한다. workflow에는 이 변수를 연결하지 않는다.
- 형식 검사: 허용 목록은 `owner/repo` 쉼표 목록만 받고, Beta 값은 영숫자만 받는다. 어긋나면 AWS를 바꾸기 전에 중단하고 값을 출력하지 않는다.
- 주의: 이 설정을 넣기 전에 허용 목록이 없는 함수를 재배포하면 중단한다. 먼저 `OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST` 변수를 설정한다.
- 패키지 점검(RPL-357, `lambda-pilot.sh`의 `smoke_check_package`와 `scripts/deploy/build-package.sh --smoke`): 점검 프로세스 안에서만 `OHMYAI_KNOWLEDGE_TOOL=on`을 주고 ON 상태에서 `knowledge_resolve`가 목록에 있는지 확인한다. 같은 점검에서 플래그 없는 OFF 상태도 확인한다. OFF에서는 목록에 `knowledge_resolve`가 없고, 직접 호출은 `알 수 없는 도구: knowledge_resolve`로 거부돼야 한다.
- 운영 함수 환경 갱신 파일(`write_env_file`)에는 `OHMYAI_KNOWLEDGE_TOOL`을 넣지 않는다(정적 시험으로 고정). 운영 베타 함수는 OFF가 정상 상태다. 운영 함수에서 이 플래그를 켜는 것은 별도 Owner 결정이며 이 변경의 범위가 아니다.
- `OHMYAI_KNOWLEDGE_TARBALL`(RPL-294, 압축 묶음 읽기, 기본 꺼짐)도 배포 스크립트와 workflow가 함수에 넘기지 않는다(정적 시험으로 고정). 켜는 것은 별도 Owner 결정이다.

## RevokeRetry 예약 실행 (RPL-448 M-20, 계약 §17.2.c.1)

- 코드: `server/oauth/scheduled-drain.mjs`(처리), `scheduled-event.mjs`(이벤트 판정), `lambda-handler.mjs`(진입 분기). 예약 이벤트만 drain 분기로 간다. HTTP 형태 이벤트는 예약 필드가 있어도 도달하지 않는다.
- Scheduler 입력 모양(고정): `{"source":"aws.scheduler","task":"revoke-retry-drain"}`
- 스위치: `OAUTH_REVOKE_RETRY_ENABLED`. 정확히 `true`일 때만 처리한다. 기본은 꺼짐이며, 꺼져 있으면 예약이 불러도 저장소를 읽거나 쓰지 않고 `revoke_retry_disabled` 로그만 남긴다. `oauth-lambda-deploy.sh`는 이 값을 주지 않으면 함수의 현재 상태를 유지하고, `false`로 끈다.
- 켜는 순서: 색인 → 실행 역할의 색인 `Query` 권한 → 스위치 `true` → 예약 생성. 색인이나 권한이 없으면 실행이 실패로 끝난다.
- 주기: 15분(§17.5a). 실행당 상한 50건, 20초, 쓰기 10건/초. 함수에 남은 시간이 더 짧으면 그보다 2초 먼저 멈추고 남은 후보를 다음 실행으로 넘긴다.
- 차례: 한 표식의 토큰 정리는 100개씩 나눠 하고 다음 표식으로 넘어간다. 정리가 남으면 본 위치(`cleanupAfter`, 토큰 해시 키)와 다음 시각을 표식에 저장하고, 그 뒤부터 이어 간다. 소비된 갱신 토큰은 재사용 탐지 증거라 지우지 않으며 삭제도 보내지 않는다.
- 색인: `oauth-state` 의 sparse GSI `revoke-retry-index`(PK `retryPending` S = `"1"`, SK `nextAt` N, KEYS_ONLY). 인프라(색인·권한·예약) 생성은 platform-infra 몫이다. 실제 AWS에서의 동작은 확인하지 않았다(NOT_RUN).
- 구조화 로그(한 줄 JSON):
  - `revoke_retry_run`: `processed`, `deferred`, `stuck`, `alarmFailed`, `done`, `absent`, `failed`, `throttled`, `raced`, `invalidScope`, `postponed`(정리가 남아 위치를 저장하고 넘긴 표식), `postponeFailed`, `lastError`(마지막 실패의 오류 이름), `candidates`, `pages`, `stoppedBy`
  - `revoke_retry_failed`: 실행 전체가 실패했다. 호출도 실패로 끝나 Lambda `Errors`에 잡힌다. 오류 이름만 남기고 원문은 남기지 않는다.
  - `revoke_retry_mark_failed`: 폐기 재시도 기록을 저장하지 못했다(RPL-517). 예약 실행이 아니라 요청을 처리하다가 남긴다. `errorName`(오류 종류)만 남긴다. 알림일 뿐이며 자동으로 복구하지 않는다.
  - `revoke_retry_invalid_scope`: 재시도 이유나 범위가 불완전한 표식이다. 폐기도 삭제도 하지 않고 다음 시각만 1시간 미룬다. `grantIdHash`만 남긴다. 사람이 확인해야 한다.
  - `revoke_retry_stuck`: 시도 5회 이상, 표식당 1회. `grantIdHash`만 남긴다.
- 경보 지표(제안):
  - 주 경보: `revoke_retry_run` 로그의 `stuck > 0` 또는 `invalidScope > 0`. 실행마다 다시 계산되므로 경보 기록이나 해제가 실패해도 영구히 빠지지 않는다.
  - 보조 지표: 로그 메트릭 필터 `revoke_retry_stuck` 발생 수(표식당 1회). 경보 기록이 실패하면 빠질 수 있어 보조로만 쓴다.
  - Lambda `Errors` 알람, 미실행 알람(N시간 지속, N은 인프라 PR에서 정한다). 이 함수는 HTTP 요청도 처리하므로 함수의 `Invocations`만으로는 예약이 멈춘 것을 알 수 없다. `revoke_retry_run` 로그 건수가 N시간 동안 0인지로 본다.
- 운영 전제:
  - 쓰기 제한은 요청 건수 기준이며, 항목 1KB 이하를 가정한다. DEV에서 실측한다.
  - 20초와 쓰기 제한은 실행 한 번 안에서만 지키는 상한이다. 여러 실행이 겹치면 합산은 넘을 수 있다.
  - 지금 함수 제한 시간은 10초(`oauth-lambda-deploy.sh`)라서 실행 한 번은 약 7초까지만 처리한다(여유 2초와 진행 위치 저장 1초를 뺀다). 계약의 20초는 상한이므로 어기지 않으며, 남은 후보는 다음 실행이 처리한다. 20초를 모두 쓰려면 함수 제한 시간을 22초보다 길게 잡아야 한다. HTTP 요청에도 적용되는 값이라 별도로 정한다.
  - 예약 실행 경로의 비동기 재시도는 0회로 설정한다(인프라가 적용한다). 실패한 표식은 다음 예약이 다시 처리한다.
- 인프라 적용 전 확인: `retryPending`이 없는 기존 표식이 0건인지 확인한다. 0건이 아니면 Owner 승인을 받아 일회성 변환을 한 뒤 색인을 적용한다.

## OAuth Lambda 배포 경로 (기본 꺼짐, RPL-521)

- 스크립트: `server/deploy/oauth-lambda-deploy.sh`. `--enable` 또는 `OAUTH_LAMBDA_ENABLE=1`이 없으면 아무것도 하지 않는다 (AWS 호출 0건).
- MCP 배포(`lambda-pilot.sh`)와 그 CI workflow는 바꾸지 않았다. 함수 이름은 `<이름>-oauth`, 핸들러는 `server/oauth/lambda-handler.handler`다.
- 공개 URL을 만들지 않는다. 외부 노출은 후속 PR의 커스텀 도메인 경로에서 한다.
- 연결 해제 설정(`OAUTH_DISCONNECT_ENABLED`·`OAUTH_ORIGIN`·`OAUTH_DISCONNECT_RETURN_URL`·`OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES`)은 주지 않으면 함수에 있던 값을 유지한다. 켜기·끄기는 `true`·`false`를 명시할 때만 되고, 바뀌는 항목은 첫 쓰기 전에 알린다(값은 출력하지 않는다). `OAUTH_CHATGPT_CLIENT_ID`·`OAUTH_RECONSENT_URL`도 같은 규칙이다. 규칙은 `OAUTH-LAMBDA.md` §5에 있다.
- 연결 해제 켜기 조건의 원문은 harness-foundation-docs의 `docs/contracts/backend-service-foundation/platform-v2-auth-contract.md` §10.2.a(P1–P4)에 있다. 네 조건이 모두 닫히고, 백링크 점검 PASS 기록과 Owner 승인이 있어야 켠다. 현재 상태값은 여기에 복사하지 않는다.
- 연결 해제는 스위치가 켜져도 `OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES`에 있는 계정만 처리한다. 값이 없거나 틀리면 연결 해제만 503으로 닫힌다.
- 켜기와 허용 계정 변경 명령에는 `OAUTH_DISCONNECT_ACTIVATION_CONFIRM=backlink-pass-owner-approved`(사람 확인 표시, PASS 증명 아님)가 필요하다. 허용 계정이 `all`이면 다른 문구를 요구한다(`OAUTH-LAMBDA.md` §5). 스크립트는 점검 기록과 승인을 검사하지 않는다.
- 끄기는 명시 `OAUTH_DISCONNECT_ENABLED=false`일 때 함수에서 이어받은 깨진 연결 해제 주소, 깨진 허용 계정, 깨진 재동의 주소를 뺀다. ChatGPT 클라이언트 ID는 `OAUTH_CHATGPT_CLIENT_OFF=true`로 뺀다(깨진 값도 뺀다). 환경 조회가 실패하면 끌 수 없고 중단한다(`OAUTH-LAMBDA.md` §5).
- 실행 역할·배포 역할 정책 초안과 근거 표는 `server/deploy/OAUTH-LAMBDA.md`에 있다. 전부 Owner 게이트이고 아직 적용하지 않았다.
- 시험: `scripts/test-oauth-lambda-deploy.mjs` (가짜 aws, AWS 호출 없음).

## MCP OAuth 설정 배포 (RPL-545, 기본 꺼짐)

MCP 함수가 OAuth Access Token을 DynamoDB로 검증하게 하는 설정을 `lambda-pilot.sh`로 넣고 유지한다. 재배포해도 OAuth 값이 지워지지 않는다. 새 배포 시스템은 없다.

- 켜는 방법: 환경변수 `OAUTH_MCP_AUTH=on`과 아래 4개(값은 DEV 운영 설정에서 받는다, 코드·문서에 실제 값을 적지 않는다). 함수 이름은 `--name`으로, 실행 역할은 `--role-arn`으로 직접 준다. 기본값이 없다.
  - `OAUTH_RESOURCE_ID`: MCP 주소 (https, query·fragment 없음)
  - `OAUTH_RESOURCE_METADATA_URL`: Protected Resource Metadata 주소 (https)
  - `OAUTH_TOKEN_TABLE`, `OAUTH_ACCOUNT_STATUS_TABLE`: DynamoDB 테이블 이름
- 선택 값 `OAUTH_ISSUER`(발급자 https origin, OAuth 함수와 같은 값, RPL-547): 있으면 MCP 함수가 `GET /.well-known/oauth-protected-resource`와 `GET /.well-known/oauth-protected-resource/mcp`에서 Protected Resource Metadata 문서를 낸다. 공개 읽기 전용 문서 2개뿐이다. 없으면 두 경로는 404다. 형식이 틀리면 쓰기 전에 중단한다. API Gateway 뒤에서는 이 두 GET 라우트가 MCP 함수로 연결돼야 문서가 보인다. 라우트는 이 스크립트가 만들지 않는다.
- 실행 역할은 `--role-arn`으로 이미 있는 역할을 지정한다(예: platform-infra U-10 `mcp_resource` 역할). 지정하면 스크립트는 역할을 만들거나 정책을 쓰지 않고, `destroy`도 그 역할을 지우지 않는다. 이 역할에는 토큰 검증용 DynamoDB 읽기 권한이 있어야 한다. 이 스크립트는 그 권한을 확인하지 않는다(Owner 확인 필요).
- 쓰기 전 거부: 켜진 상태에서 `OAUTH_MCP_AUTH`와 위 필수 값 4개 중 하나가 없거나 형식이 틀리거나, `--role-arn`·`--name`이 없으면 AWS 쓰기 없이 중단한다. 역할 계정이 `--account`와 다르면 AWS를 부르기 전에 중단한다.
- 끄기: `OAUTH_MCP_AUTH=off`로 배포하면 OAuth 키를 넣지 않는다. 플래그를 주지 않으면 함수에 있던 설정을 유지한다.
- 문서 허브 (RPL-633, 발효 전, 기본 꺼짐): `OAUTH_DOCUMENT_SCOPES`, `OHMYAI_DOCUMENT_HUB_TOOLS`(둘 다 `on` 또는 `off`), `OHMYAI_DOCUMENT_HUB_FUNCTION`(함수 이름), `OAUTH_DOCUMENT_SCOPES_SINCE`(기준 시각, epoch 초 10자리)를 환경변수로 준다. 주지 않으면 함수에 있던 값을 유지한다.
  - OAuth 배포는 꺼짐→켜짐과 새 함수 켜기에 `OAUTH_DOCUMENT_NOTICE_DATE=YYYY-MM-DD`(공개한 개인정보 안내의 시행일)도 준다. 기준은 UTC 날짜이고 오늘 이전이거나 오늘이어야 한다. 이미 켜진 재배포와 끄기에는 필요 없다. 이 값은 함수 환경에 넣지 않는다.
  - 허용 계정 목록 `OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES` (RPL-633): 계정 해시의 쉼표 목록이다. 값은 `sha256("devai-document-hub-allow-v1:" + accountId)`의 소문자 16진수 64자이며, 연결 해제 목록(`devai-disconnect-allow-v1:`)과 접두사가 다르다. 문서 권한이나 도구를 켤 때 두 함수(OAuth, MCP) 모두에 같은 값을 준다. 값이 없거나 하나라도 형식이 틀리면 AWS를 바꾸기 전에 멈춘다. `all`은 받지 않는다. 목록 밖 계정은 스위치를 켜도 문서 도구와 권한이 열리지 않는다. 로그에는 값 없이 "허용 계정 N개"만 적는다. 목록에서 뺀 계정은 기존 토큰과 갱신에서도 문서 권한을 잃는다.
  - 시범 배포(lambda-pilot.sh)의 `--document-notice-date YYYY-MM-DD`는 문서 도구를 처음 켜거나 `OHMYAI_DOCUMENT_HUB_FUNCTION`을 바꿀 때 필요하다. 기준은 UTC 날짜이고(한국 시간 날짜와 하루 차이가 날 수 있다), 오늘 이전이거나 오늘이어야 한다. 도구 스위치·문서 권한·OAuth 모드·함수 이름이 모두 같은 재배포는 면제된다.
  - 쓰기 전 거부: 도구만 켜고 권한이나 함수 이름이 없을 때, OAuth가 꺼졌는데 둘 중 하나가 켜져 있을 때, 형식이 틀릴 때, `OAUTH_DOCUMENT_*`·`OHMYAI_DOCUMENT_*` 중 스크립트가 모르는 설정이 있을 때 중단한다.
  - 기준 시각: 꺼짐에서 켤 때 필수이고 OAuth 함수와 같은 값을 준다. 켜진 동안 앞으로 되돌릴 수 없다. 권한을 끄면 함께 지운다.
  - 배포 중 변경: 코드나 설정을 쓰기 직전에 다시 읽어, 시작할 때와 다르면 덮지 않고 멈춘다. 확인과 쓰기 사이에 바뀌면 AWS가 RevisionId 조건으로 거부한다. 코드만 올라간 뒤 멈출 수 있으니 `status`로 확인하고 다시 배포한다.
  - OAuth를 끌 때 문서 허브가 켜져 있으면 두 스위치를 `off`로 함께 준다.
  - 끄는 순서는 MCP 함수가 먼저, 켜는 순서는 OAuth 함수가 먼저다.
  - 두 함수의 값이 같은지 확인: 배포 스크립트는 다른 함수를 읽지 않으므로 켠 뒤 아래를 직접 실행한다. 읽기만 하고 값은 출력하지 않는다. 둘 다 `같음`일 때만 켜진 것으로 본다.

    ```bash
    # OAUTH_FUNCTION, MCP_FUNCTION에 함수 이름을 넣는다
    doc_var() { aws lambda get-function-configuration --function-name "$1" --query "Environment.Variables.$2" --output text; }
    for n in OAUTH_DOCUMENT_SCOPES OAUTH_DOCUMENT_SCOPES_SINCE OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES; do
      a="$(doc_var "$OAUTH_FUNCTION" "$n")" && b="$(doc_var "$MCP_FUNCTION" "$n")" || { echo "$n: 읽지 못함"; continue; }
      if [ "$a" != "$b" ]; then echo "$n: 다름"; elif [ -z "$a" ] || [ "$a" = None ]; then echo "$n: 없음"; else echo "$n: 같음"; fi
    done
    ```
- 꺼진 기본 경로: 환경 파일은 기존과 같다(토큰·허용 호스트·허용 목록만). 시험이 이를 확인한다.
- Terraform이 미리 만든 로그 그룹(`RanikunRuntime=password-dev` 태그)은 OAuth 모드에서만 소유로 인정한다. 이 로그 그룹의 보관 기간은 스크립트가 바꾸지 않는다. 기본(OAuth 꺼짐) 경로는 `Project`·`ManagedBy` 태그가 맞는 로그 그룹만 쓴다.
- API Gateway 뒤에 둘 때: `--no-function-url --allowed-hosts <호스트 목록>`(또는 `LAMBDA_PILOT_ALLOWED_HOSTS`)으로 배포한다. Function URL과 공개 호출 권한을 만들지 않고, 허용 호스트는 입력 값을 그대로 쓴다(커스텀 도메인 Host 헤더 통과용). 이미 Function URL이 있으면 중단한다(먼저 delete-url). Function URL을 함께 쓰면 그 호스트도 --allowed-hosts에 넣는다.

배포 전 확인 (AWS 쓰기 없음):

```
server/deploy/lambda-pilot.sh check-config --account <ID> --name <함수 이름> --role-arn <역할 ARN>
```

배포 뒤 확인:

1. `lambda-pilot.sh status --account <ID> --name <함수 이름>`으로 함수·URL·동시 실행을 본다. 함수 환경변수 값은 `status`에 나오지 않는다.
2. 배포 SHA가 `src=<HEAD>`인지 스크립트 출력으로 확인한다(배포 스크립트가 자동 검사한다).
3. OAuth 인증 없이 MCP를 호출하면 401이 나오는지 확인한다(`WWW-Authenticate`에 Protected Resource Metadata 주소가 있어야 한다). 실제 호출은 Owner 승인 뒤 DEV에서 한다.

시험: `scripts/test-lambda-pilot-oauth.mjs` (가짜 aws, AWS 호출 없음). 실제 AWS 배포와 실제 URL 호출은 이 시험에 없다 (NOT_RUN).

## DEV Lambda 자동 배포 (RPL-647, 기본 꺼짐)

- 대상: OAuth 함수(`devai-oauth`)와 MCP 함수(`devai-mcp`). 자동 배포 호출자는 `.github/workflows/dev-lambda-auto-deploy.yml`, 되돌리기 호출자는 `.github/workflows/dev-lambda-rollback.yml`이다.
- 배포 본체는 platform-infra의 재사용 워크플로이며 커밋 `ffa9bed`로 고정했다. 입력·상태값·되돌리기 절차는 platform-infra `docs/dev-lambda-release.md` 12절이 정본이다.
- 동작: dev에 push될 때마다 스위치가 켜져 있으면 전체 시험(baseline과 같은 명령)을 돌리고, 같은 커밋에서 두 함수 ZIP을 한 번씩 빌드해 배포를 요청한다. 경로 필터는 없다. 바뀌지 않은 함수는 도구가 `already_deployed`로 끝낸다.
- 스위치가 꺼져 있으면 시험·빌드·배포·되돌리기를 시작하지 않는다. summary에 "SKIPPED"만 남으며, 이는 성공이 아니다.

### 결과 표시

| 표시 | 뜻 | 실행 결과 |
|---|---|---|
| SUCCESS | 새 버전 배포(`deployed`) 또는 되돌리기 완료(`rolled_back`) | 성공 |
| SKIPPED | 같은 파일이 이미 배포돼 있어 새로 배포하지 않음(`already_deployed`), 이미 그 버전임(`already_at_target`, 되돌리지 않음), 더 새 커밋이 처리(`superseded`), 스위치 꺼짐 | 실패 아님, 배포·되돌리기 안 함(배포 성공이라고 적지 않는다) |
| BLOCKED | 쓰기 전에 멈춤(`blocked_db_migration`, 빈 상태와 작업 실패). 켜기 전제나 승인 부족 | 실패 |
| FAILED | 확인 실패로 되돌림(`reverted`), 사람 확인 필요(`deployed_unverified`, `failed_manual_required`), 시험·빌드 실패, 모르는 값 | 실패 |

### 켜는 조건

모두 충족하기 전에는 켜지 않는다.

1. Owner가 켜기를 승인하고, 실계정 시험이 끝났다고 확인했다.
2. 두 함수에 별칭 `live`가 있고 공개 API 연결이 `live`를 가리킨다. 지금은 별칭이 없어 재사용 워크플로가 쓰기 전에 멈춘다(platform-infra 문서 12.5절). 이 전환은 AWS 변경이라 Owner 승인 뒤 사람이 한다.
3. 재사용 워크플로의 호출 역할, 신뢰 정책(환경 이름과 워크플로 커밋 고정), S3 아티팩트 버킷이 준비됐다(platform-infra 문서 5절·7절).
4. 환경 두 개(`dev-lambda-devai-oauth`, `dev-lambda-devai-mcp`)를 스위치보다 먼저 만든다. 환경이 없으면 GitHub가 보호 규칙 없이 만들 수 있다.
   - 배포 브랜치는 `dev`만 허용한다.
   - 필수 검토자 유무는 Owner가 정한다.
5. 스위치를 켜기 전에 되돌리기 workflow(`dev-lambda-rollback.yml`)를 dev 브랜치에서 한 번 실행한다. 스위치가 꺼져 있으므로 결과는 SKIPPED(되돌리지 않음)여야 한다. 이 결과로 workflow가 실행되는지 확인한다.
6. 변수는 읽는 작업 위치에 맞춰 넣는다.
   - 저장소 변수(repository): `DEV_LAMBDA_RELEASE_ENABLED`(스위치, 마지막에 `true`). 자동 배포와 되돌리기가 함께 읽는다. 같은 이름을 환경에 두지 않는다.
   - 저장소 변수(repository): `DEV_LAMBDA_AUTO_DEPLOY_HOLD`(보류). 빈 값 또는 `false`가 평소다. `true`면 자동 배포만 SKIPPED(보류 중)로 끝나고 되돌리기는 영향받지 않는다. 그 밖의 값은 안전하게 배포하지 않는다(보류). 배포 직전 조건에서도 다시 본다.
   - 저장소 변수(repository): `DEV_LAMBDA_DEVAI_OAUTH_DB_PATH_REGEX`, `DEV_LAMBDA_DEVAI_OAUTH_DB_APPLIED_SHA_PARAMETER`, `DEV_LAMBDA_DEVAI_MCP_DB_PATH_REGEX`, `DEV_LAMBDA_DEVAI_MCP_DB_APPLIED_SHA_PARAMETER`. 호출자 작업이 `with`로 읽는다. 비어 있으면 릴리스가 거절된다(fail closed).
   - 환경 변수(각 `dev-lambda-devai-*` 환경): `DEV_LAMBDA_RELEASER_ROLE_ARN`, `DEV_LAMBDA_ARTIFACT_BUCKET`, `DEV_AWS_ACCOUNT_ID`, `AWS_REGION`. 재사용 워크플로의 배포·되돌리기 작업이 환경을 지정해 읽는다. 환경마다 값이 다를 수 있다.

### 켜는 순서

1. 담당별로 준비한다. Owner는 승인과 검토자 유무를 정한다. 인프라 담당은 역할·버킷·신뢰 정책을 만든다. 저장소 관리자는 환경과 변수를 넣는다.
2. 두 함수의 현재 `live` 버전을 기록한다(읽기만: `aws lambda get-alias`).
3. 저장소 변수 `DEV_LAMBDA_RELEASE_ENABLED`를 `true`로 준다.
4. 다음 dev push에서 Owner가 첫 실행을 지켜본다. 시험, 빌드, 함수별 summary 줄을 확인한다.

### 되돌리기

- 자동 배포를 멈추려면 `DEV_LAMBDA_RELEASE_ENABLED`를 `true`가 아닌 값으로 바꾸거나 지운다. 다음 push부터 시험과 배포를 하지 않는다. 이미 배포된 코드는 그대로다.
- 자동 배포만 잠시 멈추려면 보류 변수 `DEV_LAMBDA_AUTO_DEPLOY_HOLD`를 `true`로 준다. 해제는 `false`(또는 빈 값)로 준다. 해제만으로는 배포되지 않는다. 다음 dev push에서 배포된다.
- 되돌리는 순서(스위치가 켜져 있을 때). 되돌린 뒤 무관한 dev push가 문제 버전을 다시 배포하지 않게 한다.
  1. 보류를 켠다: `DEV_LAMBDA_AUTO_DEPLOY_HOLD=true`.
  2. Actions에서 진행 중인 자동 배포 실행이 끝났는지 확인한다. 끝나기 전에 되돌리면 두 실행이 겹친다.
  3. `DEV Lambda rollback (manual)` workflow를 실행한다. Run workflow의 브랜치는 `dev`만 쓴다. `product`(devai-oauth 또는 devai-mcp), `rollback_version`(게시된 숫자 버전), `reason`(한 줄, 200바이트 이하)을 적는다. `confirm_config_diff`는 대상 버전과 현재 설정이 다르고 사람이 확인했을 때만 `true`로 한다. 환경 `dev-lambda-devai-*`의 승인이 필요하면 승인한다.
  4. 고친 커밋을 dev에 병합한다.
  5. 보류를 해제한다: `DEV_LAMBDA_AUTO_DEPLOY_HOLD=false`.
  6. 다음 dev push에서 고친 커밋이 배포된다.
- 되돌리기는 별칭 `live`만 옮긴다. 코드는 바꾸지 않으며, 대상 버전이 현재 데이터 형식과 맞는지는 실행하는 사람이 먼저 확인한다. 보류 변수는 되돌리기에 영향을 주지 않는다.
- 되돌리기 결과 판단:
  - 대기 중인 되돌리기는 새 배포 요청에 밀려 취소될 수 있다. 취소되면 다시 실행한다.
  - 상태가 `blocked_db_migration`이면 별칭은 옮기지 않은 것이다. 전제(별칭, 승인, 역할)를 확인한 뒤 다시 실행한다.
  - 도구 상태가 비어 있으면(빈 상태) 별칭이 옮겨지지 않았다고 단정하지 않는다. 로그와 별칭 `live`를 직접 확인한다.
- 스위치를 끈 상태에서 되돌려야 하면 자동 절차가 없다. 되돌리기 workflow는 SKIPPED로 끝나며 되돌리지 않는다. 이때는 별칭을 수동으로 옮긴다(읽기와 쓰기 모두 `<함수 이름>`은 플랫폼 문서의 표에서 확인한다).
  1. 현재 별칭을 읽는다: `aws lambda get-alias --function-name <함수 이름> --name live`. 출력의 `FunctionVersion`과 `RevisionId`를 기록한다.
  2. 되돌릴 게시 버전으로 옮긴다: `aws lambda update-alias --function-name <함수 이름> --name live --function-version <되돌릴 버전> --revision-id <1에서 읽은 RevisionId>`.
  3. 다시 읽어 `FunctionVersion`이 되돌릴 버전인지 확인한다.
  - 함수 이름은 platform-infra의 [`docs/dev-lambda-release.md`](https://github.com/ranikun-labs/platform-infra/blob/ffa9bed34fe34138038c3175a44ca75629a4c92f/docs/dev-lambda-release.md) 12.3절 표에서 확인한다.

### 알려진 한계

- push가 잦으면 배포가 밀린다. 각 push가 시험과 배포를 요청하고 함수별로 줄을 서기 때문이다.
- 무관한 시험 실패도 배포를 멈춘다. 전체 시험이 배포 조건이기 때문이다.

### 확인 방법

- Actions 실행의 summary에서 함수별 줄이 SUCCESS여야 배포 또는 되돌리기가 끝난 것이다. SKIPPED와 BLOCKED는 성공이 아니다.
- `aws lambda get-alias`로 `live`가 기대한 게시 버전을 가리키는지 읽기만 한다.
- 공개 확인은 응답 형식만 본다. 로그인 성공이나 폐기된 토큰의 거부는 증명하지 않는다. Owner가 실제 로그인으로 확인한다.
- 시험: `node scripts/test-dev-lambda-auto-deploy-workflow.mjs`(AWS 호출 없음).
