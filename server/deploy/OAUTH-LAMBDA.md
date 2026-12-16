# OAuth Lambda 배포 경로와 IAM 초안 (RPL-521 part 2)

> **상태: Owner Gate — not applied.** 이 문서의 IAM 정책과 배포 역할 문장은 초안이다. 어떤 AWS 계정에도 적용하지 않았다. 적용은 Owner 승인 뒤 별도 작업이다.

## 1. 무엇을 하는가

OAuth 함수(`server/oauth/lambda-handler.mjs`)를 MCP 함수와 따로, 기본 꺼짐 상태로 배포할 수 있는 경로를 추가했다.

- 스크립트: `server/deploy/oauth-lambda-deploy.sh`. `--enable` 또는 `OAUTH_LAMBDA_ENABLE=1`이 있을 때만 동작한다. 없으면 AWS를 한 번도 부르지 않고 0으로 끝난다.
- 함수 이름 기본값: `dev-platform-oauth`(DEV 실제 대상, RPL-525). 핸들러: `server/oauth/lambda-handler.handler`.
- MCP 배포(`server/deploy/lambda-pilot.sh`)와 그 CI workflow는 바꾸지 않았다. OAuth 경로는 CI에 연결되어 있지 않다.

### 공개 URL은 만들지 않는다 (의도)

- 이 경로는 Function URL을 만들지 않고, 공개 호출 권한(`add-permission`)도 추가하지 않는다.
- 함수에 Function URL이 이미 있으면 바꾸기 전에 중단한다.
- 외부 노출은 후속 PR에서 커스텀 도메인 경로로 한다. 그 PR이 OAuth 함수에 API Gateway 호출 권한을 따로 추가해야 한다.

### 현재 함수가 하는 일과 아직 안 하는 일

- 현재 핸들러는 모든 요청에 `503 OAuthUnavailable`을 돌려준다. 서비스 조립(키 읽기, DynamoDB 클라이언트, 클라이언트 등록, 동의 저장소)이 아직 연결되지 않았기 때문이다.
- 따라서 이번 배포로 OAuth 기능이 동작하지는 않는다. 배포 경로·역할·패키지가 준비되었다는 뜻이다.
- 조립 연결은 후속 PR이다. 그때 이 문서의 IAM 초안(§3)과 env 목록(§5)을 다시 맞춘다.

## 2. 근거 표 (file:line)

모든 경로는 저장소 루트 기준이다. "현재 경로"는 `createOAuthService` 조립 뒤 요청 처리 중 실제로 도달하는 호출이다.

