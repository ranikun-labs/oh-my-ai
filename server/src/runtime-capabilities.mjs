// 서버가 가진 실행 환경 능력 표 (계약 C-B1). 클라이언트 입력으로 받지 않는다.
// 아직 확정 출처가 없어 빈 표로 둔다. 빈 표면 check 판정은 전부 RUNTIME_UNSUPPORTED(fail-closed)가 된다.
// default 판정은 런타임 능력을 보지 않으므로 영향이 없다.
// 채울 때는 능력을 어디서 가져올지(코드 상수, 서명된 파일 등)를 먼저 정한 뒤 여기에 넣는다.
export const SERVER_RUNTIME_CAPABILITIES = Object.freeze({});
