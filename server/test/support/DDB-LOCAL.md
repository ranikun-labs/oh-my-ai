# DynamoDB Local 시험 (RPL-447 P4 증거 보강)

- 대상 시험: `server/test/oauth-ddb-local-atomicity.test.mjs`. 해제 마커 분기 h1–h3, 해제끼리 동시 실행, 해제와 재동의 동시 실행, 가짜 저장소와 실제 엔진 결과 비교.
- 실행: `OAUTH_DDB_LOCAL_SRC=<DynamoDBLocal.jar가 있는 폴더> node server/test/support/run-ddb-local.mjs`
  - 복사본을 작업 폴더(`OAUTH_DDB_LOCAL_WORKDIR`, 없으면 임시 폴더)에 두고, 자기 포트 하나만 띄워 끝나면 그 프로세스만 끝낸다.
  - 접속은 127.0.0.1만 쓴다. 자격은 가짜 값이다. AWS를 호출하지 않는다.
- 건너뜀: 설치 폴더·Java·포트가 없으면 이유를 출력하고 시험은 건너뜀으로 표시된다. 건너뛴 시험은 통과로 세지 않는다.
- 연결: 이 시험은 `npm test` 목록과 CI 워크플로에 연결하지 않았다. CI 연결은 후속 작업이다.

## 한계 (반드시 읽는다)
- DynamoDB Local은 AWS 분산 환경이 아니다. 단일 로컬 엔진의 조건부 쓰기 결과만 보여 준다. 실제 AWS의 복제·지연·재시도 동작을 증명하지 않는다.
- 이 시험이 통과해도 P4를 닫았다고 선언하지 않는다. P4 판정은 Owner가 한다(`harness-foundation-docs` platform-v2-auth-contract.md §10.2.a).
- 해제와 Grant 발급 트랜잭션 동시 실행은 아직 시험하지 않았다(NOT_RUN, 건너뜀으로 표시).
- 동시 실행 반복 횟수(해제끼리 20회, 재동의와 해제 20회)는 실행 한 번의 반복이다. 통계적 보증이 아니다.