| # | 항목 | 근거 (file:line) | 현재 경로 | 비고 |
|---|---|---|---|---|
| E1 | 핸들러 진입점 (503 고정) | `server/oauth/lambda-handler.mjs` (`export const handler`) | 예 | AWS 호출 없음 |
| E2 | 서비스 주입형 핸들러 생성 | `server/oauth/lambda-entry.mjs:129` (`createOAuthLambdaHandler`), `:131` (`service.callback` 필수) | 조립 후 | 서비스 객체는 호출자가 주입 (`:13` "AWS를 호출하지 않는다") |
| E3 | 서비스 조립 (키·DynamoDB·provider) | `server/oauth/handler.mjs:22-40` | 조립 후 | 조립 함수를 부르는 곳이 아직 없다 |
| E4 | 환경변수 세 개 (검증기) | `server/oauth/runtime-verifier.mjs:32` `OAUTH_TOKEN_TABLE`, `:33` `OAUTH_ACCOUNT_STATUS_TABLE`, `:34` `OAUTH_RESOURCE_ID`, `:37` https 검사 | 조립 후 | 이름만 기록. 값은 문서에 쓰지 않는다 |
| E5 | 토큰·grant 테이블 쓰기 (PutItem) | `server/oauth/dynamo-adapter.mjs:264` (미전이 upsert), `:277`, `:409` (`markRevokeRetry`) | 예 | `:264`·`:277`은 `<Model>#` 키 (`:76-78` `pkFor`) |
| E6 | 읽기 (GetItem, 강한 일관성) | `dynamo-adapter.mjs:308-312` (`find`), `:515-517` (`rawGet`), `:546-548` (`grantRevokedOrAbsent`), `:637` (drain, 아래 E12) | 예 | 모든 Get은 `ConsistentRead: true` (`:9`) |
| E7 | 소비 표시 (UpdateItem, 조건부) | `dynamo-adapter.mjs:333-337` (`consume`) | 예 | `attribute_exists(#pk) AND attribute_not_exists(#consumed)` |
| E8 | 회전 트랜잭션 (TransactWriteItems) | `dynamo-adapter.mjs:282` (`transact`), 항목 `:239` Update, `:242` Put, `:243` ConditionCheck, `:253` ConditionCheck, `:256` Put | 예 | 트랜잭션 항목 권한 필요 (`UpdateItem`, `PutItem`, `ConditionCheckItem`) |
| E9 | 토큰 삭제 (DeleteItem) | `dynamo-adapter.mjs:358` (`destroy`), `:467` (`cleanupGrantTokens`) | 예 | `:466`이 `Grant#`·`RevokeRetry#`는 건너뛴다 |
| E10 | grant 폐기 표시 (UpdateItem, `Grant#`) | `dynamo-adapter.mjs:369-375` (`revokeGrantRecord`), 호출 `:292`, `:346`, `:355` | 예 | `attribute_exists(#pk)` 조건 |
| E11 | 폐기 재시도 표식 (`RevokeRetry#`) 쓰기 | `dynamo-adapter.mjs:383`, `:394` (`markRevokeRetryBestEffort`), `:409-419` (Put), `:432-446` (Update, TTL 조정) | 예 | 요청 경로에서도 쓴다. 예약 drain만의 일이 아니다 |
| E12 | grant 토큰 정리 조회 (Query on GSI) | `dynamo-adapter.mjs:457-464` (`IndexName: "grantId-index"`), `:391` 호출 | 예 | 인덱스 질의는 `LeadingKeys`로 좁힐 수 없다 (IAM 주의, §3) |
| E13 | 계정·토큰·grant 읽기 (검증 경로) | `dynamo-adapter.mjs:536` (`AccessToken#`), `:537` (`Grant#`), `:538` (계정 테이블, 키 `accountId`), 호출 `server/oauth/verify-access.mjs:43`, `:59`, `:71` | 예 | 읽기 전용 저장소. 쓰기 명령 없음 (`:521-524` 주석) |
| E14 | 계정 상태 읽기 (발급·갱신 판정) | `server/oauth/provider-config.mjs:122` (`accountStore.getAccountStatus`) | 예 | 계정 테이블 GetItem |
| E15 | 재사용 탐지 시 grant 폐기 | `server/oauth/provider-config.mjs:134` (`adapter("Grant").revokeByGrantId`), `dynamo-adapter.mjs:473-475` | 예 | 위 E10·E11·E12 경로로 이어진다 |
| E16 | 인가 코드·세션·인터랙션 모델 (oidc-provider 내부) | `server/oauth/provider-config.mjs:115` (`ctx.oidc.session.loginTs`), 어댑터 팩토리 `dynamo-adapter.mjs:90-101` | 예 (모델 목록은 provider 기동 뒤 확인) | **UNKNOWN**: `Session#`·`Interaction#` 호출 여부는 실행 로그로만 확인 가능 |
| E17 | uid·userCode 인덱스 질의 | `dynamo-adapter.mjs:477-480` (`findByUid`, `uid-index`), `:482-485` (`findByUserCode`, `userCode-index`), 질의 `:488-495` | **조건부** | 인터랙션 재개 경로에서만 호출된다고 보인다. 호출처 확정은 UNKNOWN |
| E18 | 예약 drain (폐기 재시도 재처리) | `server/oauth/scheduled-drain.mjs:120-124` (Query `revoke-retry-index`), `:88` (`runRevokeRetryScheduled`), `dynamo-adapter.mjs:613-716` (`drainRevokeRetries`, `RevokeRetry#` Get·Update·Delete) | **아님** (미연결) | `scheduled-drain.mjs:15`: 배포 연결은 "CICD 세션 몫, NOT_RUN". `lambda-handler.mjs`는 이 모듈을 import하지 않는다. 연결하면 §3-E 추가 필요 |
| E19 | 서명 키 (Parameter Store) | `server/oauth/keys.mjs:21-28`, `:52` (`getParameter` 호출), `server/oauth/handler.mjs:25` | 조립 후 (**아직 기본 구현 없음**) | `getParameter`는 주입이다. 저장소에 기본 구현이 없다. SSM 권한은 연결 PR에서 추가 (§3-F) |
| E20 | 함수 자체 로그 | AWS Lambda 기본 실행 로그 (코드에 명시 호출 없음) | 예 | 로그 그룹 `/aws/lambda/<이름>`에 `CreateLogStream`·`PutLogEvents` 필요 |
| E21 | 저장소 테이블 이름 (`oauth-state`) | `server/deploy/README.md:153` (`oauth-state`의 sparse GSI `revoke-retry-index`) | — | 테이블 이름 자체는 환경변수로 받는다 |

