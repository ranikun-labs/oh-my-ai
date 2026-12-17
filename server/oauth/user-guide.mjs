// 사용자에게 보이는 OAuth 호스트 오류 응답에 붙이는 재연결 안내 (RPL-447, Owner 결정).
// FE 동의 화면의 RECONNECT_GUIDE와 같은 의미다. 응답 상태 코드·보안 판정·redirect는 바꾸지 않고 본문에 안내 필드만 더한다.
export const RECONNECT_GUIDE = "연결이 완료되지 않았어요. Claude로 돌아가 다시 연결해 주세요.";
