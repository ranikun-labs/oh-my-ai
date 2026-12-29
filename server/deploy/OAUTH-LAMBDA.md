# OAuth Lambda 배포 경로와 IAM 초안 (RPL-521 part 2)

> **상태: Owner Gate — not applied.** 이 문서의 IAM 정책과 배포 역할 문장은 초안이다. 어떤 AWS 계정에도 적용하지 않았다. 적용은 Owner 승인 뒤 별도 작업이다.

## 1. 무엇을 하는가

OAuth 함수(`server/oauth/lambda-handler.mjs`)를 MCP 함수와 따로, 기본 꺼짐 상태로 배포할 수 있는 경로를 추가했다.

- 스크립트: `server/deploy/oauth-lambda-deploy.sh`. `--enable` 또는 `OAUTH_LAMBDA_ENABLE=1`이 있을 때만 동작한다. 없으면 AWS를 한 번도 부르지 않고 0으로 끝난다.
- 함수 이름 기본값: `dev-platform-oauth`. 핸들러: `server/oauth/lambda-handler.handler`.
- MCP 배포(`server/deploy/lambda-pilot.sh`)와 그 CI workflow는 바꾸지 않았다. OAuth 경로는 CI에 연결되어 있지 않다.

### 공개 URL은 만들지 않는다 (의도)

- 이 경로는 Function URL을 만들지 않고, 공개 호출 권한(`add-permission`)도 추가하지 않는다.
- 함수에 Function URL이 이미 있으면 바꾸기 전에 중단한다.
- 외부 노출은 후속 PR에서 커스텀 도메인 경로로 한다. 그 PR이 OAuth 함수에 API Gateway 호출 권한을 따로 추가해야 한다.

### 현재 함수가 하는 일과 아직 안 하는 일

- 핸들러는 필수 환경변수(`OAUTH_*` 8개)가 모두 있으면 콜드 스타트에 한 번 `assembleOAuthLambda`로 서비스를 조립하고, 요청을 그 결과로 넘긴다. 하나라도 없거나 조립이 실패하면 `503 OAuthUnavailable`을 돌려주며, 값이나 오류 내용은 응답·로그에 남기지 않는다.
- 조립 실패는 캐시하지 않으므로 다음 요청이 다시 조립을 시도한다.
- Parameter Store 읽기는 `@aws-sdk/client-ssm`(3.1188.0 고정)으로 연결되어 있다(`lambda-handler.mjs`의 `defaultLoadGetParameter`). 시계 판독은 `clock-sync.mjs`가 맡는다. 역행, 요청 내 불연속(10초 초과)이 보이면 `unknown`으로 잠기고, 이 값에서는 동의·발급·해제 쓰기가 거부된다. 로그인 콜백은 핸드오프를 소비하기 전과 동의를 기록하기 직전에 판독을 확인한다. 처음 이상을 감지하면 로그에 `{"event":"oauth_clock_unknown","reason":"reversed|discontinuity|read_error"}` 형식으로 인스턴스당 한 번 남는다. `synced`는 감지되지 않았다는 뜻이며 절대 시각 증명이 아니다. 요청 사이 벽시계 전진은 감지하지 않는다(Owner 결정 2026-12-16).
- 따라서 이번 배포만으로 OAuth 기능이 동작하지는 않는다. 배포 경로·역할·패키지와 핸들러 연결이 준비되었다는 뜻이다. IAM 적용과 플래그 활성화는 별도 단계다. 이 문서의 IAM 초안(§3)과 env 목록(§5)은 그때 다시 맞춘다.

## 2. 근거 표 (파일과 함수)

모든 경로는 저장소 루트 기준이다. 이 저장소 코드는 줄 번호 대신 함수 이름으로 가리킨다(줄 번호는 코드가 바뀌면 어긋난다). 버전을 고정한 `oidc-provider`의 줄 번호는 남긴다. "현재 경로"는 `createOAuthService` 조립 뒤 요청 처리 중 실제로 도달하는 호출이다.

| # | 항목 | 근거 (파일·함수) | 현재 경로 | 비고 |
|---|---|---|---|---|
| E1 | 핸들러 진입점 (설정 누락 시 503, 있으면 조립 결과 위임) | `server/oauth/lambda-handler.mjs` (`export const handler`, `createOAuthLambdaEntry`) | 예 | 테스트는 AWS 호출 없음 |
| E2 | 서비스 주입형 핸들러 생성 | `server/oauth/lambda-entry.mjs` (`createOAuthLambdaHandler`, `service.callback` 필수) | 조립 후 | 서비스 객체는 호출자가 주입 (파일 머리 주석 "AWS를 호출하지 않는다") |
| E3 | 서비스 조립 (키·DynamoDB·provider) | `server/oauth/handler.mjs` (`createOAuthService`) | 조립 후 | `lambda-handler.mjs`가 콜드 스타트에 `assembleOAuthLambda`를 호출한다(`handler.mjs`의 `createOAuthService`와 별개인 경로, 확인 필요) |
| E4 | 환경변수 세 개 (검증기) | `server/oauth/runtime-verifier.mjs`의 `OAUTH_TOKEN_TABLE`, `OAUTH_ACCOUNT_STATUS_TABLE`, `OAUTH_RESOURCE_ID` 읽기와 https 검사 | 조립 후 | 이름만 기록. 값은 문서에 쓰지 않는다 |
| E5 | 토큰·grant 테이블 쓰기 (PutItem) | `server/oauth/dynamo-adapter.mjs` (`upsert`, `markRevokeRetry`) | 예 | `upsert`는 `<Model>#` 키 (`pkFor`) |
| E6 | 읽기 (GetItem, 강한 일관성) | `dynamo-adapter.mjs` (`find`, `rawGet`, `grantRevokedOrAbsent`, `drainRevokeRetries`. 드레인은 아래 E18) | 예 | 모든 Get은 `ConsistentRead: true` (파일 머리 주석) |
| E7 | 소비 표시 (UpdateItem, 조건부) | `dynamo-adapter.mjs` (`consume`) | 예 | `attribute_exists(#pk) AND attribute_not_exists(#consumed)` |
| E8 | 회전 트랜잭션 (TransactWriteItems) | `dynamo-adapter.mjs` (`transact`. Update·Put·ConditionCheck 항목은 `upsert`가 만든다) | 예 | 트랜잭션 항목 권한 필요 (`UpdateItem`, `PutItem`, `ConditionCheckItem`) |
| E9 | 토큰 삭제 (DeleteItem) | `dynamo-adapter.mjs` (`destroy`, `cleanupGrantTokens`) | 예 | `cleanupGrantTokens`가 `Grant#`·`RevokeRetry#`는 건너뛴다. 삭제 전에 원본을 GetItem으로 읽어 소비된 토큰도 건너뛴다(RPL-448) |
| E10 | grant 폐기 표시 (UpdateItem, `Grant#`) | `dynamo-adapter.mjs` (`revokeGrantRecord`) | 예 | `attribute_exists(#pk)` 조건 |
| E11 | 폐기 재시도 표식 (`RevokeRetry#`) 쓰기 | `dynamo-adapter.mjs` (`markRevokeRetryBestEffort`, `markRevokeRetry` Put, `setMarkerTtl` Update) | 예 | 요청 경로에서도 쓴다. 예약 drain만의 일이 아니다 |
| E12 | grant 토큰 정리 조회 (Query on GSI) | `dynamo-adapter.mjs` (`cleanupGrantTokens`, `IndexName: "grantId-index"`) | 예 | 인덱스 질의는 `LeadingKeys`로 좁힐 수 없다 (IAM 주의, §3) |
| E13 | 계정·토큰·grant 읽기 (검증 경로) | `dynamo-adapter.mjs` (`createDynamoReadStore`: `AccessToken#`, `Grant#`, 계정 테이블 키 `accountId`), 호출 `server/oauth/verify-access.mjs` (`createAccessVerifier`) | 예 | 읽기 전용 저장소. 쓰기 명령 없음 |
| E14 | 계정 상태 읽기 (발급·갱신 판정) | `server/oauth/provider-config.mjs` (`createProviderConfig`의 `accountStore.getAccountStatus` 호출) | 예 | 계정 테이블 GetItem |
| E15 | 재사용 탐지 시 grant 폐기 | `server/oauth/provider-config.mjs` (`createProviderConfig`의 `adapter("Grant").revokeByGrantId` 호출), `dynamo-adapter.mjs` (`revokeByGrantId`) | 예 | 위 E10·E11·E12 경로로 이어진다 |
| E16 | 인가 코드·세션·인터랙션 모델 (oidc-provider 내부) | `server/oauth/provider-config.mjs` (`createProviderConfig`의 `ctx.oidc.session.loginTs`), 어댑터 팩토리 `dynamo-adapter.mjs` (`createDynamoAdapterFactory`) | 예 (모델 목록은 provider 기동 뒤 확인) | **UNKNOWN**: `Session#`·`Interaction#` 호출 여부는 실행 로그로만 확인 가능 |
| E17 | uid·userCode 인덱스 질의 | `dynamo-adapter.mjs` (`findByUid`의 `uid-index`, `findByUserCode`의 `userCode-index`, 질의 `findOneByIndex`) | `uid-index`는 **필수**, `userCode-index`는 제외 | R7-m1 정정: `uid-index`는 `provider.js:457`(interaction 읽기)과 `token_helpers.js:13`(`checkSessionBinding`)에서 쓰인다고 읽힌다. 자세한 경로는 §3 B-2를 본다. `userCode-index`는 device flow를 쓰지 않아 제외 |
| E18 | 예약 drain (폐기 재시도 재처리) | `server/oauth/scheduled-drain.mjs` (`runRevokeRetryScheduled`, Query `revoke-retry-index`), `dynamo-adapter.mjs` (`drainRevokeRetries`, `RevokeRetry#` Get·Update·Delete) | 예약 이벤트일 때만 (기본 꺼짐) | `lambda-handler.mjs`가 `scheduled-event.mjs`의 판정으로 HTTP와 다른 분기로 보낸다. `OAUTH_REVOKE_RETRY_ENABLED=true`일 때만 처리한다. 토큰 정리는 원본을 GetItem(강한 일관성)으로 읽어 소비된 행을 건너뛰고, 나눠 한 위치를 `RevokeRetry#`에 저장한다(추가 권한 없음). 권한은 §3 B-3, 이벤트 모양과 주기는 `server/deploy/README.md`의 "RevokeRetry 예약 실행" |
| E19 | 서명 키 (Parameter Store) | `server/oauth/keys.mjs` (`loadProviderKeys`, `readRequired`의 `getParameter` 호출), `server/oauth/handler.mjs` (`createOAuthService`) | 조립 후 (SSM 기본 구현 연결됨) | `getParameter`는 주입이며, 운영 기본값은 `lambda-handler.mjs`의 `defaultLoadGetParameter`(`@aws-sdk/client-ssm`)다. SSM 읽기 권한은 IAM 적용 때 §3-F에 추가해야 한다 |
| E20 | 함수 자체 로그 | AWS Lambda 기본 실행 로그 (코드에 명시 호출 없음) | 예 | 로그 그룹 `/aws/lambda/<이름>`에 `CreateLogStream`·`PutLogEvents` 필요 |
| E21 | 저장소 테이블 이름 (`oauth-state`) | `server/deploy/README.md:153` (`oauth-state`의 sparse GSI `revoke-retry-index`) | — | 테이블 이름 자체는 환경변수로 받는다 |
| E22 | (폐기, DEC-168) 로그인 1회용 세션 표식 (`LoginOnce#`) | 런타임 호출 없음. `server/oauth/login-once.mjs`는 시험과 함께 남긴 폐기 모듈이다 | 아니오 | 새 `/authorize`는 Identity 재로그인을 거치므로 표식을 쓰지 않는다. `LoginOnce#`의 `PutItem`·`DeleteItem` 권한은 필요 없다(최소 권한). 로그인 2단계의 연속 인가 트랜잭션(`AuthTx#`, `UpdateItem`)이 그 자리를 대신한다. |

