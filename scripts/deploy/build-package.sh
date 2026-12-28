#!/usr/bin/env bash
# 원격 하네스 Lambda 패키지를 결정적으로 만들고 sha256을 출력한다 (RPL-459, build 단계 전용).
#
# 사용법: scripts/deploy/build-package.sh [--out <zip 경로>] [--smoke]
#   --out    zip을 쓸 경로. 생략하면 임시 디렉터리에 만든다.
#   --smoke  패키지 실행 점검(tools/list·tech_hive_check_draft·model_policy)을 돌린다. 운영 의존성이 필요하다.
# 출력(stdout): head_sha, package_zip, package_sha256, package_deps 네 줄. 로그는 stderr.
#
# 계약
# - AWS 호출·비밀값 사용 없음. 배포하지 않는다. 배포는 lambda-pilot.sh deploy가 맡는다.
# - 입력은 git HEAD에 추적되는 파일뿐이다(git archive). 패키지 입력에 커밋되지 않은 변경이 있으면 중단한다.
# - 같은 HEAD에서는 같은 zip(같은 sha256)이 나와야 한다. 고정 값: 시간대(UTC), 파일 mtime(epoch 0),
#   파일 권한(디렉터리 755, 파일 644), zip 항목 순서(C locale 정렬), 디렉터리 항목 없음(-D), 추가 속성 없음(-X).
# - 운영 의존성 설치(npm ci --omit=dev --ignore-scripts)는 네트워크가 필요하다.
#   BUILD_PACKAGE_SKIP_NPM=1 이면 설치를 건너뛴다. 오프라인 시험 전용이며 그 패키지에는 node_modules가 없다.
#   이 경우 package_deps=skipped 로 표시하고, 그 digest는 운영 패키지 digest와 비교하지 않는다.
#
# lambda-pilot.sh는 패키지 생성 로직을 복사해 쓴다. 입력 목록(PACKAGE_PATHS)만 같은 값을 쓰며, 시험이 두 목록의 일치를 확인한다 (RPL-357).
# 나중에 lambda-pilot.sh가 이 스크립트를 호출하도록 바꾸면 deploy 동작이 바뀌므로 별도 변경으로 다룬다.
set -euo pipefail
export TZ=UTC LC_ALL=C

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

# lambda-pilot.sh의 PACKAGE_PATHS와 같아야 한다. 바꾸면 두 스크립트를 함께 고친다.
PACKAGE_PATHS=(server/src server/oauth server/document-hub server/package.json server/package-lock.json scripts/lib/knowledge-core.mjs \
  scripts/lib/knowledge-github.mjs \
  scripts/lib/knowledge-init-contract.mjs \
  scripts/lib/knowledge-init-plan.mjs \
  scripts/lib/knowledge-local.mjs \
  scripts/lib/knowledge-resolve.mjs \
  scripts/lib/knowledge-tarball.mjs \
  scripts/lib/korean-report-guard.mjs \
  scripts/lib/model-policy.mjs \
  scripts/lib/pending-handoff-identity.mjs \
  scripts/lib/remote-redaction.mjs \
  scripts/lib/routing-clauses.mjs \
  scripts/lib/tech-hive-publish-check.mjs \
  scripts/f1-report-advisory.mjs \
  contracts/model-policy.schema.json contracts/tech-hive-check.schema.json contracts/knowledge-resolve.schema.json \
  contracts/knowledge-init-plan.schema.json \
  contracts/harness-route.schema.json contracts/harness-procedure.schema.json contracts/harness-check.schema.json \
  contracts/harness-procedures.v1.json contracts/document-hub-tools.schema.json \
  skills/skill-index.json capabilities/runtime-capabilities.json \
  config/knowledge-repos.json)
# lambda-pilot.sh의 zip 구성과 같다.
ZIP_ROOTS=(server scripts contracts config skills capabilities)

OUT=""
SMOKE=0

