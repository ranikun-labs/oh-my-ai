// [폐기: DEC-168, 런타임 미사용] 아래 표식 규칙은 V0.1 A안(새 /authorize는 재로그인·명시 동의) 뒤 쓰지 않는다. 모듈과 시험은 이력 보존용으로만 남긴다. 삭제·재사용 금지.
// 로그인 1회용 세션 표식 (RPL-447, 독립 검수 MAJOR 보강). 공용 기기에서 직전 사용자 A의 AS 세션이 다음 사용자 C의 /authorize에
// 재사용돼 A 계정으로 code가 발급되는 계정 혼동을 막는다.
//
// 규칙: Identity 로그인 콜백(step2 성공 뒤)이 "이 브라우저(bindSecret)가 계정 X로 방금 로그인했다"는 표식을 쓴다.
//   다음 /authorize 한 번만 이 표식을 원자적으로 지우면서 세션 재사용을 허용한다(계약 L1322 (c)의 "새 /authorize 1회").
//   표식이 없거나 이미 소비됐거나 계정·클라이언트가 다르면 /authorize는 항상 Identity 로그인을 다시 거친다.
// 표식 키는 bindSecret의 해시다. 원문은 저장하지 않는다. 동시 요청 둘이 와도 조건부 삭제라 한 쪽만 성공한다.
import { isWellFormedBindCookie, storedBindSecretHash } from "./bind.mjs";

export const LOGIN_ONCE_PREFIX = "LoginOnce#";
export const LOGIN_ONCE_SECONDS = 300; // 표식 수명. 로그인 뒤 새 /authorize까지 허용하는 상한이다.
const TTL_SKEW_SECONDS = 60;

export function createLoginOnce({ client, commands, tableName, now = () => Math.floor(Date.now() / 1000), seconds = LOGIN_ONCE_SECONDS }) {
  if (!client || typeof client.send !== "function" || !commands) throw new Error("로그인 1회용 표식 저장소 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("로그인 1회용 표식 테이블 이름이 없다");
  const keyOf = (hash) => `${LOGIN_ONCE_PREFIX}${hash}`;
  return {
    /** 콜백(step2 성공 뒤)이 부른다. 같은 브라우저의 이전 표식은 덮어쓴다. */
    async arm({ bindSecretHash, accountId, clientId }) {
      if (typeof bindSecretHash !== "string" || !/^[0-9a-f]{64}$/.test(bindSecretHash)) throw new Error("bindSecretHash 형식이 아니다");
      if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || clientId === "") throw new Error("accountId·clientId가 없다");
      const at = now();
      await client.send(new commands.PutCommand({
        TableName: tableName,
        Item: { pk: keyOf(bindSecretHash), accountId, clientId, expiresAt: at + seconds, ttl: at + seconds + TTL_SKEW_SECONDS },
      }));
    },
    /**
     * /authorize가 부른다. 표식이 있고 계정·클라이언트가 같고 만료 전일 때만 지우고 true를 돌려준다(원자적, 한 번만).
     * 조건 실패는 false다. 그 밖의 저장소 오류는 던진다(호출자는 로그인 프롬프트로 본다, fail-closed).
     */
    async consume({ bindSecret, accountId, clientId }) {
      if (!isWellFormedBindCookie(bindSecret) || typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || clientId === "") return false;
      try {
        await client.send(new commands.DeleteCommand({
          TableName: tableName,
          Key: { pk: keyOf(storedBindSecretHash(bindSecret)) },
          ConditionExpression: "attribute_exists(#pk) AND #acc = :acc AND #cid = :cid AND #ex > :at",
          ExpressionAttributeNames: { "#pk": "pk", "#acc": "accountId", "#cid": "clientId", "#ex": "expiresAt" },
          ExpressionAttributeValues: { ":acc": accountId, ":cid": clientId, ":at": now() },
        }));
        return true;
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return false;
        throw err;
      }
    },
  };
}