### 계약 문서 검색 결과 (#100 계약)

- `#100`: 저장소의 `docs/`, `server/`, `scripts/`에서 0건이다. 이 문서가 참조하는 계약을 이 저장소에서 찾지 못했다.
- `identity-handoff`(핸드오프 테이블, 환경변수 `OAUTH_HANDOFF_TABLE`): 이 HEAD(53c250c8)의 코드는 이 테이블을 쓴다. 이전 문구("0건, UNKNOWN")는 낡았다. 작업은 `UpdateItem` 하나뿐이다(키 `nonceHash`, 조건부, `ReturnValues: ALL_NEW`).
  - 로그인 핸드오프 소비: `server/oauth/identity-bridge.mjs` (`createLoginBridgeConsumer`, 조립 `assemble.mjs`의 `loginDepsFromEnv`).
  - 해제 핸드오프 소비: `server/oauth/identity-bridge.mjs` (`createDisconnectHandoffConsumer`, 조립 `assemble.mjs`의 `disconnectDepsFromEnv`).
  - `server/oauth/handoff-store.mjs`의 `createHandoffStore`에도 같은 모양의 `UpdateItem`이 있으나, 이 HEAD에서 `server/` 안의 호출처는 주석 한 곳뿐이다(운영 조립에 연결돼 있지 않다고 본다. 확인한 범위: `server/` 전체 `.mjs`에서 `handoff-store` 검색, 시험 제외).
  - 읽기·삭제·질의·트랜잭션은 이 테이블에 하지 않는다(코드 검색 기준). `ReturnValues: ALL_NEW`가 별도 읽기 권한을 요구하는지는 AWS 권한 참조로 확인하지 못했다 (**UNKNOWN**).
  - 필요한 IAM: 이 테이블 ARN에 `dynamodb:UpdateItem`. 테이블 이름과 Core(쓰는 쪽) 정책은 이 저장소에 없고 이 문서 범위 밖이다.
- `oauth-state`: `server/deploy/README.md:153` 1건. 테이블 이름 외의 저장소 계약은 없다.
- `platform-v2-auth-contract.md §4.7`, `§17.2.c`는 코드 주석에만 있다 (`server/oauth/keys.mjs`, `server/oauth/dynamo-adapter.mjs`, `server/deploy/README.md:148`). 계약 문서 본문은 이 저장소에 없다 (**UNKNOWN**: 외부 저장소 확인 필요).
- `oauth-state`의 실제 테이블 이름, 계정 상태 테이블 이름(`OAUTH_ACCOUNT_STATUS_TABLE`의 값)은 저장소에 없다 (**UNKNOWN**).

## 3. 함수 실행 역할 (execution role) 정책 초안

- 적용 안 함. 아래 JSON은 초안이다. `<...>`는 Owner가 채울 값이다. 값은 이 문서에 넣지 않는다.
- 원칙: 현재 코드가 실제로 부르는 테이블·동작·키 접두사만 허용한다. 저장소가 없는 것은 넣지 않는다.

### A. `oauth-state` 테이블 (항목 단위 동작, 키 접두사 제한)

> **R6-m1 정정.** 이전 목록(`AccessToken#`~`Interaction#` 7개와 `LoginOnce#`)대로 정책을 적용하면 로그인·해제·동의 경로가 거부된다. 아래는 이 HEAD(53c250c8)의 `server/oauth/*.mjs`를 검색해 확인한 전수 목록이다(줄 번호는 이 HEAD 기준, E표의 줄 번호는 그 이전 기준이라 낡았다). 새 접두사가 코드에 생기면 이 표도 함께 고쳐야 한다. 코드와 표를 대조하는 검사는 만들지 않았다(후속 제안: 접두사 상수와 이 표를 비교하는 시험).
>
> **테이블 구분.** "토큰"은 `OAUTH_TOKEN_TABLE`, "동의"는 `OAUTH_CONSENT_TABLE`이다. 기본값이 같은 `dev-platform-oauth-state`라서 한 테이블이면 두 열의 접두사를 모두 같은 정책에 넣어야 한다. 공용·분리는 아래 A-2를 본다.

#### A-1. 접두사 전수 표

