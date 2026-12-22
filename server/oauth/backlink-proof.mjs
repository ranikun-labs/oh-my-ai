// 백링크 증명 (RPL-448 연결 해제, P3). 읽기 전용이다. 쓰기 명령을 보내지 않는다.
//
// 배경: 연결 해제의 Family 폐기는 "이 계정·클라이언트의 grant를 빠짐없이 나열했다"는 증명이 있어야 completed가 된다.
// 결정(2026-12, Owner 위임 판단): 백링크 방식(c)을 쓴다. OAuth는 아직 어떤 환경에도 배포되지 않았으므로,
// 백링크 코드가 첫 배포에 포함되면 "백링크 도입 전 발급"은 구조적으로 0건이다. 새 인덱스·데이터 이주는 없다.
//
// 열거기(createBacklinkEnumerator): 동의 기록의 grantIds를 ConsistentRead로 읽고, 각 Grant 항목을 ConsistentRead로 확인한다.
//   - grant 시각은 Grant 항목의 consentedAt이다. 발급이 백링크 원자 조건에서 읽은 "근거 동의 시각"이다. 발급 시각(issuedAt)과 같다고 가정하지 않는다.
//     계약 (h): 폐기 범위는 consentedAt <= :d다. 해제 뒤 재동의로 생긴 grant(consentedAt > :d)는 보존된다.
//   - Grant 항목이 없으면 부재 후보다(absent). TTL 경과나 기록된 만료 시각만으로는 완료가 아니다. 부재는 ConsistentRead 재확인과 봉인 확인을 함께 통과해야 한다.
//   - 이 열거가 "빠짐없이"인 근거는 백링크 불변식(발급 전에 grantIds에 기록된다)이다. 불변식이 깨졌는지는 아래 증명 도구로 확인한다.
//
// 증명 도구(createBacklinkProof): 활성화 전 점검이다. 토큰 테이블의 Grant 항목을 ConsistentRead Scan으로 끝까지 읽고,
//   각 grantId가 자기 (accountId, clientId) 동의 기록의 grantIds에 있는지 ConsistentRead로 확인한다.
//   그 (accountId, clientId)의 발급 이력이 있고 ttl이 Grant ttl보다 이르지 않은지도 본다(RPL-619). 어긋나면 누락이다.
//   결과는 PASS(누락 0건)·FAIL(누락 1건 이상 또는 읽기 실패)이다. 누락 grantId는 해시로만 출력한다(원문 ID 미출력).
//
// [활성화 게이트] 이 점검 결과가 PASS로 기록돼 있어야만 OAUTH_DISCONNECT_ENABLED=true로 켠다.
//   코드는 기록 여부를 읽지 않는다. 기록 확인은 Owner 활성화 게이트의 절차다(P1–P4와 함께 차단 조건).
//   기본값은 꺼짐이다.
import { CONSENT_ABSENT_FIELD, consentKey, grantIdsOf } from "./consent-store.mjs";
import { grantHistoryKey, pkFor, sha256Hex } from "./dynamo-adapter.mjs";

/**
 * 연결 해제용 열거기. createFamilyRevoke의 enumerate 자리에 넣는다.
 * @returns {(args: {accountId: string, clientId: string}) => Promise<{complete: boolean, grants?: Array<{grantId: string, consentedAt: number}>, reason?: string}>}
 */
export function createBacklinkEnumerator({ client, commands, grantTable, consentTable }) {
  if (!client || typeof client.send !== "function") throw new Error("열거기 클라이언트 주입이 없다");
  return async function enumerate({ accountId, clientId }) {
    let consent;
    try {
      consent = (await client.send(new commands.GetCommand({ TableName: consentTable, Key: { pk: consentKey(accountId, clientId) }, ConsistentRead: true })))?.Item;
    } catch {
      return { complete: false, reason: "read_failed" };
    }
    // 기록 부재·grantIds 형식 오류는 "빈 목록"이 아니라 확정 불가다(fail-closed). 증명된 빈 목록(기록 있음, grantIds 유효)만 complete다.
    if (!consent) return { complete: false, reason: "consent_record_absent" };
    // 증명된 빈 목록은 두 가지뿐이다. 둘 다 grantIds가 아예 없어야 한다.
    //   (1) 살아 있는 동의 기록(consentedAt 있음)이 백링크 추적 표식(true)을 단 경우(O472-M02).
    //   (2) 해제가 쓰는 순간 동의 기록과 발급 이력이 모두 없음을 확인해 남긴 묘비(RPL-619). 발급 이력은 Grant와 한 트랜잭션으로 쓰이고
    //       Grant보다 먼저 만료되지 않으므로, 이력이 없었다면 유효한 Grant도 없다. 이력이 빠진 Grant가 없음은 활성화 전 점검이 확인한다.
    // 확인 기록이 없는 묘비(이 규칙 전의 묘비 포함)와 형식이 어긋난 묘비는 계속 확정 불가다.
    const trackedConsent = consent.backlinkTracked === true && typeof consent.consentedAt === "number";
    const absenceConfirmed = consent[CONSENT_ABSENT_FIELD] === true && consent.consentedAt === undefined
      && consent.backlinkTracked === false && Number.isFinite(consent.disconnectedAt);
    const provenEmpty = consent.grantIds === undefined && (trackedConsent || absenceConfirmed);
    const ids = provenEmpty ? [] : grantIdsOf(consent);
    if (ids === null) return { complete: false, reason: "grant_ids_malformed" };
    const grants = [];
    for (const grantId of ids) {
      let item;
      try {
        item = (await client.send(new commands.GetCommand({ TableName: grantTable, Key: { pk: pkFor("Grant", grantId) }, ConsistentRead: true })))?.Item;
      } catch {
        return { complete: false, reason: "read_failed" };
      }
      // 항목이 없으면 "부재" 후보로 넘긴다. 부재는 폐기 완료로 인정하지 않는다. 호출자(createFamilyRevoke)가
      // ConsistentRead로 부재를 다시 확인하고, 조회 실패는 incomplete로 남긴다. 발급 쓰기와의 경쟁은 쓰기 뒤 봉인 확인(grantSeal)이 막는다.
      if (!item) {
        grants.push({ grantId, absent: true });
        continue;
      }
      if (item.accountId !== accountId || item.clientId !== clientId) return { complete: false, reason: "grant_mismatch" };
      if (typeof item.consentedAt !== "number" || !Number.isFinite(item.consentedAt)) return { complete: false, reason: "grant_time_unknown" };
      grants.push({ grantId, consentedAt: item.consentedAt });
    }
    return { complete: true, grants };
  };
}

