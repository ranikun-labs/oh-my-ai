# 커스텀 도메인 (RPL-521) — Owner 절차

이 문서는 MCP Lambda 하나를 API Gateway HTTP API 하나로 감싸 `api`·`mcp` 도메인 2개로 여는 절차다.
코드는 `lambda-pilot.sh`에 있고, 전부 **기본 꺼짐**이다. 켜기 전까지 AWS 상태는 바뀌지 않는다.
이 변경은 코드만 추가한다. AWS 호출·적용·DNS 입력은 아직 하지 않았다 (NOT_RUN: 실제 AWS 적용 전).

**로컬 실행 전용.** CI 배포 워크플로(`.github/workflows/remote-harness-lambda-deploy.yml`, 91–95행)는 이 옵션을 주지 않고 `deploy --skip-role-write`만 실행한다. CI 배포가 한 번 돌면 허용 호스트가 URL 호스트만으로 되돌아가고(커스텀 도메인 403), URL이 다시 공개(NONE)로 맞춰질 수 있다. 그래서 이 옵션은 Owner가 로컬에서만 실행한다. CI에는 옵션을 넣지 않는다.

## 범위와 제외

- 포함: MCP Lambda(`server/src/lambda.mjs`)의 커스텀 도메인 `api.devai.ranikunlabs.com`, `mcp.devai.ranikunlabs.com`.
- 제외 (미해결): `oauth.devai.ranikunlabs.com`과 PRM(`/.well-known/oauth-protected-resource`). OAuth Lambda(`server/oauth/lambda-entry.mjs`)를 배포하는 스크립트 경로가 이 저장소에 없다. `lambda-pilot.sh`는 `server/src/lambda.handler` 하나만 패키지한다(`lambda-pilot.sh`의 HANDLER 설정). OAuth 도메인과 PRM은 배포 경로가 생긴 뒤 별도 작업으로 다룬다.

## 주소

- 프런트엔드(Pages): https://devai.ranikunlabs.com
- API: https://api.devai.ranikunlabs.com (MCP Lambda)
- MCP: https://mcp.devai.ranikunlabs.com/mcp (MCP Lambda, `/mcp`만 받는다. 다른 경로는 404)
- OAuth: 미해결 (위 제외 항목)

기존 Function URL 주소는 그대로 둔다(지우지 않는다). 아래 "Function URL 잠금"을 Owner가 따로 켜야 막힌다.

## 옵션 (기본값은 전부 꺼짐)

| 옵션 | 환경변수 | 하는 일 | 기본 |
|---|---|---|---|
| `--custom-domain` | `LAMBDA_PILOT_CUSTOM_DOMAIN=1` | 인증서·HTTP API·도메인 2개·매핑 2개를 맞춘다 (`deploy`·`destroy`) | 꺼짐 |
| `--function-url-lockdown iam` | `LAMBDA_PILOT_FUNCTION_URL_LOCKDOWN=iam` | Function URL 인증을 AWS_IAM으로 바꾸고 공개 권한 2개를 뺀다. `--custom-domain` 필요 | 꺼짐 |
| `--function-url-lockdown delete` | `LAMBDA_PILOT_FUNCTION_URL_LOCKDOWN=delete` | Function URL을 지운다. `--custom-domain`과 `--yes` 필요 | 꺼짐 |

- 옵션을 끄면(기본) `deploy`는 이전과 같은 호출만 한다. 커스텀 도메인 관련 AWS 호출은 0건이다.
- **잠금은 준비 뒤에만.** `iam`·`delete`는 쓰기 전에 커스텀 도메인 준비를 확인한다. 인증서 ISSUED, HTTP API 소유, 도메인 2개가 모두 이 API에 매핑돼 있어야 한다. 하나라도 아니면 잠금 호출 없이 중단한다.

## 이 경로가 우회 경로인지 (코드 확인, MCP Lambda 기준)

Function URL, execute-api 기본 주소, 커스텀 도메인은 모두 MCP Lambda의 같은 핸들러(`server/src/lambda.mjs` `handleEvent`)로 들어온다.