| 접두사 | 테이블 | 필요한 작업 | TransactWrite 사용 | 근거 (코드) |
|---|---|---|---|---|
| `AccessToken#` | 토큰 | Get, Put, Delete | 아니오 | `dynamo-adapter.mjs`의 `upsert`(Put), `find`(Get), `destroy`(Delete), `cleanupGrantTokens`(정리 Delete), 검증 경로 `createDynamoReadStore`(Get) |
| `RefreshToken#` | 토큰 | Get, Put, Update(소비 표시·폐기 의도), Delete(조건부) | 예(회전: 이전 RT Update + 새 RT Put) | `dynamo-adapter.mjs`의 `transact`(회전 TransactWrite), `consume`(Update), `destroy`·`revokeRefreshTokenRequest`·`discardRacingChain`(조건부 Delete), `setRevokeCursor`·`completeRevokeRequest`(폐기 상태 Update) |
| `AuthorizationCode#` | 토큰 | Get, Put, Update(소비), Delete | 예(발급 `issueCodeGuarded`) | `dynamo-adapter.mjs`의 `issueCodeGuarded`(발급 TransactWrite: 코드 Put + 다른 항목 ConditionCheck), `consume`(소비 Update), `destroy`(Delete) |
| `Grant#` | 토큰 | Get, Put, Update(폐기 표시), ConditionCheck | 예(발급 시 동의 테이블 `Consent#` Update, 계정 상태 테이블 ConditionCheck와 함께 Put, 코드·회전 트랜잭션의 ConditionCheck) | `consent-store.mjs` `createGrantBacklink`(Grant Put은 `extraItems`), `dynamo-adapter.mjs`의 `issueCodeGuarded`·`upsert`(ConditionCheck), `revokeGrantRecord`·`drainRevokeRetries`(폐기 Update). `Grant#`의 `destroy`는 Delete 대신 폐기 표시라 `Grant#`에 Delete는 없다 |
| `GrantHistory#` | 토큰 | Get, Update, ConditionCheck | 예(Grant 발급에서 Update, 새 동의와 연결 해제에서 ConditionCheck) | `dynamo-adapter.mjs` `readGrantHistory`(Get)·`grantHistoryUpdate`, `backlink-proof.mjs` `createLostConsentGrantLister`(Get), `consent-store.mjs` `record`·`disconnect`, `handoff-step2.mjs`(RPL-619). Delete는 없다. **연결 해제가 꺼져 있어도 발급에 필요하다. 이 버전을 배포하기 전에 권한을 넣는다. 빠지면 새 연결이 실패한다** |
| `RevokeRetry#` | 토큰 | Get, Put, Update, Delete | 아니오 | `dynamo-adapter.mjs`의 `markRevokeRetry`(Put·Get), `setMarkerTtl`(Update), `drainRevokeRetries`(드레인 Get·Update·Delete). 질의는 §B-3의 `revoke-retry-index` |
| `RevokedChain#` | 토큰 | Get, Put, ConditionCheck | 예(회전의 ConditionCheck, 폐기 표식 Put) | `dynamo-adapter.mjs`의 `upsert`(회전 ConditionCheck), `rawGet`(Get), `revokeRefreshTokenRequest`(TransactWrite Put) |
| `Session#` | 토큰 | Get, Put, Delete, **Query(`uid-index`)** | 아니오 | oidc-provider 내부 모델. `Session.findByUid` → 어댑터 `findByUid`(`dynamo-adapter.mjs`) → `uid-index` Query(§B-2, 필수). 어댑터 `upsert`(Put)·`find`(Get)·`destroy`(Delete). **Delete는 oidc-provider가 부른다**: `node_modules/oidc-provider/lib/actions/end_session.js:169`(`session.destroy()`) |
| `Interaction#` | 토큰 | Get, Put, Delete, **Query(`uid-index`)** | 아니오 | 세션이 있는 interaction을 읽을 때 `provider.js:457`이 `Session.findByUid`를 부른다(§B-2, 필수). **재개 때 `node_modules/oidc-provider/lib/actions/authorization/resume.js:73`(`interactionSession.destroy()`)이 어댑터 `destroy`→Delete를 부른다.** 질의는 `uid-index`(§B-2) |
| `LoginInteraction#` | 토큰 | Get, Put, Update | 예(로그인 step2 트랜잭션의 Update) | `login-start.mjs` `createLoginStart`(Put·Get), `handoff-step2.mjs` `commitOnce`(TransactWrite Update), `assemble.mjs`의 `loginLoadInteraction`(Get)·`loginStep2`(`interactionKey`) |
| `DisconnectInteraction#` | 토큰 | Put, Get, Delete | 아니오 | `disconnect-flow.mjs` `createDisconnectStart`(Put), `createDisconnectConsume`(Get·Delete) |
| `DisconnectOp#` | 토큰 | Put(조건부), Get, Update | 아니오 | `disconnect.mjs` `createDisconnectService`의 `mapping`(Put·Get), `markCompleted`(Update). `dynamo-adapter.mjs`의 `DISCONNECT_OP_KEY_PREFIX`는 접두사 상수(폐기 표식의 `disconnectKey` 검사) |
| `LoginOnce#` | (폐기, DEC-168) | 없음 | 아니오 | 런타임 미사용. 권한을 주지 않는다. E22 |
| `Consent#` | 동의 | Get, Update, ConditionCheck | 예 | `consent-store.mjs`의 `createGrantSeal`·`createConsentStore`(Get), `writeConsentGeneration`·`createGrantBacklink`·`pinAuthorizationBinding`·`claimAuthorizationIssue`(TransactWrite), `grantConditionCheck`(ConditionCheck). 토큰 테이블 코드 발급 트랜잭션에서 `issueGuard`가 ConditionCheck(`assemble.mjs` `issueGuard`). `backlink-proof.mjs`의 `createBacklinkEnumerator`·`createLostConsentGrantLister`·`createBacklinkProof`(Get) |
| `AuthTx#` | 동의 | Get, Update, ConditionCheck | 예 | `consent-store.mjs`의 `markAuthorizationStart`·`closeAuthorizationTransaction`(Update), `pinAuthorizationBinding`·`claimAuthorizationIssue`(TransactWrite), `createGrantBacklink`(ConditionCheck), `handoff-step2.mjs` `commitOnce`(Update) |
| `ClientEpoch#` | 동의 | Get, Update, ConditionCheck | 예 | `consent-store.mjs`의 `readClientEpochAt`(Get), `writeConsentGeneration`(TransactWrite Update), `pinAuthorizationBinding`(ConditionCheck), `assemble.mjs` `issueGuard`(토큰 테이블 트랜잭션의 ConditionCheck) |

- 작업 이름은 DynamoDB 권한으로 옮기면 Get=`GetItem`, Put=`PutItem`, Update=`UpdateItem`, Delete=`DeleteItem`, ConditionCheck=`ConditionCheckItem`, TransactWrite=`TransactWriteItems`다. 트랜잭션 안의 각 항목은 해당 작업 권한(`UpdateItem`, `PutItem`, `ConditionCheckItem`)이 따로 필요하다.
- **여러 테이블에 걸친 트랜잭션.** 코드 발급(`issueCodeGuarded`)은 토큰 테이블의 코드 Put과 동의 테이블의 `Consent#`·`ClientEpoch#` ConditionCheck, 계정 상태 테이블의 ConditionCheck(`mcpRevokedAfter`)를 한 `TransactWriteItems`로 보낸다(`assemble.mjs` `issueGuard`). Grant 발급(`consent-store.mjs` `createGrantBacklink`)도 계정 상태 테이블의 ConditionCheck(`accountStatus`·`devAiAccess`·`mcpRevokedAfter`)를 같은 트랜잭션에 넣는다. 그래서 계정 상태 테이블에도 `ConditionCheckItem`이 필요하다(§C 참조). 로그인 step2(`handoff-step2.mjs` `commitOnce`)도 토큰 테이블(`LoginInteraction#` Update)과 동의 테이블(`Consent#`·`ClientEpoch#`·`AuthTx#`)을 함께 쓴다.
- oidc-provider 내부 모델(`Session#`, `Interaction#`, `AuthorizationCode#` 등)이 어댑터를 어떤 순서로 부르는지는 이 표가 어댑터 코드 기준이다. oidc-provider 쪽 호출은 `destroy`(`resume.js:73`, `end_session.js:169`)만 위에서 확인했다. 그 밖은 확인하지 못했다 (**UNKNOWN**).
- 아래 JSON은 위 표의 접두사를 모두 담은 초안이다(한 테이블에 모든 접두사를 두는 경우). 동의 테이블이 분리되면 `Consent#*`·`AuthTx#*`·`ClientEpoch#*`는 동의 테이블 쪽 Statement로 옮긴다.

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
        "Grant#*", "GrantHistory#*", "RevokeRetry#*", "RevokedChain#*", "Session#*", "Interaction#*",
        "LoginInteraction#*", "DisconnectInteraction#*", "DisconnectOp#*",
        "Consent#*", "AuthTx#*", "ClientEpoch#*"
      ]
    }
  }
}
```

검증 필요 (**UNKNOWN**):
- `dynamodb:LeadingKeys`가 `TransactWriteItems` 항목 전체에 적용되는지 AWS 서비스 권한 참조에서 확인해야 한다. 적용되지 않으면 이 문장은 넓어진다. 그 경우 Owner가 허용 범위를 다시 정한다.
- `TransactWriteItems` 자체 동작 권한이 별도로 필요한지 확인해야 한다.
- 위 JSON은 한 테이블에 모든 접두사를 두는 경우다. 테이블별로 나눈 Statement는 아래 A-2의 두 경우를 따른다.

**`DeleteItem` 좁히기 안내는 보류한다.** 이전 문구("드레인을 연결하지 않으면 `DeleteItem`을 `AccessToken#*`, `RefreshToken#*`, `AuthorizationCode#*`(와 `LoginOnce#*`)로 좁힐 수 있다")는 철회한다. 이유:
- oidc-provider가 `Interaction#`·`Session#`를 어댑터 `destroy`로 지운다. 확인한 호출: `resume.js:73`(`interactionSession.destroy()`), `end_session.js:169`(`session.destroy()`). 어댑터 `destroy`는 `Grant#`가 아니면 `DeleteCommand`를 보낸다(`dynamo-adapter.mjs` `destroy`).
- `DisconnectInteraction#`(`disconnect-flow.mjs` `createDisconnectConsume`)도 `DeleteItem`을 쓴다. 빠지면 해제 interaction 정리가 실패한다. (`LoginOnce#`는 DEC-168 폐기로 목록에서 뺐다.)
- 지금까지 코드로 확인한 `DeleteItem` 필요 접두사는 `AccessToken#`, `RefreshToken#`, `AuthorizationCode#`, `RevokeRetry#`(드레인), `Session#`, `Interaction#`, `DisconnectInteraction#`이다. oidc-provider의 `destroy` 호출을 모두 확인하지 못했으므로 이 목록이 전부라고 보지 않는다. 좁히는 것은 호출을 모두 확인한 뒤 Owner가 정한다. 지금은 좁히지 않는다.