### 계약 문서 검색 결과 (#100 계약)

- `#100`: 저장소의 `docs/`, `server/`, `scripts/`에서 0건이다. 이 문서가 참조하는 계약을 이 저장소에서 찾지 못했다.
- `identity-handoff`: 0건. 이 함수 경로에서 쓰는지 확인하지 못했다 (**UNKNOWN**).
- `oauth-state`: `server/deploy/README.md:153` 1건. 테이블 이름 외의 저장소 계약은 없다.
- `platform-v2-auth-contract.md §4.7`, `§17.2.c`는 코드 주석에만 있다 (`server/oauth/keys.mjs:1`, `server/oauth/dynamo-adapter.mjs:40`, `:366`, `server/deploy/README.md:148`). 계약 문서 본문은 이 저장소에 없다 (**UNKNOWN**: 외부 저장소 확인 필요).
- `oauth-state`의 실제 테이블 이름, 계정 상태 테이블 이름(`OAUTH_ACCOUNT_STATUS_TABLE`의 값)은 저장소에 없다 (**UNKNOWN**).

## 3. 함수 실행 역할 (execution role) 정책 초안

- 적용 안 함. 아래 JSON은 초안이다. `<...>`는 Owner가 채울 값이다. 값은 이 문서에 넣지 않는다.
- 원칙: 현재 코드가 실제로 부르는 테이블·동작·키 접두사만 허용한다. 저장소가 없는 것은 넣지 않는다.

### A. `oauth-state` 테이블 (항목 단위 동작, 키 접두사 제한)

허용 키 접두사 (`dynamodb:LeadingKeys`): `AccessToken#*`, `RefreshToken#*`, `AuthorizationCode#*`, `Grant#*`, `RevokeRetry#*`, `Session#*`, `Interaction#*`.

- `Session#*`, `Interaction#*`: oidc-provider 내부 모델. 호출 여부는 **UNKNOWN** (E16). 실행 로그로 확인한 뒤 줄일 수 있다.
- 동작은 E5–E11의 실제 호출과 맞춘다.

```json
{
  "Sid": "OAuthStateItemOps",
  "Effect": "Allow",
  "Action": [
    "dynamodb:GetItem",
    "dynamodb:PutItem",
    "dynamodb:UpdateItem",
    "dynamodb:DeleteItem",
    "dynamodb:ConditionCheckItem",
    "dynamodb:TransactWriteItems"
  ],
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>",
  "Condition": {
    "ForAllValues:StringLike": {
      "dynamodb:LeadingKeys": [
        "AccessToken#*", "RefreshToken#*", "AuthorizationCode#*",
        "Grant#*", "RevokeRetry#*", "Session#*", "Interaction#*"
      ]
    }
  }
}
```

검증 필요 (**UNKNOWN**):
- `dynamodb:LeadingKeys`가 `TransactWriteItems` 항목 전체에 적용되는지 AWS 서비스 권한 참조에서 확인해야 한다. 적용되지 않으면 이 문장은 넓어진다. 그 경우 Owner가 허용 범위를 다시 정한다.
- `TransactWriteItems` 자체 동작 권한이 별도로 필요한지 확인해야 한다.
- `DeleteItem`은 E9 (토큰·정리)와 `RevokeRetry#` 삭제 (E18, 드레인 전용)가 쓴다. 요청 경로의 `RevokeRetry#` 삭제는 없다. 드레인을 연결하지 않으면 `DeleteItem`은 `AccessToken#*`, `RefreshToken#*`, `AuthorizationCode#*`로 더 좁힐 수 있다.

### B. `oauth-state` 인덱스 질의 (좁힐 수 없음)

```json
{
  "Sid": "OAuthStateGrantIdIndexQuery",
  "Effect": "Allow",
  "Action": "dynamodb:Query",
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>/index/grantId-index"
}
```

