# 커스텀 도메인 (RPL-521) — Owner 절차

이 문서는 같은 Lambda를 API Gateway HTTP API 하나로 감싸 도메인 3개로 여는 절차다.
코드는 `lambda-pilot.sh`에 있고, 전부 **기본 꺼짐**이다. 켜기 전까지 AWS 상태는 바뀌지 않는다.
이 변경 자체는 코드만 추가한다. AWS 호출·적용·DNS 입력은 아직 하지 않았다 (NOT_RUN: 실제 AWS 적용 전).

## 최종 주소

- 프런트엔드(Pages): https://devai.ranikunlabs.com
- API: https://api.devai.ranikunlabs.com
- OAuth: https://oauth.devai.ranikunlabs.com
- MCP: https://mcp.devai.ranikunlabs.com/mcp

기존 Function URL 주소는 그대로 둔다(지우지 않는다). 아래 "Function URL 잠금"을 Owner가 따로 켜야 막힌다.

## 옵션 (기본값은 전부 꺼짐)

| 옵션 | 환경변수 | 하는 일 | 기본 |
|---|---|---|---|
| `--custom-domain` | `LAMBDA_PILOT_CUSTOM_DOMAIN=1` | 인증서·HTTP API·도메인 3개·매핑 3개를 맞춘다 (`deploy`·`destroy`) | 꺼짐 |
| `--function-url-lockdown iam` | `LAMBDA_PILOT_FUNCTION_URL_LOCKDOWN=iam` | Function URL 인증을 AWS_IAM으로 바꾸고 공개 권한 2개를 뺀다 | 꺼짐 |
| `--function-url-lockdown delete` | `LAMBDA_PILOT_FUNCTION_URL_LOCKDOWN=delete` | Function URL을 지운다. `--custom-domain`과 `--yes`가 필요하다 | 꺼짐 |

옵션을 끄면(기본) `deploy`는 이전과 같은 호출만 한다. 커스텀 도메인 관련 AWS 호출은 0건이다.

## 이 경로가 우회 경로인지 (코드 확인)

Function URL, execute-api 기본 주소, 커스텀 도메인은 모두 같은 핸들러(`server/src/lambda.mjs` `handleEvent`)로 들어온다.

- 순서(`server/src/lambda.mjs:142-151`): Host 허용 목록 → Origin → 경로·메서드 → 크기 → 그다음 인증.
- Host 검사(`server/src/request-guard.mjs:38-40`): 허용 목록에 없는 Host는 403. execute-api 기본 주소는 목록에 없으므로 403이다. 이것은 인증이 아니라 라우팅 필터다.
- 인증(`server/src/request-guard.mjs:177-179`): 고정 토큰(Bearer)을 상수 시간으로 비교한다. 실패하면 401. OAuth 모드는 `lambda.mjs:156`의 `authorizeOAuth`가 맡는다.
- 인증을 건너뛰는 경로는 코드에 없다. 다만 Function URL과 execute-api 기본 주소는 토큰 하나만 막고 있으므로, 토큰이 새면 둘 다 열린다.
- Origin(`request-guard.mjs:118-119`, `160-161`): 허용 Origin 목록이 비어 있어서, Origin 헤더가 있는 모든 요청은 403이다. CORS 헤더도 응답에 없다(`server/src` 전체 검색 결과 없음).
  - 결과: 브라우저의 `devai.ranikunlabs.com`에서 `api.devai...`를 직접 호출하면 막힌다. FE가 서버를 거치지 않는 한 **이 작업으로는 해결되지 않는다.** 별도 결정이 필요하다 (아래 "미해결").

execute-api 기본 주소 차단은 두 겹이다: API를 만들 때 `--disable-execute-api-endpoint`를 켠다(AWS 쪽), 그리고 Host 검사가 한 번 더 막는다(앱 쪽).

## Owner 단계 (순서대로)