#### A-2. 동의 테이블 공용·분리 (이 문서에서 정하지 않는다)

`OAUTH_CONSENT_TABLE`은 토큰 테이블과 같은 값으로 두거나 별도 테이블로 분리할 수 있다. **공용으로 쓸지 분리할지는 운영 세션·Owner 결정이다.** 이 문서는 정하지 않는다. 두 경우에 필요한 권한은 아래와 같다.

| 경우 | 토큰 테이블에 필요한 접두사 | 동의 테이블에 필요한 접두사 | 추가로 필요한 것 |
|---|---|---|---|
| 공용(같은 테이블, 현재 기본 `dev-platform-oauth-state`) | A-1 표의 모든 접두사 | (같은 테이블) | 정책 하나. GSI(`grantId-index`·`uid-index`·`userCode-index`·`revoke-retry-index`)도 이 테이블 것이다 |
| 분리(다른 테이블) | `AccessToken#`, `RefreshToken#`, `AuthorizationCode#`, `Grant#`, `GrantHistory#`, `RevokeRetry#`, `RevokedChain#`, `Session#`, `Interaction#`, `LoginInteraction#`, `DisconnectInteraction#`, `DisconnectOp#` | `Consent#`, `AuthTx#`, `ClientEpoch#` (`GetItem`, `UpdateItem`, `ConditionCheckItem`, `TransactWriteItems`) | 토큰 테이블 트랜잭션이 동의 테이블 항목을 `ConditionCheck`하므로(`issueGuard`), 토큰 테이블을 쓰는 이 Lambda 역할에 **동의 테이블의 `ConditionCheckItem`도** 필요하다. 로그인 step2도 두 테이블에 쓴다. 코드는 동의 테이블에 `Put`·`Delete`를 보내지 않는다(`consent-store.mjs`, `handoff-step2.mjs`, `backlink-proof.mjs`의 명령 종류 검색으로 확인) |

- 분리 때의 실제 동작은 이 저장소의 시험이나 배포로 확인하지 않았다. 코드가 두 테이블 이름을 따로 받는다는 점(`grantTable`/`consentTable`, `stateTable`/`consentTable` 인자)만 확인했다 (**UNKNOWN**: 분리 시험 NOT_RUN).
- `createBacklinkProof`(`backlink-proof.mjs`)는 토큰 테이블 `Scan`과 동의 테이블 `GetItem`을 쓴다. Lambda 코드는 이 함수를 호출하지 않는다. 호출처는 운영자가 로컬에서 돌리는 `server/deploy/scripts/backlink-proof.mjs` 하나이며, 이 파일은 Lambda 패키지에 들어가지 않는다. 발급 이력(`GrantHistory#`)은 토큰 테이블 `GetItem`으로 읽는다(RPL-619). 돌리는 주체에게는 토큰 테이블 `dynamodb:Scan`·`dynamodb:GetItem`(`GrantHistory#*`만)과 동의 테이블 `dynamodb:GetItem`만 필요하다(쓰기 권한 없음). 이 권한은 Lambda 실행 역할에 넣지 않는다. 누구에게 어떻게 줄지는 이 문서가 정하지 않는다.

### B. `oauth-state` 인덱스 질의 (좁힐 수 없음)

```json
{
  "Sid": "OAuthStateGrantIdIndexQuery",
  "Effect": "Allow",
  "Action": "dynamodb:Query",
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>/index/grantId-index"
}
```

- E12 (`dynamo-adapter.mjs` `cleanupGrantTokens`). 인덱스 질의는 `LeadingKeys`로 접두사를 제한할 수 없다. 함수 코드가 `Grant#`·`RevokeRetry#` 항목을 건너뛰는 방식에 기댄다. 이 점을 Owner가 알고 승인해야 한다.

### B-2. 필수: `uid-index` Query (R7-m1 정정, 이전 문구 "지금은 넣지 않는 쪽을 권한다"는 철회)

```json
{
  "Sid": "OAuthStateUidIndexQuery",
  "Effect": "Allow",
  "Action": "dynamodb:Query",
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>/index/uid-index"
}
```

이 권한을 빼면 세션이 있는 상태의 동의 단계와 `/token` 교환이 실패한다. 근거(코드를 읽어 확인한 호출 경로이며, 실제 IAM 환경에서 실행해 본 것은 아니다):
- **인터랙션 읽기.** `node_modules/oidc-provider/lib/provider.js:442-463`의 `#getInteraction`은 `interaction.session?.uid`가 있으면 `this.Session.findByUid(...)`(`:457`)를 부른다. `interactionDetails`(`:254-257`)와 `interactionResult`(`:222-226`)가 이 함수를 쓴다. 우리 동의 단계(`consent-flow.mjs`)는 `provider.interactionDetails`를 부른다. 실패하면 `DENIED`(403)로 끝난다.
- **어댑터.** `Session.findByUid`(`lib/models/session.js:37-38`) → 어댑터 `findByUid`(`dynamo-adapter.mjs`) → `findOneByIndex("uid-index", "uid", uid)`(`QueryCommand`, `IndexName: uid-index`).
- **토큰 조회.** `lib/models/token_helpers.js:7-20`의 `checkSessionBinding`은 토큰에 `expiresWithSession`이 true이면 `Session.findByUid(token.sessionUid)`(`:13`)를 부른다. 이 호출은 `AuthorizationCode`·`AccessToken`·`RefreshToken` 등의 `find`가 한다(`lib/models/authorization_code.js:38-39`, `access_token.js:26`, `refresh_token.js:57`).
  - `expiresWithSession`의 기본 구현은 `offline_access` 범위가 없으면 true다(`lib/helpers/defaults.js:309-311`). 이 저장소의 `server/oauth/*.mjs`는 이 설정을 바꾸지 않는다(검색 결과 0건). 우리 범위는 `mcp:read` 하나라서 기본값으로 true다.
  - 그래서 `/token`의 코드 교환과 oidc-provider를 거치는 토큰 조회는 `uid-index` Query를 쓴다고 읽힌다. 토큰에 `expiresWithSession`이 실제로 저장되는지는 저장 항목으로 확인하지 못했다 (**UNKNOWN**: 코드 읽기 기준. 로컬 E2E는 모든 권한이 열린 DynamoDB Local이라 이 부분의 증거가 되지 못한다). MCP 서버의 접근 토큰 검증은 별도 검증기(`verify-access.mjs`)가 테이블을 직접 읽으므로 이 경로와 다르다.
- 인덱스 Query는 `LeadingKeys`로 접두사를 제한할 수 없다(§B와 같다). 이 점을 Owner가 알고 승인해야 한다.

`userCode-index`는 계속 제외한다. device flow(`urn:ietf:params:oauth:grant-type:device_code`)를 쓰지 않기 때문이다(클라이언트 `grant_types`는 `authorization_code`·`refresh_token`뿐, `assemble.mjs`의 `clients`). 어댑터의 `findByUserCode`(`dynamo-adapter.mjs`)를 부르는 경로가 없다는 것은 코드 검색 기준이다. 이전 JSON에 있던 `userCode-index` 항목은 지웠다.

### B-3. 예약 폐기 재처리: `revoke-retry-index` Query (E18, 계약 §17.2.c.1 h)

```json
{
  "Sid": "OAuthStateRevokeRetryIndexQuery",
  "Effect": "Allow",
  "Action": "dynamodb:Query",
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_TOKEN_TABLE>/index/revoke-retry-index"
}
```

