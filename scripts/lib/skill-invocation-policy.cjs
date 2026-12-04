// Skill agents/openai.yaml 의 policy.allow_implicit_invocation 을 YAML 파싱 결과로 판정한다.
// 원문 정규식은 주석 속 `allow_implicit_invocation: true` 에도 맞아 실제 값을 잘못 읽으므로 쓰지 않는다.
// 고정 파서(.github/ci/yaml, yaml@2.9.1)를 쓰며, 미설치면 워크플로와 같은 설치 명령을 던진다.

const path = require("node:path");

const PINNED_YAML = path.join(__dirname, "..", "..", ".github", "ci", "yaml", "node_modules", "yaml");

function parseMetadata(agentMetadataYaml) {
  let YAML;
  try {
    YAML = require(PINNED_YAML);
  } catch {
    throw new Error("DEPENDENCY_MISSING: npm ci --prefix .github/ci/yaml --ignore-scripts");
  }
  return YAML.parse(agentMetadataYaml);
}

function implicitInvocationAllowed(agentMetadataYaml) {
  // 엄격 비교: "true" 문자열이나 주석은 허용으로 보지 않는다.
  return parseMetadata(agentMetadataYaml)?.policy?.allow_implicit_invocation === true;
}

// CI 계약: 명시적 boolean false 만 통과한다. 키 누락·"false" 문자열은 허용 기본값으로 보지 않고 실패시킨다.
function explicitInvocationOnly(agentMetadataYaml) {
  return parseMetadata(agentMetadataYaml)?.policy?.allow_implicit_invocation === false;
}

module.exports = { implicitInvocationAllowed, explicitInvocationOnly };