log() { printf '%s\n' "$*" >&2; }
die() { printf '중단: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || die "--out 값이 없습니다."; OUT="$2"; shift 2 ;;
    --smoke) SMOKE=1; shift ;;
    -h|--help) sed -n '2,6p' "$0" >&2; exit 0 ;;
    *) die "알 수 없는 옵션: $1" ;;
  esac
done

command -v git >/dev/null 2>&1 || die "git이 필요합니다."
command -v zip >/dev/null 2>&1 || die "zip이 필요합니다."
command -v node >/dev/null 2>&1 || die "node가 필요합니다."

HEAD_SHA="$(git -C "$REPO_DIR" rev-parse --verify HEAD)" || die "HEAD를 읽지 못했습니다."
dirty="$(git -C "$REPO_DIR" status --porcelain -- "${PACKAGE_PATHS[@]}")" || die "git 상태를 확인하지 못했습니다."
if [ -n "$dirty" ]; then
  printf '%s\n' "$dirty" >&2
  die "패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있어 중단합니다. digest는 커밋된 HEAD에만 묶습니다."
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/rh-build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/stage"
mkdir -p "$STAGE"

if [ -z "$OUT" ]; then
  OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rh-package.XXXXXX")"
  OUT="$OUT_DIR/lambda-package.zip"