- 순서(`server/src/lambda.mjs:142-151`): Host 허용 목록 → Origin → 경로·메서드 → 크기 → 그다음 인증.
- Host 검사(`server/src/request-guard.mjs:38-40`): 허용 목록에 없는 Host는 403. execute-api 기본 주소는 목록에 없어 403이다. 인증이 아니라 라우팅 필터다.
- 인증(`server/src/request-guard.mjs:177-179`): 고정 토큰(Bearer)을 상수 시간으로 비교한다. 실패하면 401.
- 인증을 건너뛰는 경로는 코드에 없다. 다만 Function URL과 execute-api 기본 주소는 토큰 하나만 막고 있어서, 토큰이 새면 둘 다 열린다.
- Origin(`request-guard.mjs:118-119`, `160-161`): 허용 Origin 목록이 비어 있어서, Origin 헤더가 있는 요청은 전부 403이다. CORS 헤더도 응답에 없다. 브라우저에서 `api.devai`를 직접 부르면 막힌다 (아래 "미해결: CORS").

execute-api 기본 주소 차단은 두 겹이다: API를 만들 때 `--disable-execute-api-endpoint`를 켜고(AWS 쪽), Host 검사가 한 번 더 막는다(앱 쪽).

## Owner 단계 (순서대로)

1. **IAM 문장 승인.** 아래 "IAM 초안"을 검토한다. 승인 전에는 CI 배포 역할을 바꾸지 않는다 (`github-oidc-deploy-role.yaml`은 이 작업에서 수정하지 않았다).
2. **옵션을 켜고 로컬에서 실행한다.** `deploy --custom-domain`. 인증서가 아직 없으면 인증서를 요청하고 **검증 CNAME 2개**를 출력한 뒤 멈춘다.
3. **검증 CNAME 2개를 Cloudflare에 입력한다.** DNS only(회색 구름)로 넣는다. 이름·종류·값은 스크립트 출력 그대로 쓴다.
4. **같은 명령을 다시 실행한다.** 인증서가 ISSUED가 되면 HTTP API·권한·도메인 2개·매핑 2개를 만들고 **도메인 CNAME 대상 2개**를 출력한다. 인증서가 아직이면 다시 멈춘다.
5. **도메인 CNAME 2개를 Cloudflare에 입력한다.** `api`, `mcp` 각각을 출력된 `d-xxxx.execute-api.ap-northeast-2.amazonaws.com` 대상으로 **DNS only(회색 구름)** 로 둔다. 프록시(주황 구름)를 켜지 않는다.
6. **확인한다.**
   - 토큰 없이 `POST https://api.devai.ranikunlabs.com/mcp`를 호출하면 401이어야 한다(토큰 검사 도달 확인).
   - `https://<execute-api 기본 주소>/mcp`는 403 또는 연결 거부여야 한다(기본 주소 차단 확인).
   - 토큰을 붙인 `POST /mcp` 한 번으로 `tools/list`가 돌아오는지 본다(`fetch-token`으로 로컬 파일 생성 후 사용). 토큰 값은 기록하지 않는다.
   - Origin이 있는 요청(`-H 'Origin: https://devai.ranikunlabs.com'`)은 403이 정상이다(CORS 미해결 상태 확인).
7. **(선택, 별도 Owner 결정) Function URL 잠금.** 위 확인이 끝난 뒤에만 `--function-url-lockdown iam` 또는 `delete`를 켠다. 준비가 안 되면 스크립트가 잠금 호출 없이 멈춘다.
   - `iam`: 기존 URL 주소는 남고 SigV4 호출만 통과한다. 토큰만 있는 기존 클라이언트는 막힌다.
   - `delete`: URL을 지운다. 되돌리려면 `deploy`를 다시 실행해 URL을 만든다(주소가 바뀐다).

## 주의 (실패모드)

