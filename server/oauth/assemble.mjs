// OAuth 서비스 조립 (RPL-448 2단계). 설정은 env로만 받고, 코드에는 기본값이 없다.
// 설정이 불완전하거나 조립에 실패하면 모든 요청에 고정 503을 돌려준다(fail-closed, 예외를 던져 Lambda를 죽이지 않는다).
// 실제 AWS SDK 객체(DynamoDB 클라이언트·명령), Parameter 읽기 함수, 시계, 시계 동기화 상태는 호출자가 주입한다.
// 로그인·동의 화면(Identity Bridge)은 주입점(interactionHandler)까지만 만든다. 실제 연결은 NOT_RUN이다.
//
// 필요한 환경변수(값은 배포 설정에서 받는다. 이 파일에는 값이 없다):
//   OAUTH_ISSUER               발급자 URL (https, 자격 증명 없음)
//   OAUTH_RESOURCE_ID          MCP 리소스 식별자 (https, MCP URL과 같다)
//   OAUTH_CLIENT_ID            등록할 공개 클라이언트 식별자 (인증 방식 none)
//   OAUTH_TOKEN_TABLE          토큰·grant 테이블 이름
//   OAUTH_ACCOUNT_STATUS_TABLE 계정 상태 테이블 이름
//   OAUTH_CONSENT_TABLE        동의 기록 테이블 이름
//   OAUTH_PROVIDER_JWK_PARAM   Provider 개인키 Parameter 이름
//   OAUTH_COOKIE_KEYS_PARAM    쿠키 Keygrip 키 Parameter 이름
import { createOAuthService } from "./handler.mjs";
import { createOAuthLambdaHandler } from "./lambda-entry.mjs";
import { CONSENT_REUSE_WINDOW_SECONDS, clientEpochKey, consentKey, createConsentStore, createFamilyCompletion, createGrantBacklink, createGrantSeal, grantIdsOf, isValidConsent } from "./consent-store.mjs";
import { createDynamoAdapterFactory, createDynamoReadStore, issuanceKey, issuanceSnapshotScope, pkFor, StorageUnavailableError } from "./dynamo-adapter.mjs";
import { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI, MCP_SCOPE } from "./provider-config.mjs";
import { judgeAccount } from "./account-policy.mjs";
import { createDisconnectService, createFamilyRevoke } from "./disconnect.mjs";
import { createDisconnectConsume, createDisconnectStart } from "./disconnect-flow.mjs";
import { parseDisconnectAllowlist } from "./disconnect-allowlist.mjs";
import { createBacklinkEnumerator, createLostConsentGrantLister } from "./backlink-proof.mjs";
import { createDisconnectHandoffConsumer, createLoginBridgeConsumer, createLoginInteractionHandler, LOGIN_CALLBACK_PATH, LOGIN_NONCE_PARAM } from "./identity-bridge.mjs";
import { createConsentHandler } from "./consent-flow.mjs";
import { createHandoffStep2 } from "./handoff-step2.mjs";
import { createLoginStart, identityLoginTarget, LOGIN_INTERACTION_PREFIX } from "./login-start.mjs";

// 선택 설정(없어도 조립은 된다). 없으면 동의 경로가 꺼져 승인을 받을 수 없다(fail-closed).
// 연결 해제 기능 스위치. "true"일 때만 /disconnect/start·/disconnect/consume을 연다. 기본은 꺼짐(P1–P4 활성화 차단).
export const OAUTH_DISCONNECT_ENV_NAME = "OAUTH_DISCONNECT_ENABLED";
// 해제를 처리할 계정(해시 목록 또는 단독 all, disconnect-allowlist.mjs). 스위치가 켜져도 이 값이 없거나 틀리면 해제 세 경로만 503이다.
// 로그인·토큰 경로는 이 값의 영향을 받지 않는다.
export const OAUTH_DISCONNECT_ALLOW_ENV_NAME = "OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES";