1. **IAM 문장 승인.** 아래 "IAM 초안"을 검토한다. 승인 전에는 CI 배포 역할을 바꾸지 않는다 (`github-oidc-deploy-role.yaml`은 이 작업에서 수정하지 않았다).
2. **옵션을 켜고 실행한다.** 로컬 또는 배포 워크플로에서 `--custom-domain`을 준다. 인증서가 아직 없으면 인증서를 요청하고 **검증 CNAME 3개**를 출력한 뒤 멈춘다.
3. **검증 CNAME 3개를 Cloudflare에 입력한다.** DNS only(회색 구름)로 넣는다. 이름·종류·값은 스크립트 출력 그대로 쓴다.
4. **같은 명령을 다시 실행한다.** 인증서가 ISSUED가 되면 HTTP API·권한·도메인 3개·매핑 3개를 만들고 **도메인 CNAME 대상 3개**를 출력한다. 인증서가 아직이면 다시 멈춘다(몇 분 기다린 뒤 실행).
5. **도메인 CNAME 3개를 Cloudflare에 입력한다.** `api`, `oauth`, `mcp` 각각을 출력된 `d-xxxx.execute-api.ap-northeast-2.amazonaws.com` 대상으로 **DNS only(회색 구름)** 로 둔다. 프록시(주황 구름)를 켜지 않는다.
6. **확인한다.**
   - `curl -sS -o /dev/null -w '%{http_code}\n' https://api.devai.ranikunlabs.com/mcp -H 'Host: api.devai.ranikunlabs.com'` 처럼 토큰 없이 호출하면 401이어야 한다(토큰 검사 도달 확인).
   - `https://<execute-api 기본 주소>/mcp`는 403 또는 연결 거부여야 한다(기본 주소 차단 확인).
   - 토큰을 붙인 `POST /mcp` 한 번으로 `tools/list`가 돌아오는지 본다(`fetch-token`으로 로컬 파일 생성 후 사용). 토큰 값은 기록하지 않는다.
   - Origin이 있는 요청(`-H 'Origin: https://devai.ranikunlabs.com'`)은 403이 정상이다(CORS 미해결 상태 확인).
7. **(선택, 별도 Owner 결정) Function URL 잠금.** 커스텀 도메인 검증 뒤에만 켠다.
   - `iam`: 기존 URL 주소는 남고 SigV4 호출만 통과한다. 토큰만 있는 기존 클라이언트는 막힌다.
   - `delete`: URL을 지운다. `--yes`와 `--custom-domain`이 함께 있어야 한다. 되돌리려면 `deploy`를 다시 실행해 URL을 만든다(주소가 바뀐다).

## 주의 (실패모드)

- **허용 호스트 되돌림.** 커스텀 도메인을 켠 뒤 옵션 없이 `deploy`하면 허용 목록이 URL 호스트만으로 돌아가고, 커스텀 도메인 요청은 Host 검사에서 403이 된다. 켠 상태를 유지하려면 매번 `--custom-domain`을 준다.
- **`--function-url-lockdown`도 같은 문제.** `deploy`는 매번 URL 설정을 확인한다. 옵션 없이 다시 실행하면 URL이 NONE 공개 상태로 맞춰질 수 있다(`ensure_url`이 URL이 없으면 NONE으로 만든다). 잠금은 매 실행마다 같은 옵션으로 준다.
- **매핑 키는 비워 둔다.** 키를 주면 그 접두사가 잘려 Lambda가 `/mcp`를 `/`로 받는다. 라우팅이 깨지므로 빈 키다. (UNKNOWN: 실제 AWS에서 `/mcp` 경로 전달은 적용 후 확인 필요.)
- **destroy.** `destroy --custom-domain`만 매핑·도메인·API를 지운다. 옵션 없이 `destroy`하면 커스텀 리소스가 남는다(옵션 꺼짐 = AWS 호출 0건 원칙). 인증서는 지우지 않는다.
- **stop은 커스텀 경로도 막는다.** 동시 실행 0이면 API 요청도 Lambda 단계에서 거부된다.
- **타임아웃.** HTTP API 통합의 최대 대기는 API Gateway 쪽 제한(30초)이 있고, 함수 timeout은 10초다. 길어지는 호출은 없지만 확인 대상이다 (UNKNOWN).
- **소유 확인.** API·도메인·인증서는 `Project=remote-harness-pilot`, `ManagedBy=script` 태그가 맞을 때만 재사용·삭제한다. 태그가 다르면 쓰기 전에 중단한다.
- **도메인 매핑 충돌.** 같은 도메인이 다른 API에 붙어 있으면 쓰기 전에 중단한다.