- **CI 배포가 설정을 되돌린다 (로컬 전용의 이유).** CI는 이 옵션 없이 `deploy`를 실행한다. 그러면 (a) 허용 호스트가 URL 호스트만으로 돌아가 커스텀 도메인 요청이 403이 되고, (b) `ensure_url`이 URL이 없으면 NONE 공개 URL을 만들 수 있다. 따라서 커스텀 도메인과 잠금 상태는 로컬에서만 유지되고, CI 배포 뒤에는 다시 로컬에서 같은 옵션으로 맞춰야 한다. 현재 CI가 가진 권한으로는 잠금을 되돌릴 수도 없다(`DeleteFunctionUrlConfig`·`RemovePermission` 제외).
- **로컬에서도 매번 같은 옵션.** 옵션 없이 `deploy`하면 같은 되돌림이 생긴다. 켠 상태를 유지하려면 매번 `--custom-domain`(및 잠금 옵션)을 준다.
- **매핑 키는 비워 둔다.** 키를 주면 그 접두사가 잘려 Lambda가 `/mcp`를 `/`로 받는다. 라우팅이 깨지므로 빈 키다. (UNKNOWN: 실제 AWS에서 `/mcp` 경로 전달은 적용 뒤 확인.)
- **destroy.** `destroy --custom-domain`은 이 API의 매핑만 지운다. 다른 API를 가리키는 매핑은 건드리지 않으며, 그 매핑이 남은 도메인은 지우지 않는다. 인증서는 지우지 않는다. 옵션 없이 `destroy`하면 커스텀 리소스가 남는다(옵션 꺼짐 = AWS 호출 0건 원칙).
- **stop은 커스텀 경로도 막는다.** 동시 실행 0이면 API 요청도 Lambda 단계에서 거부된다.
- **타임아웃.** HTTP API 통합의 최대 대기는 API Gateway 쪽 제한(30초)이 있고, 함수 timeout은 10초다 (UNKNOWN: 실제 응답 시간은 적용 뒤 확인).
- **소유 확인.** API·도메인·인증서는 `Project=remote-harness-pilot`, `ManagedBy=script` 태그가 맞을 때만 재사용·삭제한다. 태그가 다르면 쓰기 전에 중단한다.
- **도메인 매핑 충돌.** 같은 도메인이 다른 API에 붙어 있으면 쓰기 전에 중단한다.

## IAM 초안 (Owner Gate — not applied)

아직 적용하지 않았다. `github-oidc-deploy-role.yaml`은 수정하지 않았다. 아래는 **추가분만** 쓴 초안이다.
스크립트는 `create-api`·`create-domain-name`에 `Project`·`ManagedBy` 태그를 함께 넘긴다. 그래서 태그 조건으로 우리 리소스만 만들고 건드리게 할 수 있다.

**검증 필요 (UNKNOWN):** API Gateway에서 `aws:RequestTag`·`aws:ResourceTag` 조건이 각 액션에 평가되는지, 그리고 하위 리소스(`/apis/<id>/integrations`, `/routes`, `/stages`)에 API의 태그 조건이 적용되는지는 적용 전에 AWS 문서나 시험으로 확인해야 한다. 확인 전에는 아래 조건부 문장을 적용하지 않는다.

```json
{
  "Sid": "CustomDomainCertRequestList",
  "Effect": "Allow",
  "Action": ["acm:RequestCertificate", "acm:ListCertificates"],
  "Resource": "*"
}
```
- `*` 이유: `RequestCertificate`는 만들기 전에 ARN이 없다. `ListCertificates`는 리소스 수준 권한을 받지 않는다.

```json
{
  "Sid": "CustomDomainCertRead",
  "Effect": "Allow",
  "Action": ["acm:DescribeCertificate", "acm:ListTagsForCertificate", "acm:AddTagsToCertificate"],
  "Resource": "arn:aws:acm:ap-northeast-2:<ACCOUNT_ID>:certificate/*"
}
```
- `certificate/*` 이유: 인증서 ID는 요청 뒤에야 정해진다. 계정·리전은 고정했다. `AddTagsToCertificate`는 요청 시 태그를 붙이는 데 필요할 수 있다 (UNKNOWN: 필요 여부 확인).

```json
{
  "Sid": "CustomDomainHttpApiCreate",
  "Effect": "Allow",
  "Action": ["apigateway:POST"],
  "Resource": "arn:aws:apigateway:ap-northeast-2::/apis",
  "Condition": {
    "StringEquals": {
      "aws:RequestTag/Project": "remote-harness-pilot",
      "aws:RequestTag/ManagedBy": "script"
    }
  }
}
```
- 만들 때 우리 태그가 붙어야만 허용한다. `POST /apis`는 만들기 전이라 API ID를 쓸 수 없다.

