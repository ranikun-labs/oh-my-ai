# 베타 운영자 절차 (RPL-464)

이 문서는 Owner가 AWS CLI로 베타 신청을 조회·승인·거절·재발급·삭제 요청하는 최소 절차다.
기능은 OFF 상태이며, 이 문서의 명령은 운영자 Lambda가 배포되고 IAM 권한이 부여된 뒤에만 쓸 수 있다.

> **활성화 전제(미충족)**: 인프라 #85 정책에서 `list`(Scan)와 `delete-request`(DeleteItem)가 거부되어 현재 불가다. 삭제 권한 경계는 Owner 결정 대기다. 공개 역할(invite_accept)은 #85의 DenyTransactionalItemCalls 때문에 트랜잭션 쓰기가 거부되어 수락 요청 전체가 AccessDenied로 실패한다. 공개 역할에 트랜잭션 쓰기 허용 필요(Infra, Owner Gate). 충족 전에는 이 명령을 운영에서 쓰지 않는다. 현재 권한은 아래 "운영자 IAM 권한 현황"을, 확인 항목은 문서 끝의 "활성화 전 확인"을 본다.

## 원칙
- 인증은 IAM 권한이다. 호출자는 `lambda:InvokeFunction` 권한을 가진 Owner 주체만 쓴다. 요청 본문의 값으로 권한을 주장하지 않는다.
- 운영자 Lambda에는 Function URL과 API Gateway 공개 경로를 두지 않는다. 호출은 AWS CLI 또는 콘솔에서만 한다.
- 응답에 재발급 토큰이 들어 있을 수 있다. 응답을 티켓·채팅·로그에 붙여 넣지 않는다. 전달 뒤 즉시 폐기한다.
- 실행 기록은 CloudTrail의 Invoke 이벤트와 Lambda 로그의 `requestId`로 맞춘다. 로그에는 이메일·토큰·이름이 없다.
- 삭제 요청은 되돌릴 수 없다. 실행 전에 신청 ID와 결정 기록을 확인한다.

## 호출 형식
아래 값은 모두 placeholder다. 실제 함수 이름·리전·계정 ID는 운영 세션의 설정에서 확인하고 문서에 적지 않는다.

```bash
aws lambda invoke \
  --function-name <BETA_OPERATOR_FUNCTION_NAME> \
  --region <AWS_REGION> \
  --cli-binary-format raw-in-base64-out \
  --payload '<JSON_PAYLOAD>' \
  /dev/stdout
```

`JSON_PAYLOAD`는 아래 다섯 형태 중 하나다.

| 동작 | payload | 설명 |
|---|---|---|
| 목록 | `{"action":"list"}` 또는 `{"action":"list","status":"pending"}` | **현재 불가**(Scan 권한 거부). 경계 확장 후 가능. 신청 ID·상태·시각만 나온다. 이름·이메일은 나오지 않는다. |
| 승인 | `{"action":"approve","email":"<신청 이메일>","applicationId":"<신청 ID>","decisionRef":"<결정 기록 참조>"}` | 신청 ID가 현재 신청과 같을 때만 승인한다(없으면 `application_id_required`). 같은 결정을 다시 보내도 안전하다(멱등). 반대 결정은 거부된다. |
| 거절 | `{"action":"reject","email":"<신청 이메일>","applicationId":"<신청 ID>","decisionRef":"<결정 기록 참조>"}` | 신청 ID가 현재 신청과 같을 때만 거절한다(없으면 `application_id_required`). 승인된 신청을 거절로 바꾸지 않는다. |
| 재발급 | `{"action":"reissue","email":"<신청 이메일>"}` | 승인되고 아직 소비되지 않은 신청만. 이전 토큰은 즉시 무효다. |
| 재발송 | `{"action":"resend-invite","email":"<신청 이메일>","applicationId":"<신청 ID>"}` | 발송 기록이 `send_failed`(확실히 미발송)일 때만 가능하다. 성공하면 새 토큰을 보내며 이전 토큰(수동 reissue 토큰 포함)은 즉시 무효다(reissue와 같은 규칙). `send_unknown`은 자동·수동 재발송 대상이 아니라 수동 확인 대상이다. 승인 뒤 90일 보관 상한이 지나면 거부한다. |
| 삭제 요청 | **현재 불가**(DeleteItem 권한 거부, 경계 확장 후 가능). `{"action":"delete-request","email":"<신청 이메일>","applicationId":"<신청 ID>"}` | 신청 ID가 현재 신청과 같을 때만 신청·연결 항목·발송 기록을 함께 지운다. 신청 ID는 `list`로 확인한다. 같은 요청을 다시 보내면 `deleted:false, reason:"not_found"`다. |

`decisionRef`는 Jira 키나 Owner 결정 기록 링크처럼 감사용 참조 문자열이다. 인증 수단이 아니다.