- 새로 필요한 실행 역할 권한은 이것 하나다. 표식·Grant의 Get·Update, 표식·토큰의 Delete는 §3 A에, 토큰 정리의 `grantId-index` Query는 §3 B에 이미 있다. 계정 상태·핸드오프 테이블과 Parameter Store는 쓰지 않는다.
- 예약(Scheduler) 역할은 이 함수 하나에 대한 `lambda:InvokeFunction`만 갖는다. DynamoDB 권한은 없다.
- 이 권한 없이 스위치를 켜면 실행이 실패로 끝난다(`revoke_retry_failed`). 인덱스 결과는 후보일 뿐이며 판정은 원본을 강한 일관성으로 다시 읽어서 한다.

### C. 계정 상태 테이블 (쓰기 없음: GetItem + 발급 트랜잭션의 ConditionCheckItem)

> **R6-m1 정정.** 코드 발급 트랜잭션(`dynamo-adapter.mjs` `issueCodeGuarded`, `assemble.mjs` `issueGuard`)이 이 테이블 항목을 `ConditionCheck`(`mcpRevokedAfter` 비교)한다. Grant 발급 트랜잭션(`consent-store.mjs` `createGrantBacklink`)도 같다(RPL-631). 그래서 `GetItem`만으로는 부족하고 `ConditionCheckItem`이 필요하다. 이전 초안은 `GetItem`만 있었다. 이 테이블에 쓰는 코드는 없다.

```json
{
  "Sid": "OAuthAccountStatusRead",
  "Effect": "Allow",
  "Action": ["dynamodb:GetItem", "dynamodb:ConditionCheckItem"],
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_ACCOUNT_STATUS_TABLE>"
}
```

- E13 (`dynamo-adapter.mjs` `createDynamoReadStore`), E14 (`provider-config.mjs` `createProviderConfig`). 키는 `accountId` 하나다. 이 테이블에 쓰는 코드는 없다.

### C-2. 핸드오프 테이블 `identity-handoff` (UpdateItem 하나)

```json
{
  "Sid": "OAuthHandoffConsume",
  "Effect": "Allow",
  "Action": "dynamodb:UpdateItem",
  "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/<OAUTH_HANDOFF_TABLE>"
}
```

- 로그인·해제 핸드오프 1회 소비(`identity-bridge.mjs` `createLoginBridgeConsumer`, `createDisconnectHandoffConsumer`). 위치와 근거는 §2의 `identity-handoff` 항목. 이전 초안에는 이 Statement가 없어, 적용하면 로그인 콜백과 해제 consume이 거부된다.
- `ReturnValues: ALL_NEW`의 별도 권한 필요 여부는 확인하지 못했다 (**UNKNOWN**).

### D. 함수 로그 (자기 로그 그룹 하나)

```json
{
  "Sid": "OAuthFunctionOwnLogs",
  "Effect": "Allow",
  "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
  "Resource": "arn:aws:logs:<REGION>:<ACCOUNT_ID>:log-group:/aws/lambda/<OAUTH_FUNCTION_NAME>:*"
}
```

- E20. 로그 그룹 생성은 배포 역할이 한다 (스크립트의 `ensure_log_group`). 실행 역할에는 없다. MCP 역할과 같은 방식이다.

### E. 현재 허용하지 않는 것

- `dynamodb:Scan`, `BatchGetItem`, `BatchWriteItem`: Lambda 요청 경로에는 없다. `Scan`은 활성화 전 점검 도구(`createBacklinkProof`, `backlink-proof.mjs`)만 쓴다. 운영자 명령 `server/deploy/scripts/backlink-proof.mjs`로만 돌리고 Lambda에서는 호출되지 않는다(§3 A-2). 실행 역할에 `Scan`은 계속 넣지 않는다.
- `ssm:*`, `kms:*`: 이번 초안에 없다. 키 연결 PR에서 추가 (F).
- `iam:*`, `lambda:*`: 없다.

### F. 후속 연결 시 추가할 권한 (지금 적용하지 않음)

- `ssm:GetParameter` on 서명 키 Parameter 두 개의 ARN (이름은 **UNKNOWN**, 연결 PR에서 정한다). E19.
- SecureString을 고객 관리형 KMS 키로 암호화하면 `kms:Decrypt`를 그 키 하나로 한정. 키 ARN은 **UNKNOWN**.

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
  Resource: !Sub arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${OAuthFunctionName}-exec
- Sid: OAuthPassExecRoleToLambdaOnly
  Effect: Allow
  Action: iam:PassRole
  Resource: !Sub arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${OAuthFunctionName}-exec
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
| `OAUTH_TOKEN_TABLE` | `runtime-verifier.mjs` | 스크립트가 필수로 받는다 |
| `OAUTH_ACCOUNT_STATUS_TABLE` | `runtime-verifier.mjs` | 스크립트가 필수로 받는다 |
| `OAUTH_RESOURCE_ID` | `runtime-verifier.mjs` (https 형식) | 스크립트가 필수로 받는다 |
| `OAUTH_ISSUER` | `assemble.mjs` (RPL-448) | 필수. 기본 `https://oauth.devai.ranikunlabs.com` |
| `OAUTH_CLIENT_ID` | `assemble.mjs` | 필수. 공개 클라이언트 식별자. 형식은 `^[A-Za-z0-9_-]{1,64}$`(G3 로그인 쿼리 형식과 같다, 배포 스크립트가 검사) |
| `OAUTH_CHATGPT_CLIENT_ID` | `assemble.mjs` (RPL-605), `oauth-lambda-deploy.sh` | 선택. ChatGPT 전용 공개 클라이언트(`devai-chatgpt`)의 식별자. 배포 스크립트가 받는다. 주지 않으면 함수에 있던 값을 유지하고, 함수에도 없으면 넣지 않는다(배포는 함수 환경을 통째로 쓰므로, 받지 않으면 다음 배포에 지워진다). 형식은 `^[A-Za-z0-9_-]{1,64}$`이고 `OAUTH_CLIENT_ID`와 같으면 중단한다. 콜백은 `https://chatgpt.com/connector_platform_oauth_redirect` 하나만 허용한다. 없으면 ChatGPT 클라이언트를 등록하지 않는다(fail-closed). 끄려면 `OAUTH_CHATGPT_CLIENT_OFF=true`(아래 "ChatGPT 끄기") |
| `OAUTH_CONSENT_TABLE` | `assemble.mjs` | 필수. 기본값 `dev-platform-oauth-state`(토큰 테이블과 같은 값, 동의 기록·인가 트랜잭션). 공용으로 둘지 별도 테이블로 분리할지는 **운영 세션·Owner 결정**이다. 두 경우의 IAM은 §3 A-2 참조 |
| `OAUTH_PROVIDER_JWK_PARAM` | `assemble.mjs` | 필수. SSM Parameter **이름**만 전달한다 (값 아님) |
| `OAUTH_COOKIE_KEYS_PARAM` | `assemble.mjs` | 필수. SSM Parameter **이름**만 전달한다 (값 아님) |
| `OAUTH_ORIGIN`, `OAUTH_DISCONNECT_RETURN_URL` | `assemble.mjs` | 선택, 둘이 함께. 연결 해제용. 주지 않으면 함수에 있던 값을 유지한다. 쓰기 전에 서버와 같은 검사(`readOAuthEnv`)로 확인한다 |
| `OAUTH_DISCONNECT_ENABLED` | `assemble.mjs` (RPL-447), `oauth-lambda-deploy.sh` | 선택, 기본 꺼짐. 정확히 `true`(켜기) 또는 `false`(끄기)만 받는다. 주지 않으면 함수의 현재 상태를 유지한다. `true`면 위 주소 두 개와 아래 허용 계정을 같은 명령에 함께 준다. 꺼짐→켜짐은 `OAUTH_DISCONNECT_ACTIVATION_CONFIRM` 확인 표시가 필요하다(아래 "연결 해제 켜기 전 조건"). `false`면 스위치를 빼고, 주소는 모양이 맞을 때만 남긴다(없거나 깨졌거나 한쪽뿐이면 넣지 않는다). 켜진 함수의 주소가 일부만 있거나 읽을 수 없으면 쓰기 전에 중단한다 |
| `OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES` | `assemble.mjs`, `disconnect-allowlist.mjs` (RPL-447), `oauth-lambda-deploy.sh` | 선택. 연결 해제를 처리할 계정. 계정 해시의 쉼표 목록 또는 단독 `all`. 스위치가 `true`여도 이 값이 없거나, 비었거나, 형식이 틀리거나, `all`과 해시가 섞이면 연결 해제 세 경로만 503이다(로그인·토큰은 그대로). 주지 않으면 함수에 있던 값을 유지한다. 값을 바꾸면 확인 표시가 필요하다(아래 "연결 해제 허용 계정") |
| `OAUTH_REVOKE_RETRY_ENABLED` | `scheduled-event.mjs`, `lambda-handler.mjs` (RPL-448 M-20), `oauth-lambda-deploy.sh` | 선택, 기본 꺼짐. 예약 폐기 재처리 스위치. 서버는 정확히 `true`만 켜짐으로 본다. 배포 스크립트는 `true` 또는 `false`만 받고, 주지 않으면 함수의 현재 상태를 유지한다. 색인과 §3 B-3 권한을 적용한 뒤에 켠다 |
| `OAUTH_DOCUMENT_SCOPES`, `OAUTH_DOCUMENT_SCOPES_SINCE` | `document-scopes.mjs` (RPL-633, 발효 전), `oauth-lambda-deploy.sh` | 선택, 기본 꺼짐. 문서 권한 스위치와 기준 시각(epoch 초, 숫자 10자리). 서버는 스위치가 정확히 `on`이고 기준 시각이 올바르고 지난 시각일 때만 켜짐으로 본다. 기준 시각 이후의 동의만 문서 권한으로 인정한다. 스크립트는 `on`·`off`만 받고, 주지 않으면 함수의 값을 유지한다. 꺼짐→켜짐이면 최근 10분 안의 시각(지금)만 받는다. MCP 함수에는 나중에 배포하더라도 OAuth 함수와 같은 값을 준다. 꺼짐→켜짐이면 `OAUTH_DOCUMENT_NOTICE_DATE`(공개한 개인정보 안내의 시행일, UTC 기준)도 함께 준다. 함수 환경에는 넣지 않는다 |
| `OAUTH_OFFICIAL_CLIENT_IDS` | `official-clients.mjs`, `env-core.mjs` (RPL-605, 발효 전), `oauth-lambda-deploy.sh` | 선택, 기본 꺼짐. Claude와 ChatGPT의 공식 앱 주소를 `client_id`로 받는 스위치. 서버는 정확히 `on`만 켜짐으로 본다. 스크립트는 `on`·`off`만 받고, 주지 않으면 함수의 값을 유지한다. 아래 "공식 앱 주소 켜기와 끄기"를 따른다 |
| `OAUTH_CONSENT_PATH` | `assemble.mjs` (RPL-447 G3) | 필수. 상호작용 주소 기준 경로(예: `/oauth/interaction`). 코드 기본값 없음. 빠지면 로그인 단계는 503 |
| `OAUTH_IDENTITY_LOGIN_URL` | `assemble.mjs` (RPL-447 G3) | 필수. Identity 로그인 주소(https, query·fragment 없음). 코드 기본값 없음. 값은 FE 로그인 경로의 운영 주소를 Owner가 정한다. 빠지거나 형식이 틀리면 로그인 시작은 503 |
| `OAUTH_HANDOFF_TABLE` | `assemble.mjs` (RPL-447 G3) | 필수. Identity 핸드오프 테이블 이름. Core가 쓰고 OAuth가 1회 소비한다. 빠지면 로그인 콜백과 시작 모두 503 |
| `OAUTH_RECONSENT_URL` | `assemble.mjs` (D2), `consent-flow.mjs` | 선택. 재동의 주소(https). 주지 않으면 함수에 있던 값을 유지한다. 서버 검사(`readOAuthEnv`)에 어긋나면 쓰기 전에 중단한다. 스크립트 모양 검사는 영문·숫자·`. _ / -`만 허용하므로 query·fragment가 필요하면 후속으로 넓힌다 |