```json
{
  "Sid": "CustomDomainHttpApiManage",
  "Effect": "Allow",
  "Action": ["apigateway:GET", "apigateway:PATCH"],
  "Resource": ["arn:aws:apigateway:ap-northeast-2::/apis", "arn:aws:apigateway:ap-northeast-2::/apis/*"],
  "Condition": {
    "StringEquals": {
      "aws:ResourceTag/Project": "remote-harness-pilot",
      "aws:ResourceTag/ManagedBy": "script"
    }
  }
}
```
- 우리 태그가 붙은 API에만 읽기·수정을 허용한다. `GET /apis`(목록)는 리소스 태그를 가질 수 없어서 조건이 맞지 않을 수 있다. 목록 조회가 막히면 이 문장에서 `/apis`를 빼고 별도 `GET /apis` 문장을 만든다 (UNKNOWN: 실행 전 확인).
- `PATCH`는 `update-api --disable-execute-api-endpoint`용이다.

```json
{
  "Sid": "CustomDomainHttpApiDeleteOptional",
  "Effect": "Allow",
  "Action": ["apigateway:DELETE"],
  "Resource": "arn:aws:apigateway:ap-northeast-2::/apis/*",
  "Condition": {
    "StringEquals": {
      "aws:ResourceTag/Project": "remote-harness-pilot",
      "aws:ResourceTag/ManagedBy": "script"
    }
  }
}
```
- 선택 문장. `destroy`는 지금 로컬에서만 실행하므로 CI 역할에는 필요 없다. 로컬 실행 역할에만 넣는다.

```json
{
  "Sid": "CustomDomainDomainNames",
  "Effect": "Allow",
  "Action": ["apigateway:POST"],
  "Resource": "arn:aws:apigateway:ap-northeast-2::/domainnames",
  "Condition": {
    "StringEquals": {
      "aws:RequestTag/Project": "remote-harness-pilot",
      "aws:RequestTag/ManagedBy": "script"
    }
  }
}
```
```json
{
  "Sid": "CustomDomainDomainRead",
  "Effect": "Allow",
  "Action": ["apigateway:GET"],
  "Resource": [
    "arn:aws:apigateway:ap-northeast-2::/domainnames/api.devai.ranikunlabs.com",
    "arn:aws:apigateway:ap-northeast-2::/domainnames/mcp.devai.ranikunlabs.com"
  ]
}
```
- 도메인 이름은 미리 정해져 있어서 정확한 ARN을 쓴다. `/domainnames`(목록)는 리전 컬렉션이라 필요하면 별도 문장으로 추가한다 (UNKNOWN: 실제 필요 여부 확인).

```json
{
  "Sid": "CustomDomainApiMappings",
  "Effect": "Allow",
  "Action": ["apigateway:GET", "apigateway:POST"],
  "Resource": [
    "arn:aws:apigateway:ap-northeast-2::/domainnames/api.devai.ranikunlabs.com/apimappings",
    "arn:aws:apigateway:ap-northeast-2::/domainnames/api.devai.ranikunlabs.com/apimappings/*",
    "arn:aws:apigateway:ap-northeast-2::/domainnames/mcp.devai.ranikunlabs.com/apimappings",
    "arn:aws:apigateway:ap-northeast-2::/domainnames/mcp.devai.ranikunlabs.com/apimappings/*"
  ]
}
```
- 도메인마다 두 경로(목록·개별)를 명시했다. `*apimappings*` 같은 넓은 와일드카드는 쓰지 않는다.
- 목록의 `apimappings/*`는 매핑 ID가 생긴 뒤의 개별 항목이다. 만들기는 `apimappings` 컬렉션에 한다.