- E12 (`dynamo-adapter.mjs:457`). 인덱스 질의는 `LeadingKeys`로 접두사를 제한할 수 없다. 함수 코드가 `Grant#`·`RevokeRetry#` 항목을 건너뛰는 방식에 기댄다 (`:466`). 이 점을 Owner가 알고 승인해야 한다.

### B-2. 조건부: 인터랙션 재개용 인덱스 (호출처 확정 전)

```json
{
  "Sid": "OAuthStateInteractionIndexQueryConditional",
  "Effect": "Allow",
  "Action": "dynamodb:Query",
  "Resource": [
    "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>/index/uid-index",
    "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>/index/userCode-index"
  ]
}
```

- E17. 정의는 있으나 호출 경로는 인터랙션 연결 뒤 확정된다 (**UNKNOWN**). 인터랙션 연결 PR에서 넣는다. 지금은 넣지 않는 쪽을 권한다.

### C. 계정 상태 테이블 (읽기 전용)

```json
{
  "Sid": "OAuthAccountStatusRead",
  "Effect": "Allow",
  "Action": "dynamodb:GetItem",
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_ACCOUNT_STATUS_TABLE>"
}
```

- E13 (`dynamo-adapter.mjs:538`), E14 (`provider-config.mjs:122`). 키는 `accountId` 하나다. 이 테이블에 쓰는 코드는 없다.

### D. 함수 로그 (자기 로그 그룹 하나)

```json
{
  "Sid": "OAuthFunctionOwnLogs",
  "Effect": "Allow",
  "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
  "Resource": "arn:aws:logs:<REGION>:<ACCOUNT_ID>:log-group:/aws/lambda/<OAUTH_FUNCTION_NAME>:*"
}
```

- E20. 로그 그룹 `/aws/lambda/<이름>`은 Terraform이 만든다(보존 14일, 태그 `RanikunRuntime=password-dev`). 배포 스크립트는 만들거나 태그·보존 기간을 바꾸지 않고, 없으면 중단하며 소유 태그만 읽어 확인한다. 실행 역할에는 로그 그룹 생성 권한이 없다.

### E. 현재 허용하지 않는 것

- `dynamodb:Scan`, `BatchGetItem`, `BatchWriteItem`: 없다.
- `RevokeRetry#*`의 `Query` (`revoke-retry-index` GSI): 없다. 드레인 연결 때 추가 (E18).
- `ssm:*`, `kms:*`: 이번 초안에 없다. 키 연결 PR에서 추가 (F).
- `iam:*`, `lambda:*`: 없다.

### F. 후속 연결 시 추가할 권한 (지금 적용하지 않음)

- `ssm:GetParameter` on 서명 키 Parameter 두 개의 ARN (이름은 **UNKNOWN**, 연결 PR에서 정한다). E19.
- SecureString을 고객 관리형 KMS 키로 암호화하면 `kms:Decrypt`를 그 키 하나로 한정. 키 ARN은 **UNKNOWN**.
- 드레인 연결 시 E18의 `Query` (`revoke-retry-index`)와 `RevokeRetry#` 항목 Get·Update·Delete.

## 4. 배포 역할 (GitHub OIDC 역할)에 더할 문장 초안

- 적용 안 함. `server/deploy/github-oidc-deploy-role.yaml`은 이번 작업에서 수정하지 않았다. 아래 문장은 Owner가 따로 검토할 초안이다.
- 기존 문장은 MCP 함수 ARN(`function:${FunctionName}`), MCP 실행 역할(`${FunctionName}-${Region}-exec`), MCP 로그 그룹(`/aws/lambda/${FunctionName}`)에만 맞는다. OAuth 함수는 이름이 다르므로 아래 문장이 따로 필요하다 (근거: `github-oidc-deploy-role.yaml:131-145`, `:149-154`, `:163-175`).
- 모든 문장은 OAuth 함수 이름(`<OAUTH_FUNCTION_NAME>`)과 그 실행 역할로 한정한다.

