#!/usr/bin/env bash
# Identity Lambda 산출물을 만들고(lambdaZip) 하네스 local 프로필 보조 클래스를 컴파일한다 (RPL-547).
# 사용: PS_DIR=<platform-services 통합 worktree> RUN_DIR=<run 디렉터리> bash build-identity.sh
# 결과: $RUN_DIR/lambda-x(풀린 Lambda 산출물) + $RUN_DIR/local-profile(보조 클래스, 제품 소스와 분리)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PS_DIR="${PS_DIR:?}"; RUN_DIR="${RUN_DIR:?}"
(cd "$PS_DIR" && ./gradlew -p platform-core :app:lambdaZip --offline -q)
rm -rf "$RUN_DIR/lambda-x" "$RUN_DIR/local-profile"
mkdir -p "$RUN_DIR/lambda-x" "$RUN_DIR/local-profile"
unzip -q "$PS_DIR"/platform-core/app/build/distributions/*.zip -d "$RUN_DIR/lambda-x"
javac -proc:none -cp "$RUN_DIR/lambda-x:$RUN_DIR/lambda-x/lib/*" -d "$RUN_DIR/local-profile" \
  "$HERE/local-profile/src/locale2e/LocalE2eAutoConfiguration.java"
cp -r "$HERE/local-profile/src/META-INF" "$RUN_DIR/local-profile/"
echo "identity build ok: $(git -C "$PS_DIR" rev-parse HEAD)"