// 해제 전용 선택 설정. 연결 해제 시작은 이 값이 없으면 503이다(fail-closed).
//   OAUTH_DISCONNECT_RETURN_URL: FE 복귀 주소(https, query·fragment 없음). 303 Location의 기반이다. 요청값은 쓰지 않는다.
//   OAUTH_ORIGIN: OAuth 호스트 origin(https://host, 경로 없음). POST /disconnect/consume은 Origin이 이 값과 같을 때만 허용한다.
// 로그인 설정(RPL-447 G3). 셋 다 있어야 로그인 시작·콜백이 열린다. 하나라도 없으면 해당 단계는 503이다(fail-closed).
//   OAUTH_CONSENT_PATH: 상호작용 주소 기준(배포 필수). OAUTH_IDENTITY_LOGIN_URL: Identity 로그인 주소(https, query 없음).
//   OAUTH_HANDOFF_TABLE: Identity 핸드오프 테이블 이름(Core가 쓰고 OAuth가 1회 소비한다).
// 클라이언트 식별자 형식(G3 로그인 쿼리 형식과 같다, login-start.mjs CLIENT_ID_RE와 동일).
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const OAUTH_OPTIONAL_ENV_NAMES = Object.freeze({
  consentPath: "OAUTH_CONSENT_PATH",
  reconsentUrl: "OAUTH_RECONSENT_URL",
  disconnectReturnUrl: "OAUTH_DISCONNECT_RETURN_URL",
  origin: "OAUTH_ORIGIN",
  identityLoginUrl: "OAUTH_IDENTITY_LOGIN_URL",
  handoffTable: "OAUTH_HANDOFF_TABLE",
  // RPL-605: ChatGPT 전용 정적 공개 클라이언트 식별자. 없으면 ChatGPT 클라이언트를 등록하지 않는다(fail-closed).
  chatgptClientId: "OAUTH_CHATGPT_CLIENT_ID",
});

const plainHttpsUrl = (raw) => {
  const u = httpsUrl(raw);
  if (u === null) return null;
  const parsed = new URL(u);
  return parsed.search === "" && parsed.hash === "" && !u.includes("#") ? u : null;
};
// OAUTH_ORIGIN은 정확한 https origin 문자열만 받는다(https://host[:port], 경로·후행 슬래시·대문자 호스트 없음).
// Host·X-Forwarded-Host 헤더에서 만들지 않는다. 형식이 틀리면 null이다.
const httpsOrigin = (raw) => {
  const u = httpsUrl(raw);
  if (u === null) return null;
  return new URL(u).origin === u ? u : null;
};