**ChatGPT 연결 배포 순서 (RPL-605)**
1. 선행 조건: Identity 동의 클라이언트 표에 `devai-chatgpt`를 등록한다. platform-services 설정 `platform.identity.dev-ai.consent-clients[n].client-id / name / scopes-cap`(DevAiConsentClients.java)이며, 목록이 비어 있으면 동의가 fail-closed로 닫힌다. 이 저장소에서는 바꾸지 않는다.
2. 그다음 `OAUTH_CHATGPT_CLIENT_ID=devai-chatgpt`를 넣고 배포한다. 순서가 거꾸로면 동의 기록이 생기지 않아 연결이 끝나지 않을 수 있다. 한 번 넣은 뒤의 배포는 이 값을 생략해도 함수에 있던 값이 유지된다.
3. 기존 ChatGPT 연결은 `devai-claude` 이름의 grant로 남아 있다. 해제 또는 재연결로 정리한다.

**공식 앱 주소 켜기와 끄기 (RPL-605, 발효 전, 기본 꺼짐)**

목적: Claude와 ChatGPT의 공식 디렉터리에서 설치한 앱이 자기 공식 주소를 `client_id`로 보내도 연결되게 한다. 서버는 두 주소를 코드에 고정해 두고(`server/oauth/official-clients.mjs`), 로그인 중에 그 문서를 가져오지 않는다. 기존 `devai-claude`·`devai-chatgpt` 연결은 그대로다.

켜는 순서(앞 단계가 끝나기 전에 다음으로 가지 않는다):
1. platform-services: 두 주소를 받는 코드를 배포하고 동의 클라이언트 표에 두 행을 넣는다(platform-services `docs/runbooks/dev-ai-auth-config.md`).
2. 화면(oh-my-ai-fe): 로그인·동의 화면이 두 주소를 받는 버전을 배포한다.
3. 공식 문서 대조: `node server/deploy/scripts/official-client-check.mjs`. 종료 코드 `0`은 일치, `10`은 고정값과 다름, `20`은 가져오지 못함이다. `0`이 아니면 켜지 않는다. 읽기 전용이고 비밀값이 필요 없어 켠 뒤 주기 확인에도 같은 명령을 쓴다.
4. OAuth 서버: 코드를 배포하고 `OAUTH_OFFICIAL_CLIENT_IDS=on`을 준다.
5. 확인: `/.well-known/oauth-authorization-server`에 `client_id_metadata_document_supported: true`와 `token_endpoint_auth_methods_supported: ["none"]`이 보인다. 그다음 실제 앱으로 연결한다.

끄기와 되돌리기:
- 끄기는 `OAUTH_OFFICIAL_CLIENT_IDS=off`다. 이전 코드로 되돌릴 때는 먼저 끈다. OAuth 서버를 끈 뒤에 화면과 Identity를 되돌린다.
- 끄거나 이전 코드로 되돌리면 공식 주소로 연결한 이용자의 갱신이 `invalid_client`로 거부된다. 이미 나온 접근 토큰은 최대 30분 동작하고, 그 뒤에는 앱이 다시 연결해야 한다. `devai-claude`·`devai-chatgpt` 연결은 영향이 없다.
- 끄기는 Grant를 폐기하지 않고, 끈 뒤에는 그 주소의 `/disconnect/start`가 400이다. 완전히 끊으려면 끄기 전에 해제한다. 다시 켜면 폐기하지 않은 갱신 토큰(유휴 30일, 절대 90일 안)이 다시 쓰일 수 있다.
- 계정 단위 차단과 계정 삭제는 스위치와 상관없이 적용된다.

거절 기록: 등록되지 않은 `client_id`는 `{"event":"oauth_http_refused","route":"authorize","error":"invalid_client"}`, 등록되지 않은 `redirect_uri`는 `"error":"invalid_redirect_uri"`로 남는다. 주소와 식별자는 남기지 않는다.

