// 진단용: 해제 직전 DynamoDB Local 상태를 읽기 전용으로 덤프한다(RPL-547). 쓰기 없음. 비밀값(토큰, 쿠키, 코드)은 읽지도 출력하지도 않고,
// 식별자는 앞 6자만 보인다. 사용: await dumpState(label, accessJwt)  (OMA_SERVER_DIR 필요)
import { createRequire } from "node:module";
const SERVER_DIR = process.env.OMA_SERVER_DIR;
const serverRequire = createRequire(`${SERVER_DIR}/package.json`);
const { DynamoDBClient, ScanCommand } = serverRequire("@aws-sdk/client-dynamodb");
const ddb = new DynamoDBClient({ endpoint: "http://127.0.0.1:18000", region: "us-east-1", credentials: { accessKeyId: "x", secretAccessKey: "x" } });
const v = (a) => (a === undefined ? undefined : a.S ?? a.N ?? a.BOOL ?? (a.SS ? `SS(${a.SS.length})` : Object.keys(a)[0]));
const short = (s) => (typeof s === "string" ? s.slice(0, 6) : s);

export async function dumpState(label, accessJwt) {
  const sub = JSON.parse(Buffer.from(accessJwt.split(".")[1], "base64url").toString()).sub;
  const scan = async (table) => { const out = []; let k; do { const r = await ddb.send(new ScanCommand({ TableName: table, ExclusiveStartKey: k })); out.push(...r.Items); k = r.LastEvaluatedKey; } while (k); return out; };
  const items = await scan("local-platform-oauth-state");
  const status = (await scan("local-platform-account-status")).find((i) => v(i.accountId) === sub);
  const mine = items.filter((i) => v(i.accountId) === sub);
  const byModel = {};
  for (const i of mine) { const m = v(i.model) ?? v(i.pk).split(/[#:]/)[0]; byModel[m] = (byModel[m] ?? 0) + 1; }
  const consent = mine.filter((i) => v(i.pk).startsWith("Consent#"));
  const grantIds = new Set(consent.flatMap((c) => c.grantIds?.SS ?? []));
  const grants = items.filter((i) => (v(i.model) === "Grant" || /^Grant[#:]/.test(v(i.pk))));
  const mineGrants = grants.filter((g) => v(g.accountId) === sub);
  const f = (i, keys) => Object.fromEntries(keys.map((k) => [k, ["pk", "grantId", "disconnectId", "family", "clientId"].includes(k) ? short(v(i[k])) : v(i[k])]).filter(([, x]) => x !== undefined));
  console.log(`DUMP[${label}] sub=${short(sub)} 항목수(accountId 일치)=${JSON.stringify(byModel)} 계정상태=${status ? JSON.stringify(f(status, ["accountStatus", "devAiAccess", "version", "mcpRevokedAfter", "updatedAt"])) : "없음"}`);
  for (const c of consent) console.log(`DUMP[${label}] Consent ${JSON.stringify(f(c, ["consentedAt", "disconnectedAt", "disconnectId", "backlinkTracked", "scope", "ttl"]))} grantIds=${c.grantIds?.SS?.length ?? 0}`);
  const listed = [...grantIds].map((id) => grants.find((g) => v(g.grantId) === id || v(g.pk).endsWith(id)));
  console.log(`DUMP[${label}] grantIds 중 Grant 항목이 있는 수=${listed.filter(Boolean).length}/${grantIds.size}, 계정 일치 Grant 수=${mineGrants.length}`);
  for (const g of mineGrants) console.log(`DUMP[${label}] Grant ${JSON.stringify(f(g, ["revoked", "consentedAt", "iat", "exp", "expiresAt", "clientId", "family", "ttl"]))} keys=${Object.keys(g).filter((k) => !["pk"].includes(k)).join(",")}`);
}