## IAM 초안 (Owner Gate — not applied)

아직 적용하지 않았다. `github-oidc-deploy-role.yaml`은 수정하지 않았다. 아래는 **추가분만** 쓴 초안이다.
리소스 ARN은 AWS가 허용하는 범위까지 좁혔다. 나머지 `*`의 이유를 같이 적었다.

```json
{
  "Sid": "CustomDomainCertRequestAndList",
  "Effect": "Allow",
  "Action": ["acm:RequestCertificate", "acm:ListCertificates", "acm:AddTagsToCertificate"],
  "Resource": "*"
}
```
- `*` 이유: `RequestCertificate`는 만들기 전에는 인증서 ARN이 없다. `ListCertificates`도 리소스 수준 권한을 받지 않는다. `AddTagsToCertificate`는 요청 시 태그를 붙이는 데 필요할 수 있다 (UNKNOWN: 실제 필요 여부 확인 필요).

```json
{
  "Sid": "CustomDomainCertRead",
  "Effect": "Allow",
  "Action": ["acm:DescribeCertificate", "acm:ListTagsForCertificate"],
  "Resource": "arn:aws:acm:ap-northeast-2:<ACCOUNT_ID>:certificate/*"
}
```
- `certificate/*` 이유: 인증서 ID는 요청 뒤에야 정해진다. 계정·리전은 고정했다.

```json
{
  "Sid": "CustomDomainHttpApiRead",
  "Effect": "Allow",
  "Action": ["apigateway:GET"],
  "Resource": ["arn:aws:apigateway:ap-northeast-2::/apis", "arn:aws:apigateway:ap-northeast-2::/apis/*",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/api.devai.ranikunlabs.com",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/oauth.devai.ranikunlabs.com",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/mcp.devai.ranikunlabs.com",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/*/apimappings*"]
}
```
- `/apis/*` 이유: API ID는 만든 뒤에야 정해진다. 리전 범위로 좁혔다.
- `/domainnames`(목록)는 리전 컬렉션이라 `*`를 뺀다. 목록 조회가 필요하면 추가한다 (UNKNOWN: 실제 필요 리소스 형식은 실행 전 AWS 문서 확인 필요).

```json
{
  "Sid": "CustomDomainHttpApiWrite",
  "Effect": "Allow",
  "Action": ["apigateway:POST", "apigateway:PATCH"],
  "Resource": ["arn:aws:apigateway:ap-northeast-2::/apis",
               "arn:aws:apigateway:ap-northeast-2::/apis/*",
               "arn:aws:apigateway:ap-northeast-2::/domainnames",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/api.devai.ranikunlabs.com",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/oauth.devai.ranikunlabs.com",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/mcp.devai.ranikunlabs.com",
               "arn:aws:apigateway:ap-northeast-2::/domainnames/*/apimappings*"]
}
```
- `POST /apis`(API 만들기) 와 `POST /domainnames`(도메인 만들기)는 만들기 전 이름을 리소스에 적을 수 없다. 그래서 리전 컬렉션 ARN을 쓴다. 계정 전체 `*`는 쓰지 않는다. AWS가 정확히 어떤 ARN을 검사하는지는 확인되지 않았다 (UNKNOWN).
- `PATCH /apis/*`는 `update-api --disable-execute-api-endpoint`용이다.

```json
{
  "Sid": "CustomDomainLambdaPermission",
  "Effect": "Allow",
  "Action": ["lambda:AddPermission"],
  "Resource": "arn:aws:lambda:ap-northeast-2:<ACCOUNT_ID>:function:ranikun-remote-harness-pilot"
}
```
- 이미 있는 권한이다(역할 파일 `LambdaPilotFunction`). 추가할 것이 없다. 여기서는 정확히 어떤 권한이 쓰이는지 적었다.
- 권한 문장의 `source-arn`은 `arn:aws:execute-api:ap-northeast-2:<ACCOUNT_ID>:<API_ID>/*/*`다. 끝의 `/*/*`(스테이지·메서드 전체)는 HTTP API가 쓰는 형식이라 좁힐 수 없는 와일드카드다. **Owner 수용 (코디네이터 전달):** 계정·리전·API ID가 고정이므로 이 접미사를 허용한다. 요구사항의 "와일드카드 source ARN 금지"에 대한 예외다.