**ChatGPT 끄기 (RPL-605)**
- 끄는 법: `OAUTH_CHATGPT_CLIENT_OFF=true`로 배포한다. `OAUTH_CHATGPT_CLIENT_ID`와 함께 주면 중단한다. 함수의 값이 깨졌어도 이 방법으로 뺄 수 있다.
- 값을 비우면(또는 주지 않으면) 함수에 있던 값을 그대로 이어받는다. `true`가 아닌 다른 값(`false`, `TRUE`, `1` 등)은 AWS를 부르기 전에 중단한다.
- 끈 뒤 Claude 클라이언트(`OAUTH_CLIENT_ID`)와 다른 설정은 그대로 남는다.
- 확인 방법: 배포 로그의 `ChatGPT 클라이언트: 꺼짐`(끄기 입력)·`이어받음`·`켜짐` 중 하나가 한 줄로 나온다. 이 줄이 미리보기 역할이며, 별도 미리보기 모드는 없다. 값은 출력하지 않는다. 배포 뒤 함수에 키가 남았는지는 값 없이 확인한다: `aws lambda get-function-configuration --function-name dev-platform-oauth --query "contains(keys(Environment.Variables), 'OAUTH_CHATGPT_CLIENT_ID')" --output text` (`False`여야 한다, 계정 프로필·리전은 실행하는 쪽 설정을 쓴다).
- 끄기는 Grant를 폐기하지 않는다. 연결까지 폐기하려면 끄기 전에 해제한다. 끈 뒤에는 `/disconnect/start`가 400으로 거부한다(`server/oauth/disconnect-flow.mjs`: 허용 클라이언트 목록에 없는 `clientId`는 `invalid_request`). 해제 흐름은 별도 스위치와 허용 계정이 필요하다.
- 운영 주의: 같은 ID로 다시 켜면, 폐기하지 않은 갱신 토큰이 다시 쓰일 수 있다. 다시 켜기 전에 해제 여부와 남은 Grant를 확인한다.
- 이미 발급된 토큰의 동작 (서버 코드 확인, 서버 코드는 바꾸지 않음):
  - 갱신(refresh): 클라이언트 목록(`server/oauth/assemble.mjs`)에서 ChatGPT 클라이언트가 빠지므로, 그 ID로 오는 갱신 요청은 OIDC 라이브러리의 클라이언트 조회 단계에서 거부된다. 실제 응답은 호출로 확인하지 않았다(NOT_RUN).
  - 접근 토큰: 불투명(opaque) 토큰이고 수명은 30분이다(`server/oauth/provider-config.mjs`). 접근 검증(`server/oauth/verify-access.mjs`)은 클라이언트 목록을 보지 않고 토큰 기록·Grant·계정 상태만 본다. 그래서 끈 뒤에도 만료(최대 30분)까지 동작할 수 있고, Grant가 폐기되면 그 즉시 거부된다.
  - 갱신 토큰 기록은 끈 뒤에도 테이블에 남는다(절대 수명 90일까지). 쓸 수는 없지만 기록을 지우지는 않는다.