const GRANT_PREFIX = pkFor("Grant", "");

/** 발급 이력이 이 Grant보다 먼저 사라지지 않는가. 어느 한쪽이라도 ttl을 읽을 수 없으면 아니다. */
const historyCovers = (history, grant) => history !== null
  && Number.isFinite(history.ttl) && Number.isFinite(grant.ttl) && history.ttl >= grant.ttl;

/**
 * 저장된 Grant 항목에서 식별자와 동의 키를 읽는다. 읽을 수 없으면 null이다.
 * 발급 코드(dynamo-adapter.mjs buildItem)는 Grant에 최상위 grantId를 두지 않는다. 식별자는 pk의 "Grant#" 뒤 값이다.
 * 최상위 grantId가 있으면 pk와 같아야 한다. consentedAt이 유한한 숫자가 아니면 열거기가 grant_time_unknown으로 멈추므로 여기서도 읽을 수 없는 것으로 본다.
 * @returns {{grantId: string, consentPk: string} | null}
 */
export function readGrant(item) {
  if (typeof item?.pk !== "string" || !item.pk.startsWith(GRANT_PREFIX)) return null;
  const grantId = item.pk.slice(GRANT_PREFIX.length);
  if (grantId === "" || (item.grantId !== undefined && item.grantId !== grantId)) return null;
  if (!Number.isFinite(item.consentedAt)) return null;
  try {
    return { grantId, consentPk: consentKey(item.accountId, item.clientId) };
  } catch {
    return null;
  }
}

/**
 * 활성화 전 증명 점검(읽기 전용).
 * @returns {() => Promise<{verdict: "PASS"|"FAIL", scanned: number, missingCount: number, missingHashes: string[], reason?: string}>}
 */
export function createBacklinkProof({ client, commands, grantTable, consentTable }) {
  if (!client || typeof client.send !== "function") throw new Error("증명 점검 클라이언트 주입이 없다");
  return async function runBacklinkProof() {
    const missing = [];
    const consentCache = new Map();
    const historyCache = new Map();
    let scanned = 0;
    let startKey;
    const finish = (extra = {}) => ({
      verdict: missing.length === 0 && extra.reason === undefined ? "PASS" : "FAIL",
      scanned,
      missingCount: missing.length,
      missingHashes: missing,
      ...extra,
    });
    do {
      let out;
      try {
        out = await client.send(new commands.ScanCommand({
          TableName: grantTable,
          ConsistentRead: true,
          FilterExpression: "#m = :g",
          ExpressionAttributeNames: { "#m": "model" },
          ExpressionAttributeValues: { ":g": "Grant" },
          ExclusiveStartKey: startKey,
        }));
      } catch {
        return finish({ reason: "read_failed" }); // fail-closed: 끝까지 못 읽으면 PASS가 아니다
      }
      for (const item of out?.Items ?? []) {
        scanned += 1;
        const read = readGrant(item);
        if (read === null) {
          missing.push(sha256Hex(String(item?.pk ?? "")));
          continue;
        }
        const { grantId, consentPk: key } = read;
        const historyPk = grantHistoryKey(item.accountId, item.clientId);
        if (!consentCache.has(key)) {
          try {
            const rec = (await client.send(new commands.GetCommand({ TableName: consentTable, Key: { pk: key }, ConsistentRead: true })))?.Item;
            consentCache.set(key, rec ?? null);
            const history = (await client.send(new commands.GetCommand({ TableName: grantTable, Key: { pk: historyPk }, ConsistentRead: true })))?.Item;
            historyCache.set(key, history ?? null);
          } catch {
            return finish({ reason: "read_failed" });
          }
        }
        const rec = consentCache.get(key);
        // 기록 부재·형식 오류(null)는 누락으로 센다. 증명은 확정된 목록에서만 통과한다.
        const ids = rec ? grantIdsOf(rec) : null;
        if (ids === null || !ids.includes(grantId) || !historyCovers(historyCache.get(key), item)) missing.push(sha256Hex(grantId));
      }
      startKey = out?.LastEvaluatedKey;
    } while (startKey);
    return finish();
  };
}