```json
{
  "Sid": "CustomDomainLambdaPermission",
  "Effect": "Allow",
  "Action": ["lambda:AddPermission"],
  "Resource": "arn:aws:lambda:ap-northeast-2:<ACCOUNT_ID>:function:ranikun-remote-harness-pilot"
}
```
- 이미 역할 파일에 있는 권한이다(`LambdaPilotFunction`). 추가할 것은 없다. 권한 문장의 `source-arn`은 `arn:aws:execute-api:ap-northeast-2:<ACCOUNT_ID>:<API_ID>/*/*`다. 끝의 `/*/*`(스테이지·메서드 전체)는 HTTP API가 쓰는 형식이라 좁힐 수 없다. **Owner 수용:** 계정·리전·API ID가 고정이므로 이 접미사를 허용한다.

Lockdown 전용(선택, Owner 결정 전 적용 금지). 현재 CI 역할은 `DeleteFunctionUrlConfig`와 `RemovePermission`을 **일부러 뺐다**(역할 파일 130행). 아래를 넣으면 그 제한이 풀린다.

```json
{
  "Sid": "FunctionUrlLockdownOnly",
  "Effect": "Allow",
  "Action": ["lambda:UpdateFunctionUrlConfig", "lambda:RemovePermission"],
  "Resource": "arn:aws:lambda:ap-northeast-2:<ACCOUNT_ID>:function:ranikun-remote-harness-pilot"
}
```
- `delete` 잠금의 `DeleteFunctionUrlConfig`는 CI 역할에 넣지 않는다. 이 경로는 로컬에서 `--yes`로만 실행한다.

## 활성화 게이트 체크리스트

아래 항목을 모두 끝내기 전에는 브라우저 호출을 켜지 않는다.

- [ ] **커스텀 도메인 준비 확인.** 인증서 ISSUED, HTTP API 소유, 도메인 2개가 이 API에 매핑돼 있다. 이 확인 전에는 잠금 옵션을 주지 않는다 (스크립트가 막는다).
- [ ] **IAM 조건 검증.** 위 "검증 필요(UNKNOWN)" 항목(태그 조건 평가, 하위 리소스 적용, 목록 조회)을 확인한 뒤 문장을 적용한다.
- [ ] **CORS (`https://devai.ranikunlabs.com`).** 정확히 일치하는 Origin만 허용하고 credentials를 허용한다. 기존 CSRF 방어는 그대로 둔다.
  - 구현 위치: Beta 라우터 PR (RPL-464). 이 문서의 작업에는 포함되지 않는다.
  - MCP/OAuth 경로는 Origin 헤더가 있는 요청을 계속 403으로 거부한다(`server/src/request-guard.mjs:160-161`). 브라우저 호출은 Beta 라우터 PR이 머지된 뒤에만 가능해진다(예정).
- [ ] **IAM source ARN 접미사 `/*/*`.** Owner 수용 완료 (위 "IAM 초안" 참조).
- [ ] **Owner 승인 IAM 문장 적용**, 옵션 ON 실행(로컬), 검증 CNAME·도메인 CNAME 입력, 확인 절차를 순서대로 끝낸다.
- [ ] **Function URL 잠금 여부**는 별도 Owner 결정이다. 준비 확인 뒤에만 `--function-url-lockdown`을 켠다.

## 미해결 (이 변경의 범위 밖)

- **OAuth 도메인과 PRM.** `oauth.devai.ranikunlabs.com`은 이 변경에서 뺐다. OAuth Lambda(`server/oauth/lambda-entry.mjs`)는 이 저장소의 어떤 배포 스크립트에도 연결돼 있지 않다. PRM(`/.well-known/oauth-protected-resource`)은 OAuth Lambda가 응답한다. 따라서 `OAUTH_RESOURCE_METADATA_URL`도 MCP Lambda가 제공하는 값이 아니다. 배포 경로와 호스트를 정한 뒤 설정한다. Owner 결정 필요.
- **브라우저 CORS.** 서버는 Origin 헤더 요청을 전부 403으로 막고 CORS 헤더를 주지 않는다. FE가 `api.devai`를 직접 부르려면 Beta 라우터 PR(RPL-464)이 필요하다.
- **실제 AWS 검증.** 인증서 발급, 도메인 연결, `/mcp` 경로 전달, 토큰 검사 도달, 태그 조건 평가는 적용 뒤에만 확인된다 (NOT_RUN).