const pathOrNull = (raw) => (typeof raw === "string" && raw.startsWith("/") && raw.length > 1 && !raw.endsWith("/") && !/[?#]|\.\./.test(raw) ? raw : null);

export const OAUTH_ENV_NAMES = Object.freeze({
  issuer: "OAUTH_ISSUER",
  resourceId: "OAUTH_RESOURCE_ID",
  clientId: "OAUTH_CLIENT_ID",
  tokenTable: "OAUTH_TOKEN_TABLE",
  accountStatusTable: "OAUTH_ACCOUNT_STATUS_TABLE",
  consentTable: "OAUTH_CONSENT_TABLE",
  providerJwkParam: "OAUTH_PROVIDER_JWK_PARAM",
  cookieKeysParam: "OAUTH_COOKIE_KEYS_PARAM",
});

const UNAVAILABLE_BODY = { error: "ServiceUnavailable", error_description: "서비스 설정이 준비되지 않았다." };

function nonEmpty(env, key) {
  const v = env[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function httpsUrl(raw) {
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? raw : null;
  } catch {
    return null;
  }
}

/**
 * env를 검사해 설정을 돌려준다. 하나라도 없거나 잘못되면 null이다. 오류 내용과 값은 밖으로 내보내지 않는다.
 * @returns {object|null}
 */
export function readOAuthEnv(env) {
  const issuer = httpsUrl(nonEmpty(env, OAUTH_ENV_NAMES.issuer));
  const resourceId = httpsUrl(nonEmpty(env, OAUTH_ENV_NAMES.resourceId));
  const clientId = nonEmpty(env, OAUTH_ENV_NAMES.clientId);
  const tokenTable = nonEmpty(env, OAUTH_ENV_NAMES.tokenTable);
  const accountStatusTable = nonEmpty(env, OAUTH_ENV_NAMES.accountStatusTable);
  const consentTable = nonEmpty(env, OAUTH_ENV_NAMES.consentTable);
  const providerJwk = nonEmpty(env, OAUTH_ENV_NAMES.providerJwkParam);
  const cookieKeys = nonEmpty(env, OAUTH_ENV_NAMES.cookieKeysParam);
  if ([issuer, resourceId, clientId, tokenTable, accountStatusTable, consentTable, providerJwk, cookieKeys].some((v) => v === null)) {
    return null;
  }
  const consentPath = pathOrNull(nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.consentPath));
  const reconsentRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl);
  const reconsentUrl = httpsUrl(reconsentRaw);
  // D2: 재동의 URL이 주어졌는데 형식이 틀리면 설정 오류다. 조용히 빼지 않고 조립 자체를 실패시킨다(503으로 닫힘).
  if (reconsentRaw !== null && reconsentUrl === null) return null;
  const disconnectReturnUrl = plainHttpsUrl(nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.disconnectReturnUrl));
  const originRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.origin);
  const origin = originRaw === null ? null : httpsOrigin(originRaw);
  // OAUTH_ORIGIN이 주어졌는데 형식이 틀리면 설정 오류다. 호출자는 모든 요청을 403으로 닫는다.
  const originInvalid = originRaw !== null && origin === null;
  // 로그인 주소가 형식이 틀리면 로그인 시작을 열지 않는다(null → 로그인 단계 503).
  const identityLoginRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.identityLoginUrl);
  let identityLoginUrl = null;
  if (identityLoginRaw !== null) {
    try { identityLoginUrl = identityLoginTarget(identityLoginRaw); } catch { identityLoginUrl = null; }
  }
  const handoffTable = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.handoffTable);
  // RPL-605: ChatGPT 클라이언트 식별자. 형식이 틀리거나 claude.ai 클라이언트와 같으면 설정 오류다(조립 실패 → 503으로 닫힘).
  const chatgptClientIdRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.chatgptClientId);
  if (chatgptClientIdRaw !== null && (!CLIENT_ID_RE.test(chatgptClientIdRaw) || chatgptClientIdRaw === clientId)) return null;
  const chatgptClientId = chatgptClientIdRaw;
  const disconnectAccountAllowed = parseDisconnectAllowlist(env[OAUTH_DISCONNECT_ALLOW_ENV_NAME]); // 무효면 null(조립은 계속한다)
  return { issuer, resourceId, clientId, tokenTable, accountStatusTable, consentTable, providerJwk, cookieKeys, consentPath, reconsentUrl, disconnectReturnUrl, disconnectAccountAllowed, origin, originInvalid, identityLoginUrl, handoffTable, chatgptClientId };
}

/**
 * 로그인 의존성(핸드오프 소비·interaction 읽기·2단계)을 env로 만든다(RPL-447 G1). 필수 설정이 없으면 빈 객체다(콜백은 503).
 * defaultLoadDeps(lambda-handler.mjs)가 운영 클라이언트로 부르고, 시험도 같은 함수로 조립한다.
 * @returns {object} loginBridge·loginCallbackPath·loginNonceParam·loginLoadInteraction·loginStep2 (없으면 {})
 */
