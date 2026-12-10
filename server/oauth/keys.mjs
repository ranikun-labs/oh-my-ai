// OAuth Lambda 기동용 키 로드 (RPL-448, 계약 platform-v2-auth-contract.md §4.7 "기동용 Provider 키", O-17).
//
// 보관: Parameter Store(SecureString)에 고정 보관하고 모든 인스턴스가 같은 값을 읽는다.
//   - Provider 개인키(JWK): oidc-provider 기동에 필요하다. 토큰 서명에는 쓰지 않는다 (MUST NOT, §4.7).
//   - Cookie Keygrip 키(JSON 배열): 인터랙션 쿠키 서명용. 인스턴스마다 다르면 500 SessionNotFound가 난다.
//
// 실패 정책: 미지정·빈 값·개발용 기본 키(kid 또는 키 값에 CHANGE-ME)이면 throw로 기동을 실패시킨다 (fail-closed).
//   오류 메시지에는 키 값이나 Parameter 값을 넣지 않는다. 이름(어느 항목인지)만 넣는다.
//
// 이 모듈은 AWS를 호출하지 않는다. 값을 읽는 함수(getParameter)는 호출자가 주입한다.

export const DEV_KEY_MARKER = "CHANGE-ME";
export const MIN_COOKIE_KEY_LENGTH = 32; // 256비트 이상 (base64url 기준 대략 32자 이상)

/**
 * @param {object} options
 * @param {(name: string) => Promise<string|undefined>} options.getParameter Parameter Store 읽기 함수(주입). 복호화된 문자열을 돌려준다.
 * @param {{providerJwk: string, cookieKeys: string}} options.names 읽을 Parameter 이름(호출자가 정한다. 이 모듈에는 실제 이름을 두지 않는다).
 * @returns {Promise<{jwks: {keys: object[]}, cookieKeys: string[], providerKid: string}>}
 */
export async function loadProviderKeys({ getParameter, names } = {}) {
  if (typeof getParameter !== "function") throw new Error("OAuth 키 로더: getParameter 주입이 없다");
  if (!names || typeof names.providerJwk !== "string" || typeof names.cookieKeys !== "string") {
    throw new Error("OAuth 키 로더: Parameter 이름이 없다");
  }

  const jwkText = await readRequired(getParameter, names.providerJwk, "Provider 개인키");
  const cookieText = await readRequired(getParameter, names.cookieKeys, "쿠키 Keygrip 키");

  const jwk = parsePrivateJwk(jwkText);
  const cookieKeys = parseCookieKeys(cookieText);

  // 로더가 돌려준 값은 동결한다(NOTE-2). 기동 뒤 키가 바뀌지 않게 한다.
  const loaded = Object.freeze({
    jwks: Object.freeze({ keys: Object.freeze([Object.freeze(jwk)]) }),
    cookieKeys: Object.freeze([...cookieKeys]),
    providerKid: jwk.kid,
  });
  LOADED.add(loaded);
  return loaded;
}

// 로더가 만든 객체만 기록한다. createProviderConfig는 이 표식이 없는 키를 거부한다(h).
const LOADED = new WeakSet();
export function isLoadedProviderKeys(keys) {
  return keys !== null && typeof keys === "object" && LOADED.has(keys);
}

async function readRequired(getParameter, name, label) {
  let value;
  try {
    value = await getParameter(name);
  } catch {
    // 저장소 오류 내용은 전달하지 않는다(경로·권한 정보 노출 방지).
    throw new Error(`OAuth 기동 실패: ${label}을(를) 읽지 못했다`);
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`OAuth 기동 실패: ${label}이(가) 지정되지 않았다`);
  }
  return value;
}

export function parsePrivateJwk(text) {
  let jwk;
  try {
    jwk = JSON.parse(text);
  } catch {
    throw new Error("OAuth 기동 실패: Provider 개인키가 JSON JWK가 아니다");
  }
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) {
    throw new Error("OAuth 기동 실패: Provider 개인키 형식이 올바르지 않다");
  }
  if (typeof jwk.kty !== "string" || typeof jwk.d !== "string" || jwk.d === "") {
    throw new Error("OAuth 기동 실패: Provider 개인키(private 성분 d)가 없다");
  }
  if (typeof jwk.kid !== "string" || jwk.kid === "") {
    throw new Error("OAuth 기동 실패: Provider 개인키에 kid가 없다");
  }
  if (isDevMarked(jwk.kid) || isDevMarked(jwk.d)) {
    throw new Error("OAuth 기동 실패: 개발용 기본 Provider 키는 쓸 수 없다");
  }
  return jwk;
}

export function parseCookieKeys(text) {
  let keys;
  try {
    keys = JSON.parse(text);
  } catch {
    throw new Error("OAuth 기동 실패: 쿠키 Keygrip 키는 JSON 문자열 배열이어야 한다");
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error("OAuth 기동 실패: 쿠키 Keygrip 키가 비어 있다");
  }
  for (const key of keys) {
    if (typeof key !== "string" || key.length < MIN_COOKIE_KEY_LENGTH) {
      throw new Error("OAuth 기동 실패: 쿠키 Keygrip 키가 최소 길이보다 짧다");
    }
    if (isDevMarked(key)) {
      throw new Error("OAuth 기동 실패: 개발용 기본 쿠키 키는 쓸 수 없다");
    }
  }
  return keys;
}

function isDevMarked(value) {
  return String(value).toUpperCase().includes(DEV_KEY_MARKER);
}