```yaml
# 초안 — Owner Gate — not applied
- Sid: OAuthLambdaFunction
  Effect: Allow
  Action:
    - lambda:CreateFunction
    - lambda:GetFunction                 # wait function-active / function-updated 가 쓴다
    - lambda:GetFunctionConfiguration
    - lambda:UpdateFunctionCode
    - lambda:UpdateFunctionConfiguration
    - lambda:GetFunctionUrlConfig        # 공개 URL이 없음을 확인하는 점검 (읽기)
    - lambda:ListTags
    - lambda:TagResource
  Resource: !Sub arn:aws:lambda:${Region}:${AWS::AccountId}:function:${OAuthFunctionName}
  # 일부러 뺀 것: lambda:CreateFunctionUrlConfig, lambda:AddPermission, lambda:PutFunctionConcurrency,
  #               lambda:GetFunctionConcurrency, lambda:DeleteFunction, lambda:DeleteFunctionUrlConfig, lambda:RemovePermission
- Sid: OAuthExecRoleRead
  Effect: Allow
  Action:
    - iam:GetRole
    - iam:ListRoleTags
  Resource: !Sub arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${OAuthFunctionName}-${Region}-exec
- Sid: OAuthPassExecRoleToLambdaOnly
  Effect: Allow
  Action: iam:PassRole
  Resource: !Sub arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${OAuthFunctionName}-${Region}-exec
  Condition:
    StringEquals:
      iam:PassedToService: lambda.amazonaws.com
- Sid: OAuthLogGroupManage
  Effect: Allow
  Action:
    - logs:CreateLogGroup
    - logs:PutRetentionPolicy
    - logs:TagResource
    - logs:ListTagsForResource
  Resource:
    - !Sub arn:aws:logs:${Region}:${AWS::AccountId}:log-group:/aws/lambda/${OAuthFunctionName}
    - !Sub arn:aws:logs:${Region}:${AWS::AccountId}:log-group:/aws/lambda/${OAuthFunctionName}:*
- Sid: OAuthLogGroupDescribe
  Effect: Allow
  Action: logs:DescribeLogGroups
  Resource: # UNKNOWN: 기존 LogGroupDescribe 문장과 같은 형태를 따른다 (github-oidc-deploy-role.yaml:176-183). AWS에서 확인 전.
    - !Sub arn:aws:logs:${Region}:${AWS::AccountId}:log-group:*
```

주의:
- 배포 역할에 IAM 쓰기 권한은 넣지 않는다. 실행 역할은 Owner가 미리 만든다 (스크립트가 역할을 만들지 않는다).
- 실행 역할 `dev-platform-oauth-exec`의 DynamoDB·로그 정책(§3)도 Owner가 미리 적용해야 한다. 이 스크립트는 역할 정책을 쓰지 않는다.
- `LogGroupDescribe` 문장의 리소스 형태는 **UNKNOWN**이다 (기존 문서와 같은 한계).

## 5. 환경변수 (이름만)

| 이름 | 출처 | 상태 |
|---|---|---|
| `OAUTH_TOKEN_TABLE` | `runtime-verifier.mjs:32` | 스크립트가 필수로 받는다 |
| `OAUTH_ACCOUNT_STATUS_TABLE` | `runtime-verifier.mjs:33` | 스크립트가 필수로 받는다 |
| `OAUTH_RESOURCE_ID` | `runtime-verifier.mjs:34`, `:37` (https 형식) | 스크립트가 필수로 받는다 |
| `OAUTH_ISSUER` | `assemble.mjs` (RPL-448) | 필수. 기본 `https://oauth.devai.ranikunlabs.com` |
| `OAUTH_CLIENT_ID` | `assemble.mjs` | 필수. 공개 클라이언트 식별자 |
| `OAUTH_CONSENT_TABLE` | `assemble.mjs` | 필수. 동의 기록 테이블 이름 (IAM §3에 추가 필요, 연결 PR) |
| `OAUTH_PROVIDER_JWK_PARAM` | `assemble.mjs` | 필수. SSM Parameter **이름**만 전달한다 (값 아님) |
| `OAUTH_COOKIE_KEYS_PARAM` | `assemble.mjs` | 필수. SSM Parameter **이름**만 전달한다 (값 아님) |
| `OAUTH_ORIGIN`, `OAUTH_DISCONNECT_RETURN_URL` | `assemble.mjs` | 선택, 둘이 함께. 연결 해제용. 기능 스위치 `OAUTH_DISCONNECT_ENABLED`는 이 스크립트가 넣지 않는다 (꺼짐 유지) |

- 값은 이 문서와 스크립트 출력에 넣지 않는다. 스크립트는 위 이름만 함수에 넣고, 값을 출력하지 않는다 (시험으로 확인).

## 6. 실행 방법과 Owner 승인 전 체크리스트

