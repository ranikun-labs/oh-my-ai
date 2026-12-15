// harness_check 판정 Worker. 입력은 workerData로만 받고, 결과는 message로만 보낸다. 로그를 남기지 않는다.
import { parentPort, workerData } from "node:worker_threads";
import { evaluateCheck } from "./harness-check.mjs";

try {
  parentPort.postMessage({ ok: true, report: evaluateCheck(workerData.args) });
} catch {
  parentPort.postMessage({ ok: false });
}