**연결 해제 켜기 전 조건 (꺼짐→켜짐, RPL-447 3차)**
- 켜기 조건의 원문은 harness-foundation-docs dev의 [platform-v2-auth-contract.md](https://github.com/ranikun-labs/harness-foundation-docs/blob/dev/docs/contracts/backend-service-foundation/platform-v2-auth-contract.md) §10.2.a(P1–P4)에 있다. 이 문서는 현재 상태값을 복사하지 않는다. 원문을 본다.
- 조건: 네 조건이 모두 닫히고, 백링크 점검(`createBacklinkProof`) PASS 기록과 Owner 승인이 있어야 켠다. **RPL-619(연결 해제 뒤 재연결 문제)가 해결되기 전에는 일반 계정에 열지 않는다.** 서버 게이트 주석은 `server/oauth/assemble.mjs`의 연결 해제 "활성화 게이트"와 `server/oauth/backlink-proof.mjs`에 있다.
- 격리된 시험 예외(DEC-181, Owner 결정 2026-12-22): DEV의 지정 시험 계정에만 효력이 있다. 근거는 dev에 병합된 [계약](https://github.com/ranikun-labs/harness-foundation-docs/blob/dev/docs/contracts/backend-service-foundation/platform-v2-auth-contract.md) §10.2.a·§10.2.b(harness-foundation-docs PR 151)다. 일반 계정과 PROD에는 적용하지 않는다. 서버 측 격리 검증(아래 2·3번)은 필수다. 조건 원문은 계약을 따르고, 여기에는 실행 순서만 적는다.
  1. DEV에서만, 허용 목록에 시험 계정만 넣고 한다. `all`은 이 예외로 쓸 수 없다.
  2. 켜기 전: 배포할 SHA와 같은 커밋에서 목록 밖 거부와 쓰기 0건(해제 기록·동의·Grant) 자동 시험이 통과했는지, 배포 로그의 `범위: 허용 계정 N개`가 시험 계정 수와 같은지 확인한다. 격리를 확인할 수 없으면 켜지 않는다.
  3. 켠 직후, 시험 계정을 해제하기 전에: 목록 밖 시험용 계정 1개가 거부되는지 로그 코드 `disconnect_account_not_allowed`와 쓰기 0건으로 확인한다. 실패하면 바로 끈다.
  4. 시험 배포는 **커밋 SHA + 비식별 설정 버전 번호**로 식별해 점검 기록에 남긴다. 허용 목록이 바뀔 때마다 새 번호를 쓴다. 목록의 값이나 해시는 기록하지 않는다. 둘 중 하나라도 다르면 다른 배포이므로 2번부터 다시 확인하고, 이전 결과와 합쳐 PASS로 하지 않는다.
  5. 한 번의 시험이 끝나면 끈다. 실패하거나 결과가 불명확해도 끈다. 이 시험의 성공은 일반 공개 조건의 PASS가 아니다.
- 발급 이력을 쓰는 버전의 배포와 켜기 순서 (RPL-619, 계약 §10.2.a "발급 이력"):
  1. 먼저 Lambda 역할에 `GrantHistory#*` 권한을 넣는다(§3 A-1). 연결 해제가 꺼져 있어도 필요하다.
  2. 새 버전은 `OAUTH_DISCONNECT_ENABLED=false`로 배포한다. Grant 목록(`grants`)까지 담고 새 동의가 그 목록을 이어받는 버전만 배포한다. 목록 없는 이력이 있으면 그 계정은 새로 연결할 수 없다.
  3. 옛 버전이 요청을 더는 받지 않고 진행 중이던 요청도 끝난 뒤에 백링크 점검을 새로 돌린다. 그 전의 PASS는 쓰지 않는다.
  4. 점검이 PASS여야 켤 수 있다. 발급 이력이 없는 Grant가 하나라도 있으면 FAIL이다. 이력을 나중에 채우는 작업은 별도 승인이 필요하다.
  5. 계약이 main에 병합되기 전의 시험은 **실제로 연결된 시험 계정으로만** 한다. 연결 이력이 없는 계정의 해제 완료 판정은 그 전에 쓰지 않는다. 코드는 이를 막지 않으므로 절차로 지킨다.
  6. 로그 코드: `oauth_grant_history_invalid`는 이력을 읽을 수 없어 그 계정의 연결을 막았다는 뜻이고, `oauth_grant_history_too_large`는 목록이 저장소 항목 크기 한도를 넘었다는 뜻이다. 식별자는 남기지 않는다.
  7. 발급 이력의 목록이나 이어받기를 모르는 버전으로 되돌리기 전에 연결 해제를 먼저 끈다. 다시 켜려면 둘 다 하는 버전을 배포하고 3번부터 다시 한다.
- **이전 버전으로 되돌리기 전에는 반드시 먼저 끈다.** 허용 계정 판정이 없는 버전은 목록을 적용하지 않는다. 순서는 아래 "이전 버전으로 되돌리기"를 따른다.
- 백링크 점검 실행 (운영자, DEV 테이블 읽기 전용, 먼저 `server/`에서 `npm ci`):

  ```text
  AWS_REGION=<리전> OAUTH_TOKEN_TABLE=<dev-...> OAUTH_CONSENT_TABLE=<dev-...> node server/deploy/scripts/backlink-proof.mjs [--run]
  ```

  - `--run`이 없으면 계획만 출력하고 네트워크를 호출하지 않는다. 테이블 이름은 배포된 함수에 넣은 값과 같아야 한다. 명령은 이 일치와 AWS 계정을 확인하지 않는다.
  - 종료 코드: 0 PASS, 1 FAIL(미연결 있음), 2 확인 불가(UNKNOWN: 읽기 실패·해석 불가·0건), 3 실행 안 함(계획만·입력 오류·의존성 없음). 0건은 `no_grants`로 표시하며 PASS가 아니다.
  - 출력(판정·개수·시각·소스 SHA)을 점검 기록으로 남긴다. PASS가 기능을 켜지 않는다. 활성화는 Owner 승인이다.
  - PASS는 점검 시각 기준 백링크 누락 0건만 뜻하며 P1–P4 충족이 아니다.
  - 운영자는 배포 함수의 테이블 설정과 대조했다는 확인을 점검 기록과 함께 비공개 기록으로 남긴다. 테이블 이름과 계정 정보는 공개 저장소·PR에 적지 않는다.
- 스크립트는 켜기를 `OAUTH_DISCONNECT_ACTIVATION_CONFIRM=backlink-pass-owner-approved`가 있을 때만 진행한다. 이 값은 사람의 확인 표시일 뿐 PASS 증명이 아니다. 함수 환경에는 저장하지 않는다.
- 스크립트는 점검 기록과 Owner 승인을 검사하지 않는다. 확인 표시가 있어도 사실과 다를 수 있으니 켜기 전에 원문과 기록을 먼저 확인한다.
- 확인 표시가 필요한 경우: 꺼짐(또는 새 함수)→켜짐, 주소가 없던 켜진 함수에 주소를 새로 주는 경우, 허용 계정을 바꾸는 경우(`all` 전환 포함, 스위치가 꺼져 있어도 같다). 허용 계정이 `all`이면 문구가 `all-accounts-p1-p4-closed-owner-approved`로 다르다. 시험용 문구로는 `all`이 통과하지 않고, 반대도 같다. 이미 켜져 있고 주소와 허용 계정도 유효한 함수를 이어받는 재배포에는 필요 없다.
- 끄기 (예외가 있다):
  - 허용 계정: 끌 때 유효한 값은 남기고, 함수에서 이어받은 깨진 값은 명시 `false`일 때만 뺀다. 입력 없는 재배포는 깨진 값이 있으면 중단한다.
  - 항상 열려 있는 것: 명시 `OAUTH_DISCONNECT_ENABLED=false`로 끌 때, 함수에서 이어받은 연결 해제 주소(깨졌거나 한쪽만 있거나 서버가 거부하는 값)와 재동의 주소(깨진 값)는 넣지 않고 끈다. 로그에 알린다. 근거: 서버는 깨진 `OAUTH_ORIGIN`이 있으면 스위치와 상관없이 모든 요청을 403으로 막는다(`readOAuthEnv`·조립의 `originInvalid`).
  - 입력 없는 재배포: 깨진 주소가 있으면 말없이 빼지 않고 중단한다. 해결 방법(명시 false, 또는 올바른 주소 입력)을 안내한다.
  - 입력한 값은 빼지 않는다. 입력한 주소·재동의 주소가 서버 검사에서 틀리면 중단한다.
  - ChatGPT 클라이언트 ID: `OAUTH_CHATGPT_CLIENT_OFF=true`로 뺀다(함수 값이 깨졌어도 뺀다). 입력 없이 깨진 값을 그대로 두려 하면 중단한다. 끄기 방법은 위 "ChatGPT 끄기" 절을 따른다.
  - 예외 (끌 수 없음, 중단): 환경 조회 실패(`Environment.Error`, 읽기 오류). 값을 알 수 없어 추측하지 않는다.
- 이전 버전으로 되돌리기 (허용 계정 판정이 없는 SHA, RPL-447 이전. 발급 이력의 목록이나 이어받기를 모르는 SHA도 같은 순서다):
  1. 현재 버전에서 `OAUTH_DISCONNECT_ENABLED=false`로 배포한다.
  2. 배포가 끝났고 로그가 `켜짐 → 꺼짐`(이미 꺼져 있었으면 `꺼짐 → 꺼짐`)인지, `/disconnect/start`가 503인지 확인한다.
  3. 확인한 뒤에만 이전 SHA를 배포한다. 1번이나 2번이 실패하면 되돌리기를 진행하지 않는다.
  4. 이전 버전에서는 연결 해제를 켜지 않는다. 다시 켜려면 허용 계정 판정이 있는 버전을 먼저 배포한다.
- 되돌리기(ChatGPT 클라이언트 ID): `OAUTH_CHATGPT_CLIENT_OFF=true`로 뺀다. 재동의 주소는 스크립트로 지울 수 없다. 함수 환경은 통째로 바뀌므로, 나머지 키를 보존해 직접 고치거나(Owner 승인 후) 바꿀 값을 명시해 다시 배포한다.
- 쓰기 직전 재확인: 이어받는 값은 첫 읽기 한 번으로 정하고, 설정 쓰기(`update-function`) 바로 앞에 같은 값을 다시 읽어 다르면 중단한다. 재확인과 설정 쓰기 사이에는 로그 그룹 확인·생성 호출이 한 번 있다. 그 사이에 바뀐 값은 이번 실행이 잡지 못한다(한계).

**연결 해제 허용 계정 (RPL-447)**
- 목적: 연결 해제를 시험할 때 일반 사용자의 연결에 영향이 없게 한다. 목록에 있는 계정만 해제하고, 나머지는 503 `DisconnectUnavailable`이다. 판정은 서버가 일회용 전달에서 얻은 계정으로 하며, 해제 기록·동의·Grant를 쓰기 전에 한다.
- **이 설정은 활성화 승인이 아니다.** 스위치 기본값은 꺼짐이고 위 "켜기 전 조건"은 그대로다. `all`은 P1–P4가 모두 닫히고, 계약의 ④a·④b 조건을 충족하고, Owner가 따로 승인한 뒤에만 쓴다. RPL-619가 해결되기 전에는 이 조건과 상관없이 `all`을 쓰지 않는다.
- 값 만들기: `devai-disconnect-allow-v1:<계정 ID>`의 SHA-256, 소문자 16진수 64자. 여러 개면 공백 없이 쉼표로 잇는다. 계정 ID가 셸 기록에 남지 않게 입력으로 받는다.

  ```text
  read -rs ID && printf 'devai-disconnect-allow-v1:%s' "$ID" | sha256sum | cut -d' ' -f1; unset ID
  ```

- 배포 로그는 값 없이 `범위: 허용 계정 N개` 또는 `범위: 전체 계정`만 알린다.
- 목록 밖 거부는 서버 로그에 `{"event":"disconnect_account_not_allowed"}` 한 줄로 남는다. 계정·해시는 남지 않는다. 저장소 장애도 같은 503이지만 이 코드는 없다.
- 계정 ID와 해시는 공개 저장소·PR에 적지 않는다. 해시도 계정 ID를 아는 사람은 대조할 수 있다.
- Lambda 환경변수는 전부 합쳐 4KB까지다. 목록은 시험 계정 몇 개만 넣는 용도다.
- 알려진 한계: 목록 밖 사람도 시작과 화면은 열린다. 그때 시작 기록 한 줄이 남고, 본인의 60초짜리 일회용 전달이 소모된다. 연결 자체는 바뀌지 않는다.
- 알려진 한계: 목록에서 계정을 빼도 이미 접수된 해제의 폐기 재시도는 끝까지 진행된다.

- 값은 이 문서와 스크립트 출력에 넣지 않는다. 스크립트는 위 이름만 함수에 넣고, 값을 출력하지 않는다 (시험으로 확인).

## 6. 실행 방법과 Owner 승인 전 체크리스트

- 로컬(Owner)에서만 실행한다. CI workflow에는 연결하지 않았다.

```text
OAUTH_LAMBDA_ENABLE=1 OAUTH_TOKEN_TABLE=<...> OAUTH_ACCOUNT_STATUS_TABLE=<...> OAUTH_RESOURCE_ID=<...> \
  OAUTH_CLIENT_ID=<...> OAUTH_CONSENT_TABLE=dev-platform-oauth-state OAUTH_PROVIDER_JWK_PARAM=<Parameter 이름> OAUTH_COOKIE_KEYS_PARAM=<Parameter 이름> \
  OAUTH_CONSENT_PATH=<상호작용 경로> OAUTH_IDENTITY_LOGIN_URL=<Identity 로그인 주소> OAUTH_HANDOFF_TABLE=<핸드오프 테이블> \
  server/deploy/oauth-lambda-deploy.sh deploy --account <계정 ID> --region <리전>
```

Owner 승인 전 필요한 것:
1. 실행 역할 `dev-platform-oauth-exec`(Terraform이 만든다)을 확인하고 §3 정책을 적용한다 (Owner 게이트).
2. 배포 역할에 §4 문장을 넣는다 (Owner 게이트). `github-oidc-deploy-role.yaml`은 그 뒤 Owner가 수정한다.
3. §2의 UNKNOWN 항목 (`TransactWriteItems`·`LeadingKeys`, `Session#`·`Interaction#` 호출, 계약 문서)을 확인한다.
4. 함수를 만든 뒤에도 Function URL이 없음을 확인한다 (스크립트가 배포 전에 확인한다).

## 7. 이 문서 범위 밖 (알려 둘 것)

- MCP 함수에 `OAUTH_MCP_AUTH`를 켜면 MCP 함수도 토큰·계정 테이블을 읽는다 (`server/src/lambda.mjs`, `server/oauth/runtime-verifier.mjs`). 그 권한은 MCP 실행 역할 쪽의 별도 초안이 필요하다. 이 문서는 OAuth 함수만 다룬다.
- 커스텀 도메인(PR #465)은 이 경로와 겹치지 않는다. 그 PR의 `lambda-pilot.sh` 변경과 충돌하지 않도록 이 경로는 별도 스크립트로 만들었다. 공개 노출 연결은 후속 PR이다.
- 예약 폐기 재처리의 색인·권한·예약 생성은 platform-infra 몫이다. 실제 AWS에서의 동작은 확인하지 않았다 (NOT_RUN).