- 로컬(Owner)에서만 실행한다. CI workflow에는 연결하지 않았다.

```text
OAUTH_LAMBDA_ENABLE=1 OAUTH_TOKEN_TABLE=<...> OAUTH_ACCOUNT_STATUS_TABLE=<...> OAUTH_RESOURCE_ID=<...> \
  OAUTH_CLIENT_ID=<...> OAUTH_CONSENT_TABLE=<...> OAUTH_PROVIDER_JWK_PARAM=<Parameter 이름> OAUTH_COOKIE_KEYS_PARAM=<Parameter 이름> \
  server/deploy/oauth-lambda-deploy.sh deploy --account <계정 ID> --region <리전>
```

Owner 승인 전 필요한 것:
1. 실행 역할 `…-oauth-<리전>-exec`을 만들고 §3 정책을 적용한다 (Owner 게이트).
2. 배포 역할에 §4 문장을 넣는다 (Owner 게이트). `github-oidc-deploy-role.yaml`은 그 뒤 Owner가 수정한다.
3. §2의 UNKNOWN 항목 (`TransactWriteItems`·`LeadingKeys`, `Session#`·`Interaction#` 호출, 계약 문서)을 확인한다.
4. 함수를 만든 뒤에도 Function URL이 없음을 확인한다 (스크립트가 배포 전에 확인한다).

## 7. 이 문서 범위 밖 (알려 둘 것)

- MCP 함수에 `OAUTH_MCP_AUTH`를 켜면 MCP 함수도 토큰·계정 테이블을 읽는다 (`server/src/lambda.mjs`, `server/oauth/runtime-verifier.mjs`). 그 권한은 MCP 실행 역할 쪽의 별도 초안이 필요하다. 이 문서는 OAuth 함수만 다룬다.
- 커스텀 도메인(PR #465)은 이 경로와 겹치지 않는다. 그 PR의 `lambda-pilot.sh` 변경과 충돌하지 않도록 이 경로는 별도 스크립트로 만들었다. 공개 노출 연결은 후속 PR이다.
- 드레인 (`scheduled-drain.mjs`) 연결은 CICD 몫이다 (NOT_RUN).

## 7. DEV 함수 이름과 실행 역할 입력 예 (RPL-525)

- 실제 DEV 함수 이름은 `dev-platform-oauth`이고, 실행 역할은 `dev-platform-oauth-exec`다(Infra 확인, 2026-12-16 Apply로 생성).
- 기본 규칙(`<함수명>-<리전>-exec`)은 이 역할을 찾지 못한다(`dev-platform-oauth-ap-northeast-2-exec`를 찾는다). 그래서 `OAUTH_EXEC_ROLE`로 역할 이름을 준다. 역할을 빼먹으면 그 이름을 찾다가 없어서 쓰기 전에 중단한다.
- 함수 이름 기본값은 `dev-platform-oauth`로 바꿨다(RPL-525). 이름을 생략하면 DEV 함수가 대상이다. 다른 함수를 가리키려면 `--name`을 명시한다.
- 예시(값은 운영 세션에서 채운다, 계정 ID는 여기에 쓰지 않는다):

```bash
OAUTH_EXEC_ROLE=dev-platform-oauth-exec \
server/deploy/oauth-lambda-deploy.sh deploy --enable --account <AWS 계정 ID> --name dev-platform-oauth
```

- 태그 기대값: 스크립트 기본은 `RanikunRuntime=password-dev`다(DEV 실제 실행 역할 태그를 AWS에서 확인한 값, RPL-525). 키·값은 `OAUTH_TAG_KEY`, `OAUTH_TAG_VALUE`로 넘긴다. 기대값과 다르면 거부한다.
- 테이블: `OAUTH_CONSENT_TABLE`과 `OAUTH_TOKEN_TABLE`은 같은 테이블(oauth-state)이어야 하며, 다르면 배포 전에 거부한다.
- 확인된 불일치(보고용): platform-infra `origin/main`의 `devai-api-domains.tf:136`은 OAuth 허용 ARN을 아직 `ranikun-remote-harness-pilot-oauth`로 고정한다. `dev-platform-oauth`와 맞지 않는다. 라우트 연결 전에 Infra가 맞춰야 한다.
- 입력이 없으면 기존 규칙을 그대로 쓴다. 역할 이름 형식이 잘못되면 AWS 쓰기 전에 중단한다.