## 응답 해석
- `ok:true`: 동작이 끝났다(또는 이미 같은 상태다).
- `ok:false, reason:"not_found"`: 신청이 없다.
- `ok:false, reason:"already_decided"`: 이미 반대 결정이 적용됐다. `status`에 현재 상태가 나온다.
- `ok:false, reason:"not_approved"` / `"already_consumed"` / `"not_issued"`: 재발급 조건이 맞지 않는다.
- `ok:false, reason:"application_id_required"`: 승인·거절 요청에 `applicationId`가 없다. 아무것도 바꾸지 않았다. `list`로 신청 ID를 확인해 같은 요청에 넣는다.
- `ok:false, reason:"mismatch"`: 승인·거절하지 않았다. 신청 ID가 현재 신청과 다르다(옛 요청이거나 같은 이메일로 새 신청이 들어왔다). 현재 상태는 알려주지 않는다. `list`로 현재 신청 ID를 확인한 뒤 판단한다.
- `ok:false, reason:"already_decided", status:"expired"`: 승인·거절하지 않았다. 대기 신청 30일 기한이 지나 결정할 수 없다(저장 상태는 바꾸지 않는다).
- 재발급·재발송은 승인 뒤 90일 보관 상한(결정 시각 + 90일)을 넘으면 `reason:"expired"`로 거부한다(재발송은 `ok:false, reason:"resend_rejected", detail:"expired"`). 이 거부는 신청이 이미 소비됐는지 드러내지 않는다. 소비 여부와 상관없이 같은 응답이다.
- `ok:true, deleted:false, reason:"mismatch"`: 삭제하지 않았다. 신청 ID가 현재 신청과 다르다(옛 요청이거나 새 신청이 이미 들어왔다). `list`로 현재 신청 ID를 확인한 뒤 판단한다.
- `ok:true, deleted:false, reason:"conflict"`: 삭제하지 않았다. 신청 ID는 같지만 삭제 중 재발급 등으로 연결 항목이 계속 바뀌어 재시도 상한(3회)까지 충돌했다. 아무것도 지워지지 않았으므로 `list`로 신청을 확인한 뒤 같은 요청을 다시 보낸다.
- `ok:false, reason:"unknown_action"` / `"invalid_input"` / `"invalid_status"`: 요청 형식을 고친다. `delete-request`에 `applicationId`가 없으면 `invalid_input`이다.
- `ok:false, reason:"internal_error"`: 상태를 모른다. 목록과 신청 상태를 다시 조회해 확인한 뒤 같은 요청을 재시도한다.

## 응답이 유실됐을 때
1. `list`로 신청 상태를 다시 본다. 현재 `list`는 불가(Scan 거부)하므로 이 확인 경로는 경계 확장 전까지 없다.
2. 상태가 기대와 같으면 끝이다. 승인·거절은 같은 요청을 다시 보내도 안전하다.
3. 재발급 토큰을 받지 못했다면 `reissue`를 한 번 더 보낸다. 이전 토큰은 무효가 된다.

## 운영자 IAM 권한 현황 (Infra #85, HEAD c176ee0 기준 확인)
- 허용된 작업: `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`. 키 접두사 범위 안에서만 되며, 트랜잭션 안에서도 된다.
- 거부된 작업: `dynamodb:Scan`과 `dynamodb:DeleteItem`(boundary가 막음), `dynamodb:ConditionCheckItem`, `dynamodb:TransactGetItems`(명시적 Deny, c176ee0 tf 157–159에서 확인).
- 따라서 현재 상태:
  - `list`: 현재 불가(Scan 거부).
  - `approve`, `reject`, `reissue`: 가능(Get/Put/Update).
  - `delete-request`: 현재 불가(DeleteItem 거부, 조건 검사 항목도 거부). 삭제 권한이 필요하면 Beta boundary에 `DeleteItem`을 추가해야 하며, 이는 Owner 결정이다.
- `dynamodb:TransactWriteItems`는 권한 항목으로 적지 않는다. 트랜잭션 호출의 권한은 트랜잭션 안의 항목별 작업으로 판정된다(검수 지적 D475-M02).
- 경계 확장(Scan·DeleteItem 등 추가)은 Owner 결정 대기다. 결정 전까지 이 문서나 인프라 정책에 추가하지 않는다.
- 거부된 동작은 `AccessDenied`로 실패한다. IAM 정책 변경은 인프라 PR의 Owner Gate다.