Lockdown 전용(선택, Owner 결정 전 적용 금지). 현재 CI 역할은 `DeleteFunctionUrlConfig`와 `RemovePermission`을 **일부러 뺐다**(역할 파일 130행). 아래를 넣으면 그 제한이 풀린다.

```json
{
  "Sid": "FunctionUrlLockdownOnly",
  "Effect": "Allow",
  "Action": ["lambda:UpdateFunctionUrlConfig", "lambda:RemovePermission"],
  "Resource": "arn:aws:lambda:ap-northeast-2:<ACCOUNT_ID>:function:ranikun-remote-harness-pilot"
}
```
- `--function-url-lockdown delete`의 `DeleteFunctionUrlConfig`는 CI 역할에 넣지 않는다. 이 경로는 로컬에서 `--yes`로만 실행한다.

## 활성화 게이트 체크리스트

아래 항목을 모두 끝내기 전에는 OAuth 모드나 브라우저 호출을 켜지 않는다.

- [ ] **OAuth 모드를 켜기 전: `OAUTH_RESOURCE_METADATA_URL` 설정.**
  - 값은 `https://mcp.devai.ranikunlabs.com/.well-known/oauth-protected-resource`다. 경로는 코드의 `PRM_PATH`(`server/oauth/lambda-entry.mjs:17`)와 같다. MCP 경로 `/mcp` 아래가 아니다.
  - 검사 규칙(`server/src/lambda.mjs` `isValidPrmUrl`): `https:`이고 사용자 정보(`user:pass@`)가 없어야 한다. 아니면 모든 요청이 고정 500으로 닫힌다.
  - 함수 환경변수에만 설정한다. 코드에 기본값을 넣지 않는다. 값이 없으면 OAuth 모드는 fail closed다.
  - 같은 함수의 PRM 응답 `resource`는 MCP URL과 정확히 같아야 한다(`lambda-entry.mjs` 주석). MCP URL 값은 Owner가 최종 확정한다.
- [ ] **CORS (`https://devai.ranikunlabs.com`).** 정확히 일치하는 Origin만 허용하고 credentials를 허용한다. 기존 CSRF 방어는 그대로 둔다.
  - 구현 위치: Beta 라우터 PR (RPL-464). 이 문서의 작업에는 포함되지 않는다.
  - OAuth/MCP 경로는 Origin 헤더가 있는 요청을 계속 403으로 거부한다(`server/src/request-guard.mjs:160-161`). Beta 라우터 PR이 머지된 뒤에만 브라우저 호출이 가능해진다(예정).
- [ ] **IAM source ARN 접미사 `/*/*`.** Owner 수용 완료 (위 "IAM 초안" 참조).
- [ ] **Owner 승인 IAM 문장 적용**, 옵션 ON 실행, 검증 CNAME·도메인 CNAME 입력, 확인 절차(위 Owner 단계)를 순서대로 끝낸다.
- [ ] **Function URL 잠금 여부**는 별도 Owner 결정이다. 커스텀 도메인 검증 뒤에만 `--function-url-lockdown`을 켠다.

## 미해결 (이 변경의 범위 밖)

- 브라우저 CORS: 서버는 Origin 헤더를 전부 403 처리하고 CORS 헤더를 주지 않는다. FE가 `api.devai`를 직접 부르려면 허용 Origin 목록과 CORS 응답이 필요하다. 별도 티켓으로 다룬다.
- OAuth 모드의 PRM URL(`OAUTH_RESOURCE_METADATA_URL`)은 새 주소를 가리키도록 바꿔야 할 수 있다. 이 작업은 바꾸지 않았다.
- 실제 AWS에서 인증서 발급·도메인 연결·`/mcp` 경로 전달·토큰 검사 도달은 적용 뒤에만 확인된다 (NOT_RUN).