export function loginDepsFromEnv(env, { client, commands, now = () => Math.floor(Date.now() / 1000), nowMs = () => Date.now() }) {
  const tokenTable = nonEmpty(env ?? {}, OAUTH_ENV_NAMES.tokenTable);
  const consentTable = nonEmpty(env ?? {}, OAUTH_ENV_NAMES.consentTable);
  const statusTable = nonEmpty(env ?? {}, OAUTH_ENV_NAMES.accountStatusTable);
  const handoffTable = nonEmpty(env ?? {}, OAUTH_OPTIONAL_ENV_NAMES.handoffTable);
  if (!client || !commands || tokenTable === null || consentTable === null || statusTable === null || handoffTable === null) return {};
  const readStore = createDynamoReadStore({ client, commands, tableName: tokenTable, accountStatusTable: statusTable });
  // S6(계약 §10.2.a S6): 재동의 Step2도 해제 마커가 있으면 Family 폐기 확정을 확인한 뒤에만 쓴다(assembleOAuthLambda와 같은 확인기).
  const familyComplete = createFamilyCompletion({
    enumerate: createBacklinkEnumerator({ client, commands, grantTable: tokenTable, consentTable }),
    confirmRevoked: async (grantId) => {
      const out = await client.send(new commands.GetCommand({ TableName: tokenTable, Key: { pk: pkFor("Grant", grantId) }, ConsistentRead: true }));
      return !out?.Item || out.Item.revoked === true;
    },
  });
  return {
    loginBridge: createLoginBridgeConsumer({ client, commands, tableName: handoffTable, now, accountStatusOf: (id) => readStore.getAccountStatus(id) }),
    loginCallbackPath: LOGIN_CALLBACK_PATH,
    loginNonceParam: LOGIN_NONCE_PARAM,
    loginLoadInteraction: async (uid) => {
      try {
        return (await client.send(new commands.GetCommand({ TableName: tokenTable, Key: { pk: `${LOGIN_INTERACTION_PREFIX}${uid}` }, ConsistentRead: true })))?.Item;
      } catch (err) {
        throw new StorageUnavailableError(err);
      }
    },
    loginStep2: createHandoffStep2({ client, commands, stateTable: tokenTable, consentTable, nowMs, interactionKey: (uid) => `${LOGIN_INTERACTION_PREFIX}${uid}`, familyComplete, clock: now }),
  };
}

/**
 * 해제 소비(/disconnect/consume) 핸드오프 의존성을 env로 만든다(RPL-447). 핸드오프 테이블 env(OAUTH_HANDOFF_TABLE)가 없거나 클라이언트가 없으면 빈 객체다(해제 소비는 503).
 * 로그인 의존성과 같은 테이블·같은 시계를 쓴다. 새 env 이름을 만들지 않는다.
 * @returns {object} disconnectHandoff (없으면 {})
 */
export function disconnectDepsFromEnv(env, { client, commands, now = () => Math.floor(Date.now() / 1000) }) {
  const handoffTable = nonEmpty(env ?? {}, OAUTH_OPTIONAL_ENV_NAMES.handoffTable);
  if (!client || !commands || handoffTable === null) return {};
  return { disconnectHandoff: createDisconnectHandoffConsumer({ client, commands, tableName: handoffTable, now }) };
}

function unavailableHandler() {
  return async () => ({ statusCode: 503, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(UNAVAILABLE_BODY) });
}

/**
 * OAuth Lambda 핸들러를 조립한다.
 * @param {Record<string, string|undefined>} env 설정 환경변수
 * @param {object} deps 주입 의존성
 * @param {(name: string) => Promise<string|undefined>} deps.getParameter Parameter 읽기
 * @param {object} deps.dynamoClient DynamoDB 문서 클라이언트(동의 저장소는 자동 재시도를 끈 클라이언트여야 한다)
 * @param {object} deps.commands DynamoDB 명령 묶음
 * @param {() => string} deps.syncState 시계 동기화 상태 판독("synced"일 때만 시계를 믿는다)
 * @param {() => number} [deps.now] 현재 시각(초)
 * @param {Function} [deps.interactionHandler] 로그인·동의 연결점(Identity Bridge). 없으면 interaction 경로는 503이다.
 * @param {object} [deps.disconnectHandoff] createDisconnectHandoffConsumer 결과. 없으면 /disconnect/consume은 503이다.
 * @param {object} [deps.familyRevoke] Family 폐기 주입(createFamilyRevoke 결과). 없으면 열거 증명 부재로 항상 incomplete다.
 *   OAUTH_DISCONNECT_ENABLED가 "true"가 아니거나 OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES가 유효하지 않으면 해제 경로는 모두 503이다.
 * @returns {Promise<{handler: Function, service: object|null}>}
 */
