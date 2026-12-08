// 테스트 전용 느린 Worker (RPL-373). 판정 결과를 보내지 않고 시간 제한보다 오래 돈다.
// 메인 스레드가 시간 초과로 terminate 하면 끝난다. 정규식 속도와 무관하게 "느린 검사"를 만들려고 쓴다.
const until = Date.now() + 60000;
while (Date.now() < until) {
  // busy loop
}
