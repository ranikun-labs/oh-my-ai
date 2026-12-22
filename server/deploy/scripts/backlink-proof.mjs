// 연결 해제 활성화 전 백링크 점검 실행 명령 (RPL-447). 운영자가 로컬에서 직접 돌린다. DEV 테이블을 읽기만 한다.
// 판정은 server/oauth/backlink-proof.mjs의 createBacklinkProof가 한다. 이 파일은 입력 확인, 읽기 전용 제한, 출력만 맡는다.
//
// 사용 (저장소 루트, 먼저 server/에서 npm ci):
//   AWS_REGION=<리전> OAUTH_TOKEN_TABLE=<dev-...> OAUTH_CONSENT_TABLE=<dev-...> node server/deploy/scripts/backlink-proof.mjs [--run]
//   --run이 없으면 계획만 출력한다(네트워크 없음).
// 종료 코드: 0 PASS / 1 FAIL / 2 UNKNOWN(확인 불가, 0건 포함) / 3 실행 안 함(계획만, 입력 오류, 의존성 없음).
//
// - PASS는 기능을 켜지 않는다. 활성화는 Owner 승인이다.
// - 출력은 판정·개수·시각·소스 SHA와 고정 사유, 오류 이름뿐이다. 테이블 이름·식별자·해시·오류 메시지는 내지 않는다.
// - 이 파일은 Lambda 패키지에 들어가지 않는다(두 배포 스크립트의 PACKAGE_PATHS 밖).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXIT = Object.freeze({ PASS: 0, FAIL: 1, UNKNOWN: 2, NOT_RUN: 3 });
const REQUIRED_ENV = Object.freeze(["AWS_REGION", "OAUTH_TOKEN_TABLE", "OAUTH_CONSENT_TABLE"]);
const DEV_TABLE = /^dev-[A-Za-z0-9_.-]{1,200}$/; // DEV 이름만 받는다. ARN도 여기서 거부된다.
const NOTICE = "PASS여도 기능은 켜지지 않는다. 활성화는 Owner 승인이다.";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const safeErrorName = (err) => (typeof err?.name === "string" && /^[A-Za-z]{1,64}$/.test(err.name) ? err.name : "UnknownError");

// 서버 모듈은 의존성(npm ci)이 필요하다. 정적 import로 두면 의존성이 없을 때 Node가 종료 코드 1(FAIL과 같음)로 끝나므로 main 안에서 읽는다.
async function loadModules() {
  const { createBacklinkProof, readGrant } = await import("../../oauth/backlink-proof.mjs");
  const { grantIdsOf } = await import("../../oauth/consent-store.mjs");
  return { createBacklinkProof, readGrant, grantIdsOf };
}

/**
 * 읽기 전용 클라이언트. 허용한 두 테이블의 Scan·Get만 보내고 나머지는 보내기 전에 거부한다.
 * 점검 함수는 해석할 수 없는 응답을 누락이나 빈 페이지로 센다. 여기서 따로 세어, 명령이 "확인 불가"로 구분하게 한다.
 */
export function createReadOnlyClient({ client, commands, grantTable, consentTable, readGrant, grantIdsOf }) {
  const seen = { unreadable: 0, errorName: null };
  return {
    seen,
    async send(cmd) {
      const scan = cmd instanceof commands.ScanCommand && cmd.input?.TableName === grantTable;
      const pk = cmd.input?.Key?.pk;
      const isHistory = typeof pk === "string" && pk.startsWith("GrantHistory#");
      // 토큰 테이블의 Get은 발급 이력만 허용한다(RPL-619). 토큰·Grant 항목을 하나씩 읽지 않는다.
      const get = cmd instanceof commands.GetCommand && (isHistory ? cmd.input.TableName === grantTable : cmd.input?.TableName === consentTable);
      try {
        if (!scan && !get) throw Object.assign(new Error("읽기 전용 명령이 아니다"), { name: "ReadOnlyViolation" });
        const out = await client.send(cmd);
        if (scan) {
          if (!Array.isArray(out?.Items)) seen.unreadable += 1;
          else seen.unreadable += out.Items.filter((item) => readGrant(item) === null).length;
          if (out?.LastEvaluatedKey !== undefined && !isObject(out.LastEvaluatedKey)) seen.unreadable += 1;
        } else if (!isObject(out)) {
          seen.unreadable += 1;
        } else if (out.Item !== undefined) {
          // 기록이나 grantIds가 아예 없으면 미연결이다(점검 함수가 누락으로 센다). 있는데 읽을 수 없으면 확인 불가다.
          if (!isObject(out.Item) || (out.Item.grantIds !== undefined && grantIdsOf(out.Item) === null)) seen.unreadable += 1;
        }
        return out;
      } catch (err) {
        seen.errorName = safeErrorName(err);
        throw err;
      }
    },
  };
}

