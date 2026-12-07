// Worker 안에서 판정을 돌린다 (RPL-292). 판정 라이브러리 정규식이 병적 입력에서 O(n²)로 돌아
// 메인 스레드를 막을 수 있어서, 시간 제한은 메인 스레드가 Worker를 끊는 방식으로 건다.
// 본문은 workerData로 받고, 어디에도 기록하지 않는다(로그·파일·postMessage 본문 없음). 결과 객체만 돌려준다.
// 오류가 나도 메시지 본문을 넘기지 않고 고정 코드만 보낸다.
import { parentPort, workerData } from "node:worker_threads";
import { checkPublishDraft } from "../../../scripts/lib/tech-hive-publish-check.mjs";

try {
  const { draft, original } = workerData;
  parentPort.postMessage({ ok: true, report: checkPublishDraft(draft, { original }) });
} catch {
  parentPort.postMessage({ ok: false });
}
