// ChatGPT Custom MCP 고정 콜백 허용 (Owner 2026-12-16 승인, V0.1). 정확 일치만 허용하고 접두사·변형·쿼리는 거부한다.
// 루프백과 Claude 콜백 규칙은 그대로 유지된다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI, isAllowedRedirectUri, normalizeClientMetadata } from "../oauth/provider-config.mjs";

describe("ChatGPT 고정 콜백: 정확 일치만 허용한다", () => {
  test("고정 URI는 허용된다", () => {
    assert.equal(CHATGPT_CALLBACK_URI, "https://chatgpt.com/connector_platform_oauth_redirect");
    assert.equal(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect"), true);
  });

  test("접두사·경로 변형·대소문자·쿼리·프래그먼트·포트·호스트 변형은 거부된다", () => {
    const denied = [
      "https://chatgpt.com/connector_platform_oauth_redirect/",
      "https://chatgpt.com/connector_platform_oauth_redirect/extra",
      "https://chatgpt.com/connector_platform_oauth_redirect?x=1",
      "https://chatgpt.com/connector_platform_oauth_redirect#frag",
      "https://chatgpt.com/Connector_platform_oauth_redirect",
      "https://CHATGPT.COM/connector_platform_oauth_redirect",
      "https://chatgpt.com:8443/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector_platform_oauth_redirect_evil",
      "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
      "https://evil.example/chatgpt.com/connector_platform_oauth_redirect",
      "https://user@chatgpt.com/connector_platform_oauth_redirect",
      "http://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector_platform_oauth_redirect/../x",
    ];
    for (const uri of denied) assert.equal(isAllowedRedirectUri(uri), false, uri);
  });

  test("기존 Claude 콜백과 루프백 규칙은 그대로다", () => {
    assert.equal(CLAUDE_CALLBACK_URI, "https://claude.ai/api/mcp/auth_callback");
    assert.equal(isAllowedRedirectUri(CLAUDE_CALLBACK_URI), true);
    assert.equal(isAllowedRedirectUri("http://127.0.0.1:53123/cb"), true);
    assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback/extra"), false);
  });

  test("클라이언트 메타데이터 정규화는 ChatGPT 콜백을 받고 그 밖의 콜백은 거부한다", () => {
    const base = { client_id: "c", redirect_uris: [CHATGPT_CALLBACK_URI], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" };
    assert.doesNotThrow(() => normalizeClientMetadata(base));
    assert.throws(() => normalizeClientMetadata({ ...base, redirect_uris: [`${CHATGPT_CALLBACK_URI}/x`] }));
  });
});
