// 함수가 처음 뜰 때(Lambda INIT 단계) 무거운 준비를 미리 끝낸다 (RPL-547). 의존성이 없다.
//
// 메모리 256MB 함수는 요청을 처리하는 동안 CPU를 약 0.15개만 받지만, INIT 단계에서는 더 받는다.
// 같은 준비를 첫 요청으로 미루면 몇 배 오래 걸리고, 그 기다림이 인증 탐색의 다음 요청으로 옮겨갈 뿐이다.
//
// 준비 실패는 여기서 삼킨다. 판정은 요청 경로가 그대로 한다(요청이 다시 준비하고, 실패하면 500·503으로 닫는다).
// 시간 한도를 두는 이유: INIT이 10초를 넘으면 Lambda가 처음부터 다시 시작한다. 외부 저장소가 느려도 요청을 받기 시작한다.
export const INIT_WARMUP_LIMIT_MS = 5000;

/** Lambda 안에서만 prepare를 기다린다. 던지지 않는다. */
export async function warmUpInInit(env, prepare, { limitMs = INIT_WARMUP_LIMIT_MS } = {}) {
  if (!env?.AWS_LAMBDA_FUNCTION_NAME) return;
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs); });
  try {
    await Promise.race([prepare(), limit]);
  } catch {
    // 오류 내용은 남기지 않는다(설정 값이 섞일 수 있다).
  } finally {
    clearTimeout(timer);
  }
}