/** 점검 결과를 명령 판정으로 옮긴다. PASS 조건은 점검 함수의 PASS보다 좁다(넓히지 않는다). */
function judge(result, seen) {
  if (result.reason !== undefined || seen.errorName !== null) return { verdict: "UNKNOWN", reason: "read_failed" };
  if (seen.unreadable > 0) return { verdict: "UNKNOWN", reason: "unreadable_shape" };
  if (result.verdict !== "PASS") return { verdict: "FAIL", reason: "backlink_missing" };
  if (result.scanned === 0) return { verdict: "UNKNOWN", reason: "no_grants" };
  return { verdict: "PASS" };
}

// 운영 SDK 조립(maxAttempts 1)을 그대로 쓰고, 읽기 명령 두 개만 넘긴다.
async function defaultLoadReadSdk() {
  const { defaultLoadSdk } = await import("../../oauth/runtime-verifier.mjs");
  const { client, commands } = await defaultLoadSdk();
  const { ScanCommand } = await import("@aws-sdk/lib-dynamodb");
  return { client, commands: { GetCommand: commands.GetCommand, ScanCommand } };
}

// 기록에 남길 소스 SHA. server/에 커밋되지 않은 변경이 있으면 SHA가 실행 코드를 가리키지 않으므로 null이다.
function defaultSourceSha() {
  const cwd = fileURLToPath(new URL("../../../", import.meta.url));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return git("status", "--porcelain", "--untracked-files=all", "--", "server") === "" ? git("rev-parse", "HEAD") : null;
  } catch {
    return null;
  }
}

/** @returns {Promise<number>} 종료 코드 */
export async function main(argv, env, { loadSdk = defaultLoadReadSdk, sourceSha = defaultSourceSha, now = () => new Date(), print = (line) => console.log(line) } = {}) {
  const emit = (body) => print(JSON.stringify({ check: "backlink-proof", ...body, notice: NOTICE }, null, 2));
  const notRun = (reason, extra = {}) => {
    emit({ verdict: "NOT_RUN", reason, ...extra });
    return EXIT.NOT_RUN;
  };
  const run = argv.length === 1 && argv[0] === "--run";
  if (argv.length > 0 && !run) return notRun("unknown_argument"); // 받은 값은 출력하지 않는다
  const missing = REQUIRED_ENV.filter((name) => typeof env[name] !== "string" || env[name].trim() === "");
  if (missing.length > 0) return notRun("env_missing", { env: missing });
  const invalid = ["OAUTH_TOKEN_TABLE", "OAUTH_CONSENT_TABLE"].filter((name) => !DEV_TABLE.test(env[name]));
  if (invalid.length > 0) return notRun("not_dev_table_name", { env: invalid });
  if (!run) {
    return notRun("plan_only", { plan: ["OAUTH_TOKEN_TABLE: Scan(ConsistentRead), GetItem(ConsistentRead, 발급 이력만)", "OAUTH_CONSENT_TABLE: GetItem(ConsistentRead)"], next: "실제로 읽으려면 --run" });
  }
  const loadFailed = (err) => notRun("dependency_load_failed", { errorName: safeErrorName(err) });
  let modules;
  try {
    modules = await loadModules();
  } catch (err) {
    return loadFailed(err);
  }
  const sha = sourceSha();
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return notRun("source_sha_unavailable_or_dirty");
  let sdk;
  try {
    sdk = await loadSdk();
  } catch (err) {
    return loadFailed(err); // 아직 아무것도 읽지 않았다
  }

  const startedAt = now().toISOString();
  const finish = (verdict, body) => {
    emit({ verdict, ...body, startedAt, finishedAt: now().toISOString(), sourceSha: sha });
    return EXIT[verdict];
  };
  try {
    const { client, commands } = sdk;
    const { createBacklinkProof, readGrant, grantIdsOf } = modules;
    const tables = { grantTable: env.OAUTH_TOKEN_TABLE, consentTable: env.OAUTH_CONSENT_TABLE };
    const readOnly = createReadOnlyClient({ client, commands, ...tables, readGrant, grantIdsOf });
    const result = await createBacklinkProof({ client: readOnly, commands, ...tables })();
    const { verdict, reason } = judge(result, readOnly.seen);
    return finish(verdict, {
      ...(reason ? { reason } : {}),
      ...(readOnly.seen.errorName ? { errorName: readOnly.seen.errorName } : {}),
      scanned: result.scanned,
      missingCount: result.missingCount,
      unreadableCount: readOnly.seen.unreadable,
    });
  } catch (err) {
    return finish("UNKNOWN", { reason: "run_failed", errorName: safeErrorName(err) });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