fi
case "$OUT" in
  /*) ;;
  *) OUT="$PWD/$OUT" ;;
esac
mkdir -p "$(dirname "$OUT")"
# zip은 기존 아키텍처에 항목을 덧붙이므로 먼저 지운다. 이전 zip이 섞이면 digest가 달라진다.
rm -f "$OUT"

# 1) 추적 파일만 HEAD에서 꺼낸다.
git -C "$REPO_DIR" archive --format=tar HEAD "${PACKAGE_PATHS[@]}" | tar -x -C "$STAGE"

# 2) 운영 의존성 설치 (선택적으로 생략).
DEPS_MODE="npm-ci"
if [ "${BUILD_PACKAGE_SKIP_NPM:-0}" = "1" ]; then
  DEPS_MODE="skipped"
  log "경고: BUILD_PACKAGE_SKIP_NPM=1 이라 운영 의존성을 설치하지 않는다 (오프라인 시험 전용)."
else
  command -v npm >/dev/null 2>&1 || die "npm이 필요합니다."
  ( cd "$STAGE/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2 )
fi

# 3) 메타데이터 고정: mtime(epoch 0), 권한. 설치 뒤에 해야 node_modules도 포함된다.
find "$STAGE" -exec touch -h -d @0 {} +
find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +

# 4) 실행 점검: 올리기 전에 같은 패키지로 핸들러를 한 번 돌린다 (선택).
if [ "$SMOKE" = "1" ]; then
  [ "$DEPS_MODE" = "npm-ci" ] || die "--smoke는 의존성 설치(npm ci)가 있어야 합니다."
  SMOKE_FILE="$WORK/smoke.mjs"
  SMOKE_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(16).toString("hex"))')"
  cat > "$SMOKE_FILE" <<'SMOKE_JS'
const { createLambdaHandler } = await import(process.env.SMOKE_LAMBDA_URL);
const tok = process.env.SMOKE_TOKEN;
// 점검 환경 두 개: ON(패키지에 knowledge 모듈이 들어 있는지 확인)과 OFF(기본 공개 설정에서 노출·호출이 막혔는지 확인).
// ON 환경은 이 점검 프로세스에만 플래그를 준다. 배포 함수 환경·기본 설정은 바뀌지 않는다.
const base = {
  REMOTE_HARNESS_PILOT_TOKEN: tok,
  REMOTE_HARNESS_ALLOWED_HOSTS: "smoke.example.invalid",
  XDG_CONFIG_HOME: "/nonexistent-smoke",
};
const handler = createLambdaHandler({ ...base, OHMYAI_KNOWLEDGE_TOOL: "on" });
const handlerOff = createLambdaHandler({ ...base });
const req = (body) => ({
  rawPath: "/mcp", rawQueryString: "", isBase64Encoded: false,
  headers: { host: "smoke.example.invalid", authorization: "Bearer " + tok,
    "content-type": "application/json", accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18" },
  requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
  body: JSON.stringify(body),
});
const post = (body) => handler(req(body));
const postOff = (body) => handlerOff(req(body));
const list = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const check = await post({ jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "tech_hive_check_draft", arguments: { draft: "점검 초안" } } });
const policy = await post({ jsonrpc: "2.0", id: 3, method: "tools/call",
  params: { name: "model_policy", arguments: {} } });
const ok = list.statusCode === 200 && check.statusCode === 200 && check.body.includes("verdict")
  && list.body.includes('"knowledge_resolve"')
  && !check.body.includes('"isError":true') && policy.statusCode === 200;
// OFF: tools/list에 knowledge_resolve가 없고, 직접 tools/call도 거부돼야 한다.
const listOff = await postOff({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
const callOff = await postOff({ jsonrpc: "2.0", id: 5, method: "tools/call",
  params: { name: "knowledge_resolve", arguments: { topic: "retriever" } } });
const offOk = listOff.statusCode === 200 && !listOff.body.includes('"knowledge_resolve"')
  && callOff.body.includes('"isError":true') && callOff.body.includes("알 수 없는 도구: knowledge_resolve");
// 토큰 검증기: 핸들러가 늦게 읽으므로 위 점검으로는 읽기 실패가 드러나지 않는다. 가짜 설정으로 만들기만 한다(AWS 호출 없음).
const { createRuntimeVerifier } = await import(new URL("../oauth/runtime-verifier.mjs", process.env.SMOKE_LAMBDA_URL));
const verifier = await createRuntimeVerifier({
  OAUTH_TOKEN_TABLE: "smoke-token", OAUTH_ACCOUNT_STATUS_TABLE: "smoke-status", OAUTH_RESOURCE_ID: "https://smoke.example.invalid/mcp",
});
if (typeof verifier !== "function") {
  console.error("smoke failed: token verifier");
  process.exit(1);
}
if (!ok || !offOk) {
  console.error("smoke failed: " + [list.statusCode, check.statusCode, policy.statusCode].join(" ")
    + " off: " + [listOff.statusCode, listOff.body.includes('"knowledge_resolve"'), callOff.statusCode].join(" "));
  process.exit(1);
}
SMOKE_JS
  if ! ( cd "$STAGE" && SMOKE_TOKEN="$SMOKE_TOKEN" SMOKE_LAMBDA_URL="file://$STAGE/server/src/lambda.mjs" node "$SMOKE_FILE" >&2 ); then
    die "패키지 실행 점검 실패. 모듈이나 계약 파일이 빠졌을 수 있습니다."
  fi
  log "패키지 실행 점검 통과 (tools/list, tech_hive_check_draft, model_policy, 토큰 검증기 읽기)"
fi

# 5) 결정적 zip: 파일 목록을 C locale로 정렬해 항목 순서를 고정하고, 디렉터리 항목(-D)과 추가 속성(-X)을 뺀다.
#    파일만 넘기므로 -r은 쓰지 않는다. 디렉터리 이름을 넘기면 zip이 그 안을 따로 넣으려 해 중복될 수 있다.
( cd "$STAGE" && find "${ZIP_ROOTS[@]}" -type f | LC_ALL=C sort | zip -X -D -q -@ "$OUT" )

if command -v sha256sum >/dev/null 2>&1; then
  DIGEST="$(sha256sum "$OUT" | cut -d' ' -f1)"
else
  DIGEST="$(shasum -a 256 "$OUT" | cut -d' ' -f1)"
fi

log "패키지 생성 완료 (HEAD 기준, deps=$DEPS_MODE)"
printf 'head_sha=%s\n' "$HEAD_SHA"
printf 'package_zip=%s\n' "$OUT"
printf 'package_sha256=%s\n' "$DIGEST"
printf 'package_deps=%s\n' "$DEPS_MODE"