export async function assembleOAuthLambda(env, deps) {
  const cfg = readOAuthEnv(env ?? {});
  if (cfg === null) return { handler: unavailableHandler(), service: null };
  if (cfg.originInvalid) {
    // OAUTH_ORIGIN 형식 오류: 모든 요청을 403으로 닫는다(설정 오류, 원인 값은 응답에 넣지 않는다).
    const deny = async () => ({ statusCode: 403, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify({ error: "origin_config_invalid", error_description: "OAuth Origin 설정이 올바르지 않아 거부합니다." }), isBase64Encoded: false });
    return { handler: deny, service: null };
  }
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  try {
    const { dynamoClient: client, commands } = deps;
    const readStore = createDynamoReadStore({ client, commands, tableName: cfg.tokenTable, accountStatusTable: cfg.accountStatusTable });
    // S6(계약 §10.2.a S6): 해제 마커가 있으면 범위 안 Grant가 모두 revoked(또는 없음)로 확인된 뒤에만 재동의를 쓴다.
    // 열거·확인 실패는 "처리 중"으로 거부한다(fail-closed). 열거 증명(P3)이 없으면 항상 거부한다.
    const familyComplete = deps.familyComplete ?? createFamilyCompletion({
      enumerate: createBacklinkEnumerator({ client, commands, grantTable: cfg.tokenTable, consentTable: cfg.consentTable }),
      confirmRevoked: async (grantId) => {
        const out = await client.send(new commands.GetCommand({ TableName: cfg.tokenTable, Key: { pk: pkFor("Grant", grantId) }, ConsistentRead: true }));
        return !out?.Item || out.Item.revoked === true;
      },
    });
    const consentStore = createConsentStore({ client, commands, tableName: cfg.consentTable, now, nowMs: deps.nowMs, syncState: deps.syncState, familyComplete, grantTable: cfg.tokenTable });
    // Grant 발급 백링크: 동의 기록의 grantIds에 grantId를 조건부로 추가한다. 실패하면 발급을 막는다(fail-closed).
    // R9-M02: 같은 시계 판독기를 쓴다. 판독이 synced가 아니면 백링크·Grant 쓰기를 하지 않는다.
    const grantBacklink = createGrantBacklink({ client, commands, tableName: cfg.consentTable, now, syncState: deps.syncState });
    // Grant 쓰기 뒤 해제 마커 봉인 확인(발급과 해제 경쟁 봉쇄, 계약 (h)·S3). 읽기 실패는 발급을 막는다.
    const grantSeal = createGrantSeal({ client, commands, tableName: cfg.consentTable });
    // RPL-605: 클라이언트마다 자기 콜백만 허용한다(교차 사용 차단). 두 클라이언트 모두 공개(none)·PKCE(S256)·mcp:read다.
    // 동의·Grant·해제·계정 판정은 모두 clientId 단위라서 두 클라이언트가 서로의 동의를 재사용하지 않는다.
    const publicClient = { grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: MCP_SCOPE };
    const clients = [{ client_id: cfg.clientId, redirect_uris: [CLAUDE_CALLBACK_URI], ...publicClient }];
    if (cfg.chatgptClientId !== null) clients.push({ client_id: cfg.chatgptClientId, redirect_uris: [CHATGPT_CALLBACK_URI], ...publicClient });
    // refresh 발급 조건의 명시 동의 확인. 동의 기록이 #100 판정(isValidConsent)을 통과해야 true다. 읽기 실패는 던져서 발급을 막는다.
    const consent = {
      hasExplicitConsent: async ({ accountId, clientId }) => {
        const record = await consentStore.get({ accountId, clientId });
        const status = await readStore.getAccountStatus(accountId);
        return isValidConsent(record, status, { now: now(), accountId, clientId, resource: cfg.resourceId, scope: MCP_SCOPE });
      },
      // O472-R12: /authorize에서 기존 Grant를 재사용하기 전 판정(8시간 재사용 상한, 요청 resource·scope, 해제 마커, 계정 상태).
      // consent-flow의 판정과 같은 isValidConsent를 쓴다(판정 한 곳). 읽기 실패는 던져서 프롬프트로 보내게 한다.
      hasReusableConsent: async ({ accountId, clientId, resource, scope, grantGeneration }) => {
        const record = await consentStore.get({ accountId, clientId });
        const status = await readStore.getAccountStatus(accountId);
        if (judgeAccount(status, { at: now() }).ok !== true) return false;
        // 계약 §10.2 동의 유효성 (c)·Family 구분(1163행): 세션에 남은 옛 세대 Grant는 재사용하지 않는다. 재동의하면 새 세대로 동의한다.
        // 세션에 Grant id가 있는데 Grant가 없거나 폐기됐으면 재사용하지 않는다. 세대(consentedAt과 consentVersion)가 현재 동의와 같다고 증명되지 않으면 재사용하지 않는다(M-01·m-01).
        if (grantGeneration !== undefined) {
          if (grantGeneration === null || record?.consentedAt === undefined || grantGeneration.consentedAt !== record.consentedAt
            || grantGeneration.consentVersion === undefined || grantGeneration.consentVersion !== record.consentVersion) return false;
        }
        const ok = isValidConsent(record, status, { now: now(), accountId, clientId, resource, scope, forReuse: true });
        // O472-R15-M01: 재사용을 판정한 동의 버전과 현재 에폭을 같은 요청의 스냅샷에 남긴다. 발급 쓰기가 이 값과 같은지 조건으로 본다.
        if (ok === true && typeof record.consentVersion === "string" && record.consentVersion !== "") {
          issuanceSnapshotScope.getStore()?.set(issuanceKey(accountId, clientId), { version: record.consentVersion, epoch: await consentStore.readClientEpoch(clientId) });
        }
        return ok;
      },
    };
    const service = await createOAuthService({
      issuer: cfg.issuer,
      clients,
      resourceId: cfg.resourceId,
      getParameter: deps.getParameter,
      names: { providerJwk: cfg.providerJwk, cookieKeys: cfg.cookieKeys },
      dynamo: { client, commands, tableName: cfg.tokenTable, accountStatusTable: cfg.accountStatusTable },
      consent,
      // /authorize가 인가 요청을 처음 볼 때 시작 시각을 요청 키에 묶는다(O472-M01).
      authStartRecorder: (args) => consentStore.markAuthorizationStart(args),
      grantBacklink,
      grantSeal,
      // O472-R13-M01: 코드 발급 쓰기 조건. 근거 동의 세대가 그대로이고, 해제되지 않았고, 8시간 상한 안이고, 계정 상태 cutoff가 지나지 않았을 때만 쓴다.
      issueGuard: ({ accountId, clientId, grantConsentedAt, now: t, pinnedVersion, pinnedEpoch }) => [
        // O472-R15-M01(계약 §10.2.c-4): 동의 세대(consentVersion)·활성 조건과 클라이언트 에폭을 코드 쓰기와 같은 트랜잭션에서 고정 값과 비교한다.
        { ConditionCheck: { TableName: cfg.consentTable, Key: { pk: consentKey(accountId, clientId) },
          ConditionExpression: "#ca = :gen AND (attribute_not_exists(#dc) OR #dc < :gen) AND #ca > :floor AND #vt = :ver",
          ExpressionAttributeNames: { "#ca": "consentedAt", "#dc": "disconnectedAt", "#vt": "consentVersion" },
          ExpressionAttributeValues: { ":gen": grantConsentedAt, ":floor": t - CONSENT_REUSE_WINDOW_SECONDS, ":ver": pinnedVersion } } },
        { ConditionCheck: { TableName: cfg.consentTable, Key: { pk: clientEpochKey(clientId) },
          ConditionExpression: pinnedEpoch === 0 ? "(attribute_not_exists(#ep) OR #ep = :ep)" : "#ep = :ep",
          ExpressionAttributeNames: { "#ep": "epoch" },
          ExpressionAttributeValues: { ":ep": pinnedEpoch } } },
        { ConditionCheck: { TableName: cfg.accountStatusTable, Key: { accountId },
          ConditionExpression: "attribute_not_exists(#mr) OR #mr < :gen",
          ExpressionAttributeNames: { "#mr": "mcpRevokedAfter" },
          ExpressionAttributeValues: { ":gen": grantConsentedAt } } },
      ],
      interactionBase: cfg.consentPath ?? undefined,
      now,
    });
    // 연결 해제(§10.2.b). 기능 스위치가 "true"이고 허용 계정 설정이 유효할 때만 시작·소비 경로를 연다. 아니면 두 경로 모두 503이다.
    // Family 폐기는 완료 증명이 있어야만 completed가 된다. 열거 증명은 백링크 목록을 ConsistentRead로 읽은 것이다(backlink-proof.mjs).
    // [활성화 게이트] OAUTH_DISCONNECT_ENABLED=true는 createBacklinkProof 점검 결과가 PASS로 기록된 뒤에만 켠다(Owner Gate).
    //   이 파일은 점검 기록을 읽지 않는다. 기록 확인은 활성화 절차의 책임이다. 기본값은 꺼짐이다.
    const adapterFor = createDynamoAdapterFactory({ client, commands, tableName: cfg.tokenTable, now });
    const familyRevoke = deps.familyRevoke ?? createFamilyRevoke({
      enumerate: createBacklinkEnumerator({ client, commands, grantTable: cfg.tokenTable, consentTable: cfg.consentTable }),
      listLostGrants: createLostConsentGrantLister({ client, commands, grantTable: cfg.tokenTable, consentTable: cfg.consentTable }),
      revokeGrant: (grantId, scope) => adapterFor("Grant").revokeGrantRecord(grantId, scope),
      confirmRevoked: async (grantId) => {
        // 항목이 없으면 더 쓸 수 없는 grant다. 있으면 revoked 표식이 있어야 확정이다.
        const out = await client.send(new commands.GetCommand({ TableName: cfg.tokenTable, Key: { pk: pkFor("Grant", grantId) }, ConsistentRead: true }));
        return !out?.Item || out.Item.revoked === true;
      },
    });
    const disconnectEnabled = String(env[OAUTH_DISCONNECT_ENV_NAME] ?? "").trim() === "true" && cfg.disconnectAccountAllowed !== null;
    let disconnectStart;
    let disconnectConsume;
    if (disconnectEnabled) {
      // RPL-605: 해제는 등록된 클라이언트별로 따로 한다(claude.ai 연결만 끊거나 ChatGPT 연결만 끊는다).
      disconnectStart = createDisconnectStart({ clientIds: clients.map((c) => c.client_id), client, commands, tableName: cfg.tokenTable, now, returnUrl: cfg.disconnectReturnUrl ?? undefined });
      if (deps.disconnectHandoff) {
        const service = createDisconnectService({
          consent: consentStore, familyRevoke, store: { client, commands, tableName: cfg.tokenTable }, now,
        });
        disconnectConsume = createDisconnectConsume({
          client, commands, tableName: cfg.tokenTable, handoff: deps.disconnectHandoff, service, accountAllowed: cfg.disconnectAccountAllowed, now,
        });
      }
    }
    // 로그인 완료: login_bridge 소비자와 경로·nonce 파라미터 설정이 모두 있을 때만 연결한다. 없으면 interaction 경로는 503이다.
    // 완료는 provider.interactionFinished를 Node req·res로 호출해 303 응답(세션 쿠키 포함)을 받는다.
    // 서버 interaction 읽기(loginLoadInteraction)는 필수다. 로그인 시작 경로가 쿠키와 레코드를 발급하는 일은 Lambda 연결 PR 범위다.
    // 계정 전환(RPL-447): 완료 직전에 이 상호작용 레코드의 이전 브라우저 세션 연결(payload.session)만 제거한다.
    // Grant·Consent·AuthTx는 건드리지 않는다. 실패하면 로그인 세션을 완료하지 않는다(호출자가 503으로 닫는다).
    const detachBrowserSession = async ({ uid }) => {
      try {
        await client.send(new commands.UpdateCommand({
          TableName: cfg.tokenTable,
          Key: { pk: pkFor("Interaction", uid) },
          UpdateExpression: "REMOVE #p.#s",
          ConditionExpression: "attribute_exists(#pk)",
          ExpressionAttributeNames: { "#p": "payload", "#s": "session", "#pk": "pk" },
        }));
      } catch {
        throw new StorageUnavailableError(new Error("interaction 세션 분리 실패"));
      }
    };
    const loginHandler = deps.loginBridge && deps.loginCallbackPath && deps.loginNonceParam && typeof deps.loginLoadInteraction === "function" && deps.loginStep2
      ? createLoginInteractionHandler({
        consumer: deps.loginBridge,
        callbackPath: deps.loginCallbackPath,
        nonceParam: deps.loginNonceParam,
        loadInteraction: deps.loginLoadInteraction,
        step2: deps.loginStep2,
        detachBrowserSession,
        now,
        finishInteraction: ({ accountId, invokeNode }) => {
          if (typeof invokeNode !== "function") throw new Error("invokeNode가 없다");
          return invokeNode((req, res) => service.provider.interactionFinished(
            req, res, { login: { accountId, ts: now(), amr: ["pwd"] } }, { mergeWithLastSubmission: false },
          )).then((r) => ({ statusCode: r.statusCode, headers: r.headers, cookies: r.cookies, body: "" }));
        },
      })
      : undefined;
    // 동의 경로: 설정(OAUTH_CONSENT_PATH)이 있을 때만 만든다. 없으면 동의 화면과 승인 POST는 모두 거부된다.
    // 로그인 시작(G3): 상호작용 주소, Identity 로그인 주소, 핸드오프 테이블이 모두 있어야 연다. 하나라도 없으면 로그인 프롬프트는 503이다.
    const loginStart = cfg.consentPath && cfg.identityLoginUrl && cfg.handoffTable
      ? createLoginStart({ client, commands, tableName: cfg.tokenTable, identityLoginUrl: cfg.identityLoginUrl, now })
      : undefined;
    const consentHandler = cfg.consentPath
      ? createConsentHandler({
        provider: service.provider, base: cfg.consentPath, consentStore, accountStatusOf: (id) => readStore.getAccountStatus(id), now, reconsentUrl: cfg.reconsentUrl, loginStart,
      })
      : undefined;
    const interactionHandler = deps.interactionHandler ?? (async (ctx) => {
      if (loginHandler && ctx.path === deps.loginCallbackPath) return loginHandler(ctx);
      if (consentHandler && ctx.path.startsWith(`${cfg.consentPath}/`)) return consentHandler(ctx);
      return { statusCode: 503, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify({ error: "LoginUnavailable", error_description: "로그인·동의 연결이 아직 없다." }) };
    });
    const handler = createOAuthLambdaHandler({
      service, issuer: cfg.issuer, resourceId: cfg.resourceId, interactionHandler, disconnectStart, disconnectConsume, disconnectOrigin: cfg.origin ?? undefined,
      disconnectReturnUrl: cfg.disconnectReturnUrl ?? undefined,
      interactionPrefix: cfg.consentPath ?? "/interaction",
      loginCallbackPath: deps.loginCallbackPath,
    });
    // O472-R15-M01: 요청마다 스냅샷 Map을 새로 만든다. 재사용 판정(hasReusableConsent)과 고정 지점이 채우고, 발급 쓰기가 읽는다.
    const scopedHandler = (event, context) => issuanceSnapshotScope.run(new Map(), () => handler(event, context));
    return { handler: scopedHandler, service, consentStore };
  } catch {
    // 조립 실패(키 누락·형식 오류 등)는 모든 요청을 503으로 닫는다. 원인 문자열은 응답에 넣지 않는다.
    return { handler: unavailableHandler(), service: null };
  }
}