## 알려진 한계
- 재시도 한계값(NOTE-1, 코드 미변경): 트랜잭션 재시도(`common.mjs` transact)는 같은 입력을 그대로 다시 보낸다. 그래서 재시도에서도 첫 판정의 만료 한계값(`:limit`)이 그대로 유지된다. 재시도 사이 지연이 한계값을 넘기면 만료된 초대 토큰이 소비될 수 있다. 재시도는 TransactionConflict에서만 일어난다.
- 재시도 예산(D475-Dm01, 코드 변경): 삭제 요청의 재시도 예산은 바깥 루프 하나(`DELETE_MAX_ATTEMPTS`, 3회)다. 트랜잭션은 그 안에서 한 번만 보낸다. 다른 경로의 트랜잭션 재시도(최대 3회)는 그대로다.
- 발송 기록 세대(m04, 코드 변경): 발송 기록은 신청 ID 기준으로 갈라진다. 삭제 뒤 남은 옛 신청의 기록은 새 신청의 키와 겹치지 않아 새 신청의 초대 발송을 막지 않는다. 단 옛 신청 기록을 운영자 삭제로 지울 수 없는 경우(운영자 역할의 DeleteItem 거부)에는 그 기록이 `list`·조회에서 옛 세대 상태로 보일 수 있다. TTL은 즉시 삭제를 보장하지 않으며, 만료 뒤 자동 정리를 단정하지 않는다.
- 롤백 뒤 남는 조회 항목(R6m01, 알려진 한계): 가입 티켓 롤백은 새로 기록한 티켓 행을 지우지 않는다. 그 행은 토큰 해시로만 식별되고, 신청 키(이메일 해시)를 같이 가리킨다. 상태는 바뀌지 않는다. 정리는 30일 보존 작업에서 한다.
- 고아 티켓 행(R6-m02, 알려진 한계): 삭제·재발급으로 더 이상 쓰이지 않는 티켓 행이 남을 수 있다. 상태를 바꾸지 않으며 "30일 보존 작업"에서 정리한다(미구현, 승인 근거 없음 · 보관 기간 표는 PR #475 Phase 3 보고 참고). 자동 정리를 아직 단정하지 않는다.
- 신청 ID 기준 발송 격리(R7 MAJOR-01, 코드 변경): 세대 번호 순서 비교를 없앴다. 발송 기록은 신청 ID의 해시를 키로 가지고, 선점은 "이 신청 ID의 기록이 없고 현재 신청이 같은 ID로 승인 상태"를 한 트랜잭션으로 확인한다. 옛 신청의 지연 작업은 기록을 만들거나 덮지 못하고 `stale_application`을 돌려준다.
- 세대 번호 카운터(R6 M01 정정): 이메일별 카운터 행이 없으며 삭제 뒤 카운터 행에서 나온 이메일 파생 값은 남지 않는다. 신청 레코드에는 세대 번호 필드를 더 이상 쓰지 않는다.
- 미확인 후속 정리(UNKNOWN, 별도 티켓으로 처리): (1) 고아 티켓 행의 신청 키(`applicationPk`) 정리 범위, (2) 발송 경로 밖의 지연 쓰기가 삭제 뒤 기록을 되살리는지. 발송 경로는 삭제 뒤 기록 재생성을 막는 시험이 있다(`beta-send-application-isolation.test.mjs` (d)). 다른 경로는 이 시험으로 입증하지 않았다.
- 공개 수락 경로의 트랜잭션 쓰기는 #85 정책(DenyTransactionalItemCalls)에서 거부된다. 위 "활성화 전제"를 본다.
- `W_MAX_SECONDS`(값 1200): 이 PR의 변경 파일에 없다(`server/oauth/consent-store.mjs`, 기준 브랜치 dev에서 온 값). 베타 경로는 이 값을 쓰지 않는다(`common.mjs`에 공유하지 않는다고 적혀 있다). 코드 주석은 1200을 W_max 임시값으로 표시한다. 계약 후보는 W_write 1200, W_max 1300, 마커 보존 하한 1380이다. 하한 = 80 + W_max이므로, W_max 1200이면 하한이 1280으로 1380보다 작다. 1300으로의 정합과 하한 확인은 OAuth 동의 PR에서 한다. 이 값은 DEV 검증 후보이며 확정된 운영 상한이 아니다.
- 예약 결과 불명(`reserve_unconfirmed`): 예약 응답을 확인하지 못하면 티켓을 돌려주지 않는다(`signup-gate.mjs` 정적 확인). 재조회 복구는 후속 과제다.

## 활성화 전 확인(이 문서 범위 밖)
- 삭제 요청이 가입 완료 신청의 Identity 계정을 지우지 않는다. 계정 정책은 기존 Identity 정책을 따른다.
- 초대 발송(메일)은 이 진입점에 없다. 발송 기능은 별도 연결 뒤에 쓴다.
- 운영 IAM 권한, Lambda 배포, DynamoDB TTL 활성화는 인프라 PR의 Owner Gate다.
- 만 14세 미만 확인 사실이 나중에 드러나면 기존 거절(reject)과 삭제 요청(delete-request) 경로로 처리한다. 별도 코드 경로는 없다.
