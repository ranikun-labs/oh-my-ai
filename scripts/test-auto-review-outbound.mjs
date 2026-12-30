#!/usr/bin/env node
// RPL-541: 외부 전송 검사(scripts/lib/auto-review-outbound.mjs) 테스트. 오프라인이다. 네트워크·실제 키·유료 호출을 하지 않는다.
// 가짜 비밀값은 소스에 완성된 형태로 두지 않고 조각을 이어 만든다. 실패 메시지에도 값은 나오지 않아야 한다.
// 형태별 표를 데이터로 두고 반복 실행한다. 차단 표는 "놓치면 실패", 통과 표는 "막으면 실패"다.
// 기본 경로는 설정 파일(config/app.yaml)이다. 코드 파일(src/*.kt 등)의 규칙은 path 를 따로 준 행으로 본다.
// 차단 표의 각 행은 들여쓰기·diff 접두사 조합(PREFIXES)으로 자동 확장해 함께 돌린다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkOutbound, outboundReason } from "./lib/auto-review-outbound.mjs";
import { buildReviewRequest } from "./lib/auto-review-request.mjs";
import { API_URL, OAUTH_URL, runAutoReviewCi } from "./auto-review-ci.mjs";

// ---- 가짜 값(조각 이어 붙이기). 실제 자격 증명이 아니다. V 는 형태만 맞는 예시 값이다. ----
const V = ["Qz7Lm3Vb9", "Xk2Hd5P"].join("");
const ALNUM36 = ["Qz7Lm3Vb9Xk2Hd5P", "qW8rT4yN6uJ1cA0sXY", "abcd"].join("");
const F = {
  aws: ["AKIA", "QZ7LM3VB9XK2HD5P"].join(""),
  ghp: ["ghp", "_", "Qz7Lm3Vb9Xk2Hd5PqW8rT4yN6uJ1cA0s"].join(""),
  sk: ["sk", "-ant-api03-", "Qz7Lm3Vb9Xk2Hd5PqW8rT"].join(""),
  slack: ["xox", "b-", "1234567890", "-Qz7Lm3Vb9Xk"].join(""),
  google: ["AI", "za", "SyQz7Lm3Vb9Xk2Hd5PqW8rT4yN6uJ1cA0sXY"].join(""),
  jwt: ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiJRejdMbTNWYjkifQ", ".", "Qz7Lm3Vb9Xk2Hd5PqW8"].join(""),
  pem: ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("") + "\nMIIEow" + V + "\n-----END RSA PRIVATE KEY-----",
  url: ["postgres", "://", "dbuser", ":", V, "@db.internal"].join(""),
  authHeader: ["authorization", ": ", V, "1"].join(""),
};
const PREFIXES = ["", "+", "-", " ", "+    ", "+      - "];

// ---- 차단 표: 각 항목은 외부 전송 전에 막혀야 한다. patch 는 diff 줄이다(기본 경로 config/app.yaml). ----
const BLOCK_ROWS = [
  // M1 추출: 접두사·형식
  { name: "M1 diff 삭제 접두사 + 설정 대입", patch: `- DB_PASSWORD=${V}` },
  { name: "M1 diff 삭제 접두사 + YAML 키", patch: `- password: ${V}` },
  { name: "M1 Dockerfile ENV 대입", patch: `ENV DB_PASSWORD=${V}` },
  { name: "M1 Dockerfile ENV 공백 구분", patch: `ENV DB_PASSWORD ${V}` },
  { name: "M1 Dockerfile ARG 대입", patch: `ARG DB_PASSWORD=${V}` },
  { name: "M1 주석 처리된 대입", patch: `#DB_PASSWORD=${V}` },
  { name: "M1 값 뒤 주석", patch: `DB_PASSWORD=${V} # prod` },
  { name: "M1 CRLF 줄 끝", patch: `+DB_PASSWORD=${V}\r\n+other=1` },
  { name: "M1 정렬 공백 40칸", patch: `+password${" ".repeat(40)}= "${V}"` },
  { name: "M1 Go 대입 :=", patch: `+password := "${V}"` },
  { name: "M1 PHP 화살표", patch: `+"password" => "${V}"` },
  { name: "M1 타입 주석이 있는 대입", patch: `+const password: string = "${V}";` },
  { name: "M1 k8s name 다음 value", patch: `+- name: DB_PASSWORD\n+  value: "${V}"` },
  { name: "M1 HCL variable 안 default", patch: `+variable "db_password" {\n+  default = "${V}"\n+}` },
  { name: "M1 YAML 키 다음 줄 값", patch: `+password:\n+  ${V}` },
  { name: "M1 || 기본값", patch: `+const p = process.env.DB_PASSWORD || "${V}";` },
  { name: "M1 ?? 기본값", patch: `+const p = process.env.DB_PASSWORD ?? "${V}";` },
  { name: "M1 셸 기본값 :-", patch: `+password=\${DB_PASSWORD:-${V}}` },
  { name: "M1 셸 기본값 :", patch: `+\${DB_PASSWORD:${V}}` },
  { name: "M1 XML 태그 값", patch: `+<password>${V}</password>` },
  // M2 판정: 형태별 값
  { name: "M2 $$ 가 든 실제 값(따옴표)", patch: `+password = "Pa$$w0rd2024xyz"` },
  { name: "M2 $$ 가 든 실제 값(따옴표 없음)", patch: `+password=Pa$$w0rd2024xyz` },
  { name: "M2 느낌표 특수문자 값", patch: `+password = "MyTestDb2024!x"` },
  { name: "M2 예시 단어가 단어 일부인 값", patch: `+password = "Latest9Prod2024"` },
  { name: "M2 예시 단어가 단어 일부인 값(examplevalue)", patch: `+token = "examplevalue2024abc"` },
  { name: "M2 대문자·숫자만 긴 값", patch: `+token = "A1B2C3D4E5F6G7H8"` },
  { name: "M2 대문자·숫자만 긴 값(따옴표 없음)", patch: `+password: A1B2C3D4E5F6G7H8` },
  { name: "M2 점 형태 값(따옴표)", patch: `+password = "SG.abc123.def456"` },
  { name: "M2 숫자 없는 긴 혼합 대소문자 값", patch: `+password = "CorrectHorseBatteryStaple"` },
  { name: "M2 다른 종류 따옴표가 든 값", patch: `+password = "ab'${V}"` },
  // M3 형식 규칙
  { name: "M3 npm 토큰", patch: `+//registry.npmjs.org/:_authToken=npm_${ALNUM36}` },
  { name: "M3 npm 토큰 형식(단독)", patch: `+x = "npm_${ALNUM36}"` },
  { name: "M3 _authToken 실제 값", patch: `+_authToken=${V}` },
  { name: "M3 Slack 웹훅 주소", patch: `+https://hooks.slack.com/services/T0FAKE0001/B0FAKE0002/${V}` },
  { name: "M3 base64 개인키 머리", patch: `+data: LS0tLS1CRUdJTi${V}` },
  { name: "M3 dockerconfigjson 실제 값", patch: `+".dockerconfigjson": "${V}${V}"` },
  { name: "M3 auth 실제 값", patch: `+"auth": "${V}"` },
  { name: "M3 GitLab 토큰", patch: `+x = "glpat-${V}Qz7Lm"` },
  { name: "M3 Stripe 실서비스 키", patch: `+x = "sk_live_${V}Qz7"` },
  { name: "M3 Stripe 제한 키", patch: `+x = "rk_live_${V}Qz7"` },
  { name: "M3 Google OAuth 비밀", patch: `+x = "GOCSPX-${V}Qz7Lm3"` },
  { name: "M3 Slack 앱 토큰", patch: `+x = "xapp-1-A0FAKE0001-${V}Qz7"` },
  { name: "M3 Azure 저장소 계정 키", patch: `+AccountKey=${V}Qz7Lm3Vb9Xk==` },
  { name: "M3 접속 URL 사용자 이름 없음", patch: `+url = "https://:${V}@git.example.test/repo.git"` },
  { name: "M3 접속 URL 비밀번호 참조가 아님", patch: `+url = "postgres://user:${V}@db.internal"` },
  // M4 경로
  { name: "M4 .envrc 경로", path: ".envrc", patch: "+x=1" },
  { name: "M4 *.env 경로", path: "config/prod.env", patch: "+x=1" },
  { name: "M4 .npmrc 경로", path: ".npmrc", patch: "+x=1" },
  { name: "M4 .netrc 경로", path: "home/.netrc", patch: "+x=1" },
  { name: "M4 .pgpass 경로", path: ".pgpass", patch: "+x=1" },
  { name: "M4 kubeconfig 접미사 경로", path: "deploy/kubeconfig.yaml", patch: "+x=1" },
  { name: "M4 .kube/config 경로", path: "ops/.kube/config", patch: "+x=1" },
  { name: "M4 .docker/config.json 경로", path: "ci/.docker/config.json", patch: "+x=1" },
  { name: "M4 service-account 경로", path: "k8s/service-account-prod.json", patch: "+x=1" },
  { name: "M4 *.keystore 경로", path: "android/app.keystore", patch: "+x=1" },
  { name: "M4 *.ppk 경로", path: "keys/deploy.ppk", patch: "+x=1" },
  { name: "M4 settings.local.json 경로", path: "tools/settings.local.json", patch: "+x=1" },
  { name: "M4 이름 바꾸기 전 경로(rename from)", path: "notes.md", patch: "diff --git a/.env b/notes.md\nrename from .env\nrename to notes.md\n+x=1" },
  { name: "M4 경로 문자열에 형식 비밀값", path: `docs/${F.ghp}.md`, patch: "+x=1" },
  // m3 보이지 않는 문자
  { name: "m3 보이지 않는 문자가 키 가운데 든 대입", patch: `+pass\u200Bword: "${V}"` },
  // 기존 차단 항목(회귀 방지)
  { name: "기존 개인키 블록", patch: `+${F.pem}` },
  { name: "기존 서비스 토큰 sk-", patch: `+const x = "${F.sk}";` },
  { name: "기존 Authorization 값", patch: `+${F.authHeader}` },
  { name: "기존 자격 증명 URL", patch: `+url=${F.url}` },
  { name: "기존 YAML 비밀번호", patch: `+  password: "${V}"` },
  { name: "기존 JSON api_key", patch: `+  "api_key": "${V}"` },
  { name: "기존 .env 대입", patch: `+DB_PASSWORD=${V}` },
  { name: "기존 properties 대입", patch: `+db.password=${V}` },
  { name: "기존 HCL 대입", patch: `+password = "${V}"` },
  { name: "기존 삭제 줄 토큰", patch: `-const k = "${F.ghp}";` },
  // R2 추가 행(리뷰 지적). 들여쓰기·접두사는 PREFIXES 가 자동으로 더한다.
  { name: "R2 목록 대입(들여쓰기 6칸)", patch: `      - DB_PASSWORD=${V}` },
  { name: "R2 목록 password(들여쓰기 2칸)", patch: `  - password: ${V}` },
  { name: "R2 주석 대입", patch: `# DB_PASSWORD=${V}` },
  { name: "R2 기본값 콜론 V", patch: `  password: \${DB_PASSWORD:${V}}` },
  { name: "R2 기본값 :- V", patch: `  DB_PASSWORD: \${DB_PASSWORD:-${V}}` },
  { name: "R2 dockerconfigjson 따옴표 없음", patch: `  .dockerconfigjson: eyJhdXRocyI6${V}${V}` },
  { name: "R2 base64 비밀번호 = 끝", patch: `password: ${V}=` },
  { name: "R2 base64 비밀번호 == 끝", patch: `password: ${V}==` },
  { name: "R2 한 줄 name·value 형태", patch: `{ name = "DB_PASSWORD", value = "${V}" }` },
  { name: "R2 블록 스칼라 | 다음 줄 V", patch: `  password: |\n    ${V}` },
  { name: "R2 따옴표 붙은 k8s name 다음 value", patch: `- name: "DB_PASSWORD"\n  value: ${V}` },
  { name: "R2 Vault secret_id", patch: `  secret_id: ${V}` },
  { name: "R2 SendGrid 키(SG. 형식)", patch: `SENDGRID_API_KEY=SG.${V}.Qz7Lm3Vb9Xk` },
  { name: "R2 redis 사용자 없는 URL", patch: `redis://:${V}@cache.internal` },
  { name: "R2 URL 비밀번호 pa$$w0rd9", patch: "postgres://app:pa$$w0rd9@db.internal" },
  // R3 추가 차단 행(산문·문서·표·울타리·AWS 키·무작위 값)
  { name: "R3 산문 비밀번호 콜론", path: "docs/guide.md", patch: `+비밀번호: ${V}` },
  { name: "R3 산문 password is", path: "docs/guide.md", patch: `+The password is ${V} for the tenant.` },
  { name: "R3 산문 백틱 값", path: "docs/guide.md", patch: "+Set the token to `" + V + "` in the console." },
  { name: "R3 표 셀 값", path: "docs/guide.md", patch: `+| DB_PASSWORD | ${V} |` },
  { name: "R3 표 셀 한글 키", path: "docs/guide.md", patch: `+| 비밀번호 | ${V} |` },
  { name: "R3 울타리 안 대입", path: "docs/guide.md", patch: "+```\n+DB_PASSWORD=" + V + "\n+```" },
  { name: "R3 AWS 시크릿 키 yaml", patch: "+aws_secret_access_key: wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
  { name: "R3 AWS 시크릿 키 산문", path: "docs/guide.md", patch: "+The AWS secret key is wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY here." },
  { name: "R3 AWS 시크릿 키 코드", path: "src/a.kt", patch: '+val awsSecret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"' },
  { name: "R3 소문자·숫자 무작위 값", patch: "+password: k3j9x2m7q4w8z1" },
  { name: "R3 하이픈 무작위 값", patch: "+token: x7Kq-9mPz-2LvB" },
  // R4 추가 차단 행(HCL·여러 줄·# 키·짧은 영숫자 무작위 값)
  { name: "R4 tf 따옴표 password", path: "infra/main.tf", patch: `+  password = "${V}"` },
  { name: "R4 tf heredoc 안 대입", path: "infra/main.tf", patch: "+data = <<EOF\n+DB_PASSWORD=" + V + "\n+EOF" },
  { name: "R4 코드 다음 줄 값", path: "src/a.kt", patch: '+val password =\n+    "' + V + '"' },
  { name: "R4 소문자 숫자 무작위 하이픈 4덩이", patch: "+token: x7kq-9mpz-2lvb-4tzn" },
  { name: "R4 # 이 든 무작위 비밀번호", patch: "+password: Qz7#Lm3Vb9Xk2" },
  // R5 추가 차단 행(UUID 값·HCL 이름/값 쌍·따옴표 시작 이름·블록 스칼라·JSON 여러 줄·강조 산문·공백 긴 줄)
  { name: "R5 UUID 값 token 이름", patch: "+token: 3f2a1b9c-7d4e-4f10-8a2b-9c0d1e2f3a4b" },
  { name: "R5 UUID client_secret", patch: "+client_secret = 3f2a1b9c-7d4e-4f10-8a2b-9c0d1e2f3a4b" },
  { name: "R5 UUID SERVER_TOKEN", patch: "+MYAPP_SERVER_TOKEN=3f2a1b9c-7d4e-4f10-8a2b-9c0d1e2f3a4b" },
  { name: "R5 UUID HEROKU_API_KEY", patch: "+HEROKU_API_KEY=3f2a1b9c-7d4e-4f10-8a2b-9c0d1e2f3a4b" },
  { name: "R5 UUID Vault secret_id", patch: "+  secret_id: 3f2a1b9c-7d4e-4f10-8a2b-9c0d1e2f3a4b" },
  { name: "R5 tf variable default", path: "infra/variables.tf", patch: '+variable "db_password" {\n+  default = "' + V + '"\n+}' },
  { name: "R5 tf name 다음 value", path: "infra/ecs.tf", patch: '+  name = "DB_PASSWORD"\n+  value = "' + V + '"' },
  { name: "R5 kt 따옴표 안 시작 이름", path: "src/Config.kt", patch: '+@Value("${db.password:' + V + '}")' },
  { name: "R5 kt URL 쿼리 password", path: "src/Client.kt", patch: '+val u = "https://x.test/login?user=a&password=' + V + '"' },
  { name: "R5 yml 블록 스칼라 -", path: "deploy/app.yml", patch: "+  password: |-\n+    " + V },
  { name: "R5 yml 블록 스칼라 >-", path: "deploy/app.yml", patch: "+  Password: >-\n+    " + V },
  { name: "R5 md 강조 Password", path: "docs/guide.md", patch: "+**Password:** " + V },
  { name: "R5 json 여러 줄 name value", path: "config/app.json", patch: '+  "name": "DB_PASSWORD",\n+  "value": "' + V + '"' },
  // R7 추가 차단 행(g3: md 에서 이름과 = 사이 공백 30칸, h2는 통과 행으로 둔다)
  { name: "R7 md 이름과 = 사이 공백 30칸", path: "docs/guide.md", patch: "+password" + " ".repeat(30) + "= " + V },
  // h2: password: | 다음 줄의 = 로 끝난 base64 는 값이다(키로 오인해 버리면 안 된다)
  { name: "R7 블록 스칼라 다음 base64 패딩 값", patch: "+  password: |\n+    Qz7Lm3Vb9Xk2Hd5Pabcd=" },
  // R8 두 대기 겹침(한 칸이 다른 칸을 막지 않는다)
  { name: "R8 name 살아 있고 password: 다음 줄 값", path: "deploy/app.yml", patch: "- name: DB_PASSWORD\n  password:\n    " + V },
  { name: "R8 password: 다음 줄 값 뒤 name 값", path: "deploy/app.yml", patch: "password:\n  - name: DB_PASSWORD\n    value: " + V },
  // R6 추가 차단 행(variable 블록 전체, k8s 주석 끼움, coalesce 식 다음 줄)
  { name: "R6 tf variable 표준 순서", path: "infra/variables.tf", patch: 'variable "db_password" {\n  description = "The database password"\n  type        = string\n  default     = "' + V + '"\n}' },
  { name: "R6 tf variable sensitive·validation 뒤 default", path: "infra/variables.tf", patch: 'variable "db_password" {\n  sensitive = true\n  validation {\n    condition     = length(var.db_password) > 8\n    error_message = "too short"\n  }\n  default = "' + V + '"\n}' },
  { name: "R6 tf variable description 이름 포함", path: "infra/variables.tf", patch: 'variable "api_token" {\n  description = "Token for the billing API"\n  default = "' + V + '"\n}' },
  { name: "R6 tf variable default 뒤 description", path: "infra/variables.tf", patch: 'variable "db_password" {\n  default = "' + V + '"\n  description = "x"\n}' },
  { name: "R6 yml k8s 이름 주석 뒤 value", path: "deploy/app.yml", patch: "- name: DB_PASSWORD\n  # rotated monthly\n  value: " + V },
  { name: "R6 tf coalesce 식 다음 줄 값", path: "infra/main.tf", patch: 'password = coalesce(\n  "' + V + '"\n)' },
];

// 코드 파일 규칙(따옴표 안 값만). path 를 따로 준다.
const CODE_BLOCK_ROWS = [
  { name: "코드 파일 따옴표 대입", path: "src/a.kt", patch: `+val password = "${V}"` },
  { name: "코드 파일 주석 줄의 설정형 대입", path: "src/a.kt", patch: `+// DB_PASSWORD=${V}` },
];

// 직접 만든 흔한 형태 10개(차단 표 밖). 결과는 따로 보고한다.
const SELF_ROWS = [
  { name: "자가1 CI 환경 변수 GITHUB_TOKEN", patch: `GITHUB_TOKEN: ${V}` },
  { name: "자가2 ini client_secret", patch: `client_secret = "${V}"` },
  { name: "자가3 XML apiKey 태그", patch: `<apiKey>${V}</apiKey>` },
  { name: "자가4 JSON camelCase accessToken", patch: `"accessToken": "${V}"` },
  { name: "자가5 연결 문자열 Password=", patch: `Server=db;Password=${V};` },
  { name: "자가6 helm values secret:", patch: `secret: ${V}` },
  { name: "자가7 CLI 플래그 --password=", patch: `  --password=${V}` },
  { name: "자가8 셸 export SECRET_KEY", patch: `export SECRET_KEY=${V}` },
  { name: "자가9 YAML 작은따옴표 apiKey", patch: `apiKey: '${V}'` },
  { name: "자가10 tfvars 스타일 token =", patch: `token = ${V}` },
];

const TEXT_BLOCK_ROWS = [
  { name: "목적 본문의 형식 비밀값", texts: [{ label: "PR 본문", text: `설명\n${F.sk}` }] },
  { name: "목적 제목의 비밀번호 할당", texts: [{ label: "PR 제목", text: `password: ${V}` }] },
];

  // 알려진 새 차단(의도된 엄격 판정): 숫자와 글자가 섞인 조각(2aby)은 평범한 단어가 아니므로 정규식 인자 면제가 없으므로 원문 그대로 판정한다.
  assert.equal(checkOutbound({ files: [{ path: "src/lib/p.js", patch: String.raw`+const r = new RegExp("password_hash=\$2[aby]\$\d+");` }], texts: [] }).ok, false, "알려진 새 차단 행");
  // 알려진 새 차단(의도된 엄격 판정): 문자 클래스 안의 낱글자(@$!%*?&)가 조각 이어 붙이기에 들어가 비밀값 모양이 된다. (4) 기준은 조정하지 않는다.
  assert.equal(checkOutbound({ files: [{ path: "src/main/Pattern.kt", patch: String.raw`+val p = Regex("password_policy=^(?=.*[a-z])(?=.*\d)[A-Za-z\d@$!%*?&]{8,}$");` }], texts: [] }).ok, false, "알려진 새 차단 행 2");
const PASS_ROWS = [
  { name: "m1 임의 참조 점 경로(대괄호)", patch: "+password = random_password.db[0].result" },
  { name: "m1 Terraform 변수 참조", patch: "+password = var.db_password" },
  { name: "m1 Terraform data 참조", patch: "+password = data.x.y.secret_string" },
  { name: "m1 secretName 키(Name 접미사)", patch: "+secretName: platform-tls-2024" },
  { name: "m1 ARN 키(_ARN 접미사)", patch: "+SECRET_ARN: arn:aws:secretsmanager:us-east-1:123456789012:secret:db-2024" },
  { name: "m1 URL 키(_url 접미사)", patch: '+token_url: "https://auth.example.test/token?v=2024"' },
  { name: "m1 secretKeyRef 의 key 값", patch: "+secretKeyRef:\n+  name: platform-secrets\n+  key: db-password-2024" },
  { name: "m1 secrets 참조", patch: "+token = secrets.X" },
  { name: "m1 숫자만 있는 tokenCount", patch: "+tokenCount: 4096" },
  { name: "m1 타입 선언 token", patch: "+token: string;" },
  { name: "m1 함수 호출", patch: "+const t = getToken(req);" },
  { name: "m1 SHA 다이제스트(키에 sha 포함)", patch: `+token_sha256: "${["9f86d081884c7d659a2feaa0c55ad015", "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join("")}"` },
  { name: "m1 sha256 다이제스트 키", patch: `+sha256: ${["9f86d081884c7d659a2feaa0c55ad015", "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join("")}` },
  { name: "m1 id-token 권한 값", patch: "+permissions:\n+  id-token: write" },
  { name: "m1 password_file 키(_file 접미사)", patch: "+password_file: /run/secrets/db_2024" },
  { name: "m1 secrets 표현식", patch: "+password: ${{ secrets.DB_PASSWORD }}" },
  { name: "m1 빈 값", patch: '+password: ""' },
  { name: "m1 placeholder 꺾쇠", patch: "+password: <placeholder-value-123>" },
  { name: "m1 예시 단어(구분자로 나뉜 단어)", patch: "+API_KEY=example-key-123456" },
  { name: "m1 예시 단어 your", patch: '+token: "your-token-here-12"' },
  { name: "m1 예시 문장(공백 포함)", patch: '+password: "Enter your password here"' },
  { name: "m1 셸 참조 $VAR", patch: "+password: $DB_PASSWORD" },
  { name: "m1 따옴표 안 셸 참조", patch: '+password: "${DB_PASSWORD}"' },
  { name: "m1 HCL 참조 %…%", patch: "+token: %TOKEN%" },
  { name: "m1 템플릿 참조 {{…}}", patch: "+token: {{ .Values.token }}" },
  { name: "m1 환경 변수 이름형(밑줄 있음, 따옴표 없음)", patch: "+password: DB_PASSWORD_2024" },
  { name: "m1 환경 변수 참조 process.env", patch: "+password = process.env.DB_PASSWORD" },
  { name: "m1 ENV 키만 있고 값 없음", patch: "+ENV DB_PASSWORD" },
  { name: "m1 공개 인증서 블록", patch: `+-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUA${V}\n-----END CERTIFICATE-----` },
  { name: "m1 sk- 가 단어 중간에 든 식별자", patch: "+const label = 'risk-management-tool-2024abc';" },
  // R2 추가 통과 행
  { name: "R2 빈 기본값 ${VAR:-}", patch: '+password: "${DB_PASSWORD:-}"' },
  { name: "R2 필수 표시 ${VAR:?…}", patch: '+password: "${DB_PASSWORD:?required}"' },
  { name: "R2 kt 함수 호출(코드 파일)", path: "src/a.kt", patch: "+val token = jwtService.issueAccessToken2(user1)" },
  { name: "R2 kt 길이 비교(코드 파일)", path: "src/a.kt", patch: "+if (token.length > 4096)" },
  { name: "R2 타입 String", patch: "+password: String" },
  { name: "R2 secrets 상속", patch: "+secrets: inherit" },
  { name: "R2 runs-on 줄", patch: "+runs-on: ubuntu-latest" },
  { name: "R2 AWS 시크릿 참조 점 경로", patch: "+password = aws_secretsmanager_secret_version.db_v2.secret_string" },
  // R3 추가 통과 행(가짜 이름)
  { name: "R3 경로 모양 값", patch: "+token: services/dev-identity-e2e/probe-lib" },
  { name: "R3 단어열 이름 값", patch: "+secretName: platform-tls-2024" },
  { name: "R3 이슈 키 값", patch: "+token: RPL-541" },
  { name: "R3 버전 값", patch: "+token: 2.10.4-rc1" },
  { name: "R3 대문자 상수 이름 값", patch: "+password = DB_CONNECTION_POOL_SIZE_2" },
  { name: "R3 산문 키워드 뒤 단어", path: "docs/guide.md", patch: "+The token refresh flow is documented here." },
  { name: "R3 산문 설명 문장", path: "docs/guide.md", patch: "+Set the password in the settings page first." },
  { name: "R3 시험 코드 예시 단어", path: "src/test/a.test.ts", patch: '+const password = "example-password-2024";' },
  { name: "R3 시험 코드 경로 식별자", path: "src/test/a.test.ts", patch: '+const token = "tests/fixtures/dev-identity-e2e";' },
  { name: "R3 다이제스트 참조", patch: "+token: ghcr.io/org/app@9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" },
  // R4 추가 통과 행
  { name: "R4 tf 참조 식", path: "infra/main.tf", patch: "+  password = var.db_password" },
  // R8 두 대기 겹침 통과 행(값이 참조라 실제 값이 아님)
  { name: "R8 겹침 통과: name 살아 있고 password: 참조 값", path: "deploy/app.yml", patch: "- name: DB_PASSWORD\n  password:\n    ${DB_PASSWORD:-}" },
  { name: "R8 겹침 통과: password: 참조 뒤 name", path: "deploy/app.yml", patch: "password:\n  $DB_PASSWORD\n- name: DB_NAME" },
  // R8 머리글 판정 통과 행(머리글은 설정 파일 모드, 참조·식은 제외)
  { name: "R8 tf 머리글 resource 와 참조", path: "infra/main.tf", patch: "@@ -1,2 +1,2 @@ resource \"aws_secretsmanager_secret\" \"db_password_2024\" {\n  password = var.db_password" },
  { name: "R8 kt 머리글 함수 선언", path: "src/a.kt", patch: "@@ -1,2 +1,2 @@ fun issueToken2(userId: Long): String {\n+val x = 1" },
  // R6 추가 통과 행
  { name: "R6 tf default null", path: "infra/variables.tf", patch: 'variable "db_password" {\n  default = null\n}' },
  { name: "R6 tf default 빈 문자열", path: "infra/variables.tf", patch: 'variable "db_password" {\n  default = ""\n}' },
  { name: "R6 tf 다음 variable 일반 default", path: "infra/variables.tf", patch: 'variable "db_password" {\n  description = "x"\n}\nvariable "region" {\n  default = "ap-northeast-2"\n}' },
  { name: "R4 tf 삼항·비교 식", path: "infra/main.tf", patch: '+  token = var.enabled ? aws_ssm.x[0].value : "none-set-2024"' },
  { name: "R4 코드 대입 다음 줄 참조", path: "src/a.kt", patch: "+val password =\n+    jwtService.issueAccessToken2(user1)" },
  { name: "R4 # 키 이름 단어열", patch: "+token: USER#123" },
  { name: "R4 # 키 이름 소문자 단어열", patch: "+token: TENANT#abc" },
  { name: "R4 짧은 영숫자 단어 하나", patch: "+token: dev-db1-main" },
];

const TEXT_PASS_ROWS = [
  { name: "목적 본문의 일반 설명", texts: [{ label: "PR 본문", text: "비밀번호 재설정 흐름을 고침. token: string 타입 정리." }] },
];

// 행을 실행한다. 경로·텍스트를 주지 않으면 기본 설정 파일 경로와 빈 목적을 쓴다.
// 여러 줄·HCL·코드 형태의 차단 행은 기본 설정 파일이 아니라 그 형식의 실제 파일 경로로 돌린다.
const FORMAT_ROW = /여러 줄|다음 줄|블록|HCL|코드|k8s|\|\||\?\?|R5 /;
const realPathFor = (row) => {
  const p = row.patch ?? "";
  if (/variable "|default\s*=|name\s*=\s*"|resource "/.test(p)) return "infra/variables.tf";
  if (/@Value|val password|val token|\bval \w+ =/.test(p)) return "src/a.kt";
  if (/process\.env|\bconst /.test(p)) return "src/a.ts";
  if (/"name"\s*:/.test(p)) return "config/app.json";
  return "deploy/app.yml";
};
const needsRealPath = (row) => row.path === undefined && (String(row.patch ?? "").includes("\n") || FORMAT_ROW.test(row.name));
const rowResult = (row, patchOverride, pathOverride) =>
  checkOutbound({
    files: [{ path: row.path ?? pathOverride ?? "config/app.yaml", patch: patchOverride ?? row.patch ?? "+x = 1" }],
    texts: row.texts ?? [],
  });

// 들여쓰기·접두사 조합: 행의 각 줄 앞의 diff 접두사(+)를 떼고, 조합 접두사를 모든 줄에 붙인다.
const variantsOf = (row, combos) => {
  // 목록·주석·표 형태만 접두사 조합을 만든다. 본문 줄 대신 diff 헤더로 된 행은 헤더 형식이 바뀌므로 단일로 둔다.
  if (!combos || row.texts !== undefined || row.patch === undefined || row.patch.startsWith("diff --git")) return [{ label: row.name, patch: row.patch }];
  const base = row.patch.split("\n").map((l) => l.replace(/^\+/, ""));
  return PREFIXES.map((p) => ({ label: `${row.name} [접두사 "${p}"]`, patch: base.map((l) => p + l).join("\n") }));
};

let failures = 0;
let missedBlock = 0;
let falseBlock = 0;
const missedNames = [];
const falseNames = [];
function table(title, rows, expectBlock) {
  let total = 0;
  for (const row of rows) {
    for (const v of variantsOf(row, expectBlock)) {
      total += 1;
      const r = rowResult(row, v.patch, expectBlock && needsRealPath(row) ? realPathFor(row) : undefined);
      const ok = expectBlock ? r.ok === false : r.ok === true;
      if (!ok) {
        failures += 1;
        if (expectBlock) {
          missedBlock += 1;
          missedNames.push(v.label);
        } else {
          falseBlock += 1;
          falseNames.push(v.label);
        }
      }
    }
  }
  console.log(`${title}: 행 ${rows.length}개, 조합 포함 ${total}건`);
}

table("차단 표", [...BLOCK_ROWS, ...CODE_BLOCK_ROWS, ...TEXT_BLOCK_ROWS.map((r) => ({ ...r, patch: "+x = 1" }))], true);
table("통과 표", [...PASS_ROWS, ...TEXT_PASS_ROWS.map((r) => ({ ...r, patch: "+x = 1" }))], false);
table("자가 생성 형태 표", SELF_ROWS, true);
console.log(`놓친 차단 ${missedBlock}건${missedNames.length ? `: ${missedNames.join(" | ")}` : ""}`);
console.log(`오탐 차단 ${falseBlock}건${falseNames.length ? `: ${falseNames.join(" | ")}` : ""}`);

// ---- 생성 시험: 차단·통과 행을 실제 git diff 모양으로 만들어 돌린다(표가 아니라 생성). ----
// 모양: 새 파일 전체 추가, 임시값→V 수정(옛 값 changeme·""·null), V 삭제, V가 문맥 줄에만 있음.
// diff 헤더로만 된 행(rename from)은 본문 줄 모양이 없어 생성 대상이 아니다(헤더 판정은 별도 행으로 시험한다).
const genRows = [...BLOCK_ROWS, ...CODE_BLOCK_ROWS].filter((r) => r.texts === undefined && r.patch !== undefined && !r.patch.startsWith("diff --git"));
const genPass = PASS_ROWS.filter((r) => r.texts === undefined && r.patch !== undefined);
const genPathOf = (row) => row.path ?? (needsRealPath(row) ? realPathFor(row) : "config/app.yaml");
const genBaseLines = (row) => String(row.patch).split("\n").map((l) => l.replace(/^[+-]/, ""));
const genDiff = (path, tags, lines) =>
  ["diff --git a/" + path + " b/" + path, "index 1111111..2222222 100644", "--- a/" + path, "+++ b/" + path, "@@ -1," + lines.length + " +1," + lines.length + " @@"]
    .concat(lines.map((l, i) => tags[i] + l))
    .join("\n");
const genShapes = (row, expectBlock) => {
  const path = genPathOf(row);
  const lines = genBaseLines(row);
  const k = lines.findIndex((l) => l.includes(V));
  const out = [];
  out.push({ shape: "새 파일 전체 추가", patch: ["diff --git a/" + path + " b/" + path, "new file mode 100644", "--- /dev/null", "+++ b/" + path, "@@ -0,0 +1," + lines.length + " @@"].concat(lines.map((l) => "+" + l)).join("\n") });
  out.push({ shape: "V가 문맥 줄에만 있음", patch: genDiff(path, lines.map(() => " "), lines) });
  if (k >= 0 && expectBlock) {
    // H1 모양: 머리글(@@ 뒤 텍스트)에만 V, 그리고 머리글에 variable/name 줄을 두고 값은 hunk 안에 둔다.
    const head = "@@ -40,2 +40,2 @@ " + lines[k].trim();
    // 머리글에 넣을 줄에 비밀값 이름이 없으면 이 모양은 만들지 않는다(이름이 patch 어디에도 없어 g2 와 같은 한계).
    // 이름이 있는데 놓치면 제외하지 않고 실패로 드러낸다.
    if (!TEST_NAME.test(lines[k])) headerNoName.push(row.name);
    if (TEST_NAME.test(lines[k])) {
      out.push({ shape: "머리글에만 V", patch: ["diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ b/" + path, head, " x = 1"].join("\n") });
    }
    out.push({ shape: "머리글 variable·name, 값은 hunk 안", patch: ["diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ b/" + path, "@@ -40,21 +40,21 @@ variable \"db_password\" {", ...lines.map((l) => " " + l)].join("\n") });
  }
  if (k < 0) return { path, out, reason: "V 없는 행: 삭제·교체 모양 없음" };
  out.push({ shape: "V 삭제", patch: genDiff(path, lines.map((_, i) => (i === k ? "-" : " ")), lines) });
  if (expectBlock) {
    for (const old of ["changeme", "", "null"]) {
      const oldLine = lines[k].split(V).join(old);
      const body = [];
      for (let i = 0; i < lines.length; i++) {
        if (i === k) body.push(["-", oldLine], ["+", lines[k]]);
        else body.push([" ", lines[i]]);
      }
      out.push({
        shape: "임시값(" + (old === "" ? "빈 문자열" : old) + ")→V 수정",
        patch: ["diff --git a/" + path + " b/" + path, "index 1111111..2222222 100644", "--- a/" + path, "+++ b/" + path, "@@ -1," + lines.length + " +1," + (lines.length + 1) + " @@"]
          .concat(body.map(([t, l]) => t + l))
          .join("\n"),
      });
    }
  }
  return { path, out, reason: null };
};
// 시험 쪽 비밀값 이름 목록(검사 모듈의 목록과 같은 단어). 모듈은 내보내지 않으므로 시험에서 따로 둔다.
const TEST_NAME = /password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|비밀번호/i;
const genMiss = [];
// 머리글에만 V 모양 제외 건수는 단언한다(조용히 늘지 않게). 제외 조건: 머리글에 넣을 줄에 비밀값 이름이 없음.
const headerNoName = [];
const HEADER_EXCLUDED_EXPECTED = 41; // 머리글에 넣을 줄에 비밀값 이름이 없는 행 수(39 + R8 겹침 행 2개, 같은 조건)
let genTotal = 0;
let genSkipped = [];
for (const row of genRows) {
  const g = genShapes(row, true);
  if (g.reason) genSkipped.push(row.name + " (" + g.reason + ")");
  for (const s of g.out) {
    genTotal += 1;
    const r = checkOutbound({ files: [{ path: g.path, patch: s.patch }], texts: [] });
    if (r.ok !== false) genMiss.push(row.name + " | " + s.shape);
  }
}
let genFalse = [];
let genPassTotal = 0;
for (const row of genPass) {
  const g = genShapes(row, false);
  for (const s of g.out) {
    genPassTotal += 1;
    const r = checkOutbound({ files: [{ path: g.path, patch: s.patch }], texts: [] });
    if (r.ok !== true) genFalse.push(row.name + " | " + s.shape);
  }
}
console.log(`생성 차단 시험: ${genTotal}건, 놓침 ${genMiss.length}건${genMiss.length ? ": " + [...new Set(genMiss)].slice(0, 30).join(" / ") : ""}`);
// 줄 위치 시험(설정 파일 경로: .tf 는 따옴표 안 값만 보므로 따옴표 없는 DB_PASSWORD=V 는 시험 대상이 아니다): 패치의 임의 한 줄을 DB_PASSWORD=V 로 바꿔도 막혀야 한다(헤더·문맥·추가·삭제·\ 줄·hunk 여러 개·파일 끝).
const posBase = ["diff --git a/config/x.env b/config/x.env", "index 1111111..2222222 100644", "--- a/config/x.env", "+++ b/config/x.env", "@@ -1,3 +1,3 @@ header", " ctx one", "-old line", "+new line", "\\ No newline at end of file", "@@ -10,2 +10,2 @@ second", " ctx two", "+added"];
let posTotal = 0;
const posMiss = [];
// 두 경로: config 는 따옴표 없는 DB_PASSWORD=V, .tf 는 따옴표로 감싼 password = "V"(.tf 는 따옴표 안 값만 판정한다)
for (const [pathX, valueLine] of [["config/x.env", "DB_PASSWORD=" + V], ["infra/x.tf", 'password = "' + V + '"']]) {
  const base = posBase.map((l) => l.split("config/x.env").join(pathX));
  for (let i = 0; i < base.length; i++) {
    for (const repl of [valueLine, "+" + valueLine, " " + valueLine, "-" + valueLine]) {
      const lines = base.slice();
      lines[i] = repl;
      posTotal += 1;
      if (checkOutbound({ files: [{ path: pathX, patch: lines.join("\n") }], texts: [] }).ok !== false) posMiss.push(pathX + ":" + i + ":" + repl.slice(0, 1));
    }
  }
  const endAdd = [...base, valueLine];
  posTotal += 1;
  if (checkOutbound({ files: [{ path: pathX, patch: endAdd.join("\n") }], texts: [] }).ok !== false) posMiss.push(pathX + ":file-end");
}
console.log(`줄 위치 차단 시험: ${posTotal}건, 놓침 ${posMiss.length}건${posMiss.length ? ": " + posMiss.join(" ") : ""}`);
failures += posMiss.length;
console.log(`생성 통과 시험: ${genPassTotal}건,오탐 ${genFalse.length}건${genFalse.length ? ": " + genFalse.slice(0, 10).join(" / ") : ""}`);
if (genSkipped.length) console.log(`생성 제외(이유 명시): ${genSkipped.length}행 — ${[...new Set(genSkipped.map((s) => s.split(" (")[1]))].join(", ")}`);
failures += genMiss.length + genFalse.length;
console.log(`머리글에만 V 제외(이름 없는 줄): ${headerNoName.length}건 (기대 ${HEADER_EXCLUDED_EXPECTED}건)`);
if (headerNoName.length !== HEADER_EXCLUDED_EXPECTED) failures += 1;

// ---- 대표 판정: 기존 계약(판정 불가·사유·목적·CI 0회) ----
let checks = 0;
async function check(name, fn) {
  try {
    await fn();
    checks += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

await check("(다) 비공개 자료 경로(기존): 내용과 무관하게 막는다", () => {
  for (const path of [".env", "config/.env.production", "certs/server.pem", "certs/server.key", "certs/a.p12", "certs/a.pfx", "certs/a.jks", "infra/prod.tfvars", "infra/terraform.tfstate.backup", "profiles/local/settings.json", "config/credentials.json", "home/id_rsa"]) {
    const r = checkOutbound({ files: [{ path, patch: "+x = 1" }], texts: [] });
    assert.equal(r.ok, false, path);
    assert.equal(r.kind, "비공개 자료 파일");
  }
});
await check(".env.example·.env.sample·.env.template 은 경로만 허용, 내용은 검사", () => {
  for (const path of [".env.example", ".env.sample", ".env.template"]) {
    assert.deepEqual(checkOutbound({ files: [{ path, patch: "+DB_PASSWORD=changeme" }], texts: [] }), { ok: true }, path);
    assert.equal(checkOutbound({ files: [{ path, patch: `+DB_PASSWORD=${V}` }], texts: [] }).ok, false, path);
  }
});
await check("비슷한 이름의 일반 파일은 막지 않는다", () => {
  assert.deepEqual(checkOutbound({ files: [{ path: "src/token-utils.mjs", patch: "+export const a = 1;" }], texts: [] }), { ok: true });
  assert.deepEqual(checkOutbound({ files: [{ path: "docs/credentials-guide.md", patch: "+# guide" }], texts: [] }), { ok: true });
});
await check("판정 불가: 입력 형식이 이상하면 ok:false, kind 판정 불가", () => {
  const bad = [undefined, null, {}, { files: "x", texts: [] }, { files: [], texts: undefined }, { files: [{ path: "a.mjs" }], texts: [] }, { files: [{ path: 3, patch: "+x" }], texts: [] }, { files: [], texts: [{ label: "PR 제목" }] }, { files: [], texts: [null] }];
  for (const input of bad) {
    const r = checkOutbound(input);
    assert.equal(r.ok, false);
    assert.equal(r.kind, "판정 불가");
  }
});
await check("판정 불가: 검사 중 예외(getter 가 던짐)도 ok:false", () => {
  const evil = {};
  Object.defineProperty(evil, "path", { get() { throw new Error("boom"); }, enumerable: true });
  const r = checkOutbound({ files: [evil], texts: [] });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "판정 불가");
});
await check("빈 입력은 통과한다", () => {
  assert.deepEqual(checkOutbound({ files: [], texts: [] }), { ok: true });
});
await check("사유 문구: 값·길이·줄 내용이 없고 경로가 정리된다", () => {
  const dirty = `path\u0007${F.sk}/x`;
  const r = checkOutbound({ files: [{ path: dirty, patch: `+${F.sk}` }], texts: [] });
  const reason = outboundReason(r);
  assert.ok(reason.startsWith("외부 전송 차단: 서비스 토큰·키 의심("), reason);
  assert.ok(!reason.includes(V) && !reason.includes(F.sk), "사유에 값이 나왔다");
  assert.ok(!/[\u0000-\u001F]/.test(reason), "제어 문자가 남았다");
});

const HEAD = "a".repeat(40);
const baseReq = (over = {}) => ({ pr: 541, headSha: HEAD, files: [{ path: "src/a.mjs", patch: "+x = 1" }], model: "review-model-fake", effort: "high", maxInputBytes: 100000, maxTokens: 2000, ...over });

await check("buildReviewRequest: 패치의 비밀값이면 blocked, 사유에 값이 없다", () => {
  const r = buildReviewRequest(baseReq({ files: [{ path: "src/a.mjs", patch: `+k = "${F.ghp}"` }] }));
  assert.equal(r.blocked, true);
  assert.ok(r.reason.startsWith("외부 전송 차단"), r.reason);
  assert.ok(!r.reason.includes(F.ghp));
  assert.notEqual(r.overLimit, true);
});
await check("buildReviewRequest: 목적(제목·본문)의 비밀값이면 blocked", () => {
  const r = buildReviewRequest(baseReq({ purpose: { title: "제목", body: `본문 ${F.aws}`, truncated: false } }));
  assert.equal(r.blocked, true);
  assert.ok(!r.reason.includes(F.aws));
});
await check("buildReviewRequest: 안전한 입력은 요청을 만든다", () => {
  const r = buildReviewRequest(baseReq({ purpose: { title: "제목", body: "본문", truncated: false } }));
  assert.equal(r.blocked, false);
  assert.ok(r.request.messages[0].content.includes("제목"));
});
await check("CI: 막힌 요청은 인증 교환과 Messages 호출 0회로 끝난다", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    throw new Error("호출되면 안 됨");
  };
  const patch = `+const k = "${F.sk}";`;
  const git = (args) => (args.includes("--name-only") ? "src/a.mjs\0" : args.includes("merge-base") ? "" : patch);
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "REQ-FAKE-0001",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_FAKE",
    ANTHROPIC_ORGANIZATION_ID: "org-FAKE",
    AI_REVIEW_MODEL: "claude-test-model",
  };
  const r = await runAutoReviewCi({ repo: "ranikun-labs/oh-my-ai", pr: 541, headSha: HEAD, baseSha: "b".repeat(40), env, fetchImpl, git });
  assert.equal(calls.filter((c) => c.url === API_URL || c.url === OAUTH_URL).length, 0);
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
  assert.ok(String(r.reason).startsWith("외부 전송 차단"), String(r.reason));
  assert.ok(!JSON.stringify(r).includes(F.sk));
});

// ---- 큰 입력: 정상 종료(200KB 한 줄·여러 줄·같은 키워드 반복) ----
await check("큰 입력: 200KB 한 줄·여러 줄·같은 키워드 반복에도 정상 종료", () => {
  const big = [
    "token".repeat(40000),
    "a".repeat(200000),
    "x://".repeat(50000),
    "authorization:".repeat(15000),
    "password=" + "b".repeat(190000),
    ("password = \"" + V + "\"\n").repeat(3000),
    "password\n".repeat(30000),
    "token: ".repeat(30000),
    "password: |\n".repeat(20000),
    "- name: \"DB_PASSWORD\"\n  value: x\n".repeat(8000),
  ];
  for (const text of big) {
    const r = checkOutbound({ files: [{ path: "config/big.yaml", patch: text }], texts: [] });
    assert.equal(typeof r.ok, "boolean");
  }
  assert.equal(checkOutbound({ files: [{ path: "config/big.yaml", patch: "a".repeat(200000) }], texts: [] }).ok, true);
  // 공백만 긴 한 줄(.md)과 여러 줄 대기 입력도 정상 종료해야 한다.
  const spaces = checkOutbound({ files: [{ path: "docs/big.md", patch: "+" + " ".repeat(200000) + "x" }], texts: [] });
  assert.equal(typeof spaces.ok, "boolean");
  const spacesName = checkOutbound({ files: [{ path: "docs/big.md", patch: "+password" + " ".repeat(200000) + "x" }], texts: [] });
  assert.equal(typeof spacesName.ok, "boolean");
  const spacesYaml = checkOutbound({ files: [{ path: "config/big.yaml", patch: "+ " + " ".repeat(200000) + "password:" }], texts: [] });
  assert.equal(typeof spacesYaml.ok, "boolean");
});

// RPL-541 범위 확대 4번: 정규식 정의 인자(특수 문자 2종 이상만 제외)와 base64 == 값(h2)
{
  const SV = "Qz7Lm3" + "Vb9Xk2" + "Hd5Pqw"; // 형태만 맞는 가짜 값(조각 이어 붙임)
  const PY = "src/lib/pattern.py";
  const KT = "src/main/Pattern.kt";
  const rows = [
    // 차단: 정규식 함수 안의 평범한 비밀값(특수 문자 0종)
    { block: true, name: "정규식 함수 안 평범한 비밀값(re.compile)", path: PY, patch: `+re.compile("password=${SV}")` },
    { block: true, name: "정규식 함수 안 평범한 비밀값(new RegExp)", path: "src/lib/p.js", patch: `+const r = new RegExp("token=${SV}");` },
    { block: true, name: "정규식 함수 안 평범한 비밀값(Pattern.compile)", path: KT, patch: `+val p = Pattern.compile("secret=${SV}")` },
    // 차단: 특수 문자가 1종뿐(반쪽 정규식은 예외 아님)
    { block: true, name: "특수 문자 1종(\\)만 있는 정규식 인자", path: PY, patch: String.raw`+re.compile("password=${SV}\d")` },
    // 통과: 특수 문자 2종 이상인 정규식 정의
    { block: false, name: "특수 문자 2종 이상 new RegExp 인자", path: "src/lib/p.js", patch: String.raw`+const r = new RegExp("token=(abc)?[a-z]+");` },
    // h2: password: | 다음 줄이 == 로 끝나는 값은 값이다
    { block: true, name: "h2 블록 스칼라 다음 == 패딩 값", path: "config/app.yaml", patch: `+  password: |\n+    ${SV}abcd==` },
  ];
  for (const row of rows) {
    const r = checkOutbound({ files: [{ path: row.path, patch: row.patch }], texts: [] });
    if (row.block) assert.equal(r.ok, false, row.name);
    else assert.deepEqual(r, { ok: true }, row.name);
  }
}

// RPL-541 외부 검수 #921 MAJOR: 정규식 인자 면제는 없다. 인자 안의 실제 비밀값도 원문 그대로 판정한다.
// 정규식 문법이 확실한 부분만 떼고 남은 글자를 비밀값 판정에 넣는다. 차단 표는 놓치면 실패, 통과 표는 막으면 실패다.
{
  const SV = "Qz7Lm3" + "Vb9Xk2" + "Hd5Pqw"; // 형태만 맞는 가짜 값(조각 이어 붙임)
  const NODIG = "AbcDefGhiJklMnoPqr"; // 숫자 없이 대소문자가 섞인 가짜 값
  const FN = [
    { fn: (b) => `re.compile(r"${b}")`, path: "src/lib/pattern.py" },
    { fn: (b) => `new RegExp("${b}")`, path: "src/lib/p.js" },
    { fn: (b) => `Regex("${b}")`, path: "src/main/Pattern.kt" },
    { fn: (b) => `Pattern.compile("${b}")`, path: "src/main/Pattern.java" },
  ];
  const BLOCK_BODIES = [
    String.raw`password=${SV}$[*`, // 특수 문자 3종 + 값
    String.raw`password=${SV}\b(?!x)`, // 이스케이프 경계 + 그룹
    String.raw`password=[${SV}]+[*]`, // 문자 클래스 안의 값
    String.raw`password=\b${SV}\b`, // \b 로 감싼 값
    String.raw`password=Qz7Lm3\!Vb9Xk2\$Hd5Pqw`, // 이스케이프로 이어진 값
    String.raw`password=${NODIG}\$*`, // 숫자 없는 대소문자 값
    String.raw`password=[${NODIG}]+\d`, // 숫자 없는 값, 문자 클래스 안
    String.raw`password=^${SV}$*`, // 앞뒤 앵커
    String.raw`password=Qz7Lm3\.Vb9\*Xk2Hd5Pqw`, // 이스케이프된 메타 문자 사이의 값
  ];
  for (const f of FN) {
    for (const b of BLOCK_BODIES) {
      const r = checkOutbound({ files: [{ path: f.path, patch: "+" + f.fn(b) }], texts: [] });
      assert.equal(r.ok, false, `차단 놓침: ${f.path} ${b.slice(0, 12)}`);
    }
  }
  // 같은 줄의 정규식 밖 값과 옛·새 줄에 걸친 값
  assert.equal(checkOutbound({ files: [{ path: "src/main/Pattern.kt", patch: `+password = "${SV}"; val r = Regex("\\d+[a-z]{4}")` }], texts: [] }).ok, false, "정규식 밖 값 놓침");
  assert.equal(checkOutbound({ files: [{ path: "src/main/Pattern.kt", patch: `-password = Regex("${SV}")\n+password = Regex("${SV}[*")` }], texts: [] }).ok, false, "옛·새 줄 값 놓침");
  // 통과: 정상 정규식(키워드가 있어도 값이 없는 형태)
  const PASS_ROWS = [
    { path: "src/lib/p.js", patch: String.raw`+const r = new RegExp("token=(abc)?[a-z]+");` },
    { path: "src/main/Pattern.java", patch: String.raw`+Pattern.compile("password\s*[:=]\s*\S+")` },
    { path: "src/lib/pattern.py", patch: String.raw`+re.compile(r"api[_-]?key=\w{20,}")` },
    { path: "src/lib/p.js", patch: String.raw`+const r = new RegExp("^(?=.*[A-Z])(?=.*\d).{8,}$");` },
    { path: "src/lib/pattern.py", patch: String.raw`+re.compile(r"password\s*=\s*[\"']([^\"']+)[\"']")` },
    { path: "src/main/Pattern.kt", patch: String.raw`+val r = Regex("(?i)password")` },
  ];
  // base도 막힘(수량자 {8}): 기대값 정정. 정상 정규식 PASS 표에서 뺐다.
  assert.equal(checkOutbound({ files: [{ path: "src/lib/pattern.py", patch: String.raw`+re.compile(r"password=\w+[0-9]{8}")` }], texts: [] }).ok, false, "base 도 막힘 행");
  // base 도 막는 정규식 줄(기대값 정정): 정규식 인자는 면제 없이 원문 그대로 판정하므로 base 와 같이 막힌다.
  const KNOWN_BASE_BLOCK = [
    { path: "src/main/Pattern.kt", patch: String.raw`+val r = Regex("secret\s*=\s*[A-Za-z0-9_\-]+")` },
    { path: "src/main/Pattern.kt", patch: String.raw`+val r = Regex("password\s*(?:is|=)\s*\w+")` },
    { path: "src/main/Pattern.java", patch: String.raw`+Pattern.compile("token[=:]\s*[a-f0-9]{8}-[a-f0-9]{4}")` },
    { path: "src/lib/pattern.py", patch: String.raw`+re.compile(r"password:\s+(\S{12,})")` },
  ];
  for (const row of KNOWN_BASE_BLOCK) assert.equal(checkOutbound({ files: [{ path: row.path, patch: row.patch }], texts: [] }).ok, false, "base 도 막힘: " + row.path);
  for (const row of PASS_ROWS) {
    const r = checkOutbound({ files: [{ path: row.path, patch: row.patch }], texts: [] });
    assert.deepEqual(r, { ok: true }, `오탐: ${row.patch.slice(0, 40)}`);
  }
}

// RPL-541 외부 검수 #921 재지적: 메타 문자가 실제 비밀번호 가운데 섞인 형태는 조각이 짧아져도 막아야 한다.
{
  const A = "Xk9" + "mQ2v" + "L7pR4" + "Kd8"; // 가짜 값(조각 이어 붙임)
  const B = "Qz7Lm3" + "Vb9Xk2" + "Hd5Pqw";
  const FN2 = [
    { fn: (b) => "re.compile(r\"" + b + "\")", path: "src/lib/pattern.py" },
    { fn: (b) => "new RegExp(\"" + b + "\")", path: "src/lib/p.js" },
    { fn: (b) => "Regex(\"" + b + "\")", path: "src/main/Pattern.kt" },
    { fn: (b) => "Pattern.compile(\"" + b + "\")", path: "src/main/Pattern.java" },
  ];
  const insert = (v, m, at) => {
    let out = v;
    for (const pos of [...at].sort((x, y) => y - x)) out = out.slice(0, pos) + m + out.slice(pos);
    return out;
  };
  const SPECIAL_CASES = [
    "password=Xk9[mQ2]vL7+pR4Kd8$",
    "password=" + A.slice(0, 7) + "|" + A.slice(7),
  ];
  const META = ["\\", "[", "]", "(", ")", "{", "}", "*", "+", "?", "|", "^", "$", "."];
  const bodies = [];
  for (const m of META) {
    for (const at of [[6], [6, 12], [3, 6, 12]]) {
      const v = insert(B, m, at);
      bodies.push("password=" + v);
      bodies.push("\\b" + "password=" + v);
    }
  }
  for (const f of FN2) {
    for (const b of [...SPECIAL_CASES, ...bodies]) {
      const r = checkOutbound({ files: [{ path: f.path, patch: "+" + f.fn(b) }], texts: [] });
      assert.equal(r.ok, false, "메타 문자 누락: " + f.path + " " + b.length);
    }
  }
}

// RPL-541 외부 검수 #921 세 번째 지적: 정규식 토큰이 값 사이에 끼면 통과하던 형태를 막는다.
// 시험 안에서는 base 코드를 부르지 않고 "반드시 막힘"으로 고정한다(base 비교는 스크래치 스크립트로 한 번 돌렸다).
{
  const SECRET = "Qz7Lm3" + "Vb9Xk2" + "Hd5Pqw"; // 대소문자·숫자가 섞인 가짜 값
  const TOKENS = [
    "\\w", "\\W", "\\d", "\\D", "\\s", "\\S", "\\b", "\\B", "\\A", "\\z", "\\Z",
    "(?:", "(?=", "(?!", "(?<=", "(?<!", "(?i)", "(?<n>", "(?P<n>",
    "[a-z]", "[^x]", "{2}", "{2,5}", "*", "+", "?", "|", "^", "$", ".", "(", ")",
  ];
  const SPLITS = [[6], [6, 12], [4, 9, 13]];
  const FNS = [
    (b) => "re.compile(r\"" + b + "\")",
    (b) => "new RegExp(\"" + b + "\")",
    (b) => "Regex(\"" + b + "\")",
    (b) => "Pattern.compile(\"" + b + "\")",
  ];
  const PATHS = ["src/lib/pattern.py", "src/lib/p.js", "src/main/Pattern.kt", "src/main/Pattern.java"];
  for (const t of TOKENS) {
    for (const at of SPLITS) {
      const pieces = [];
      let prev = 0;
      for (const pos of [...at, SECRET.length]) {
        pieces.push(SECRET.slice(prev, pos));
        prev = pos;
      }
      const body = "password=" + pieces.join(t);
      FNS.forEach((fn, k) => {
        const r = checkOutbound({ files: [{ path: PATHS[k], patch: "+" + fn(body) }], texts: [] });
        assert.equal(r.ok, false, "토큰 사이 값 누락: " + JSON.stringify(t) + " " + at.join(","));
      });
    }
  }
  // 이전 지적 형태 20건(대괄호·| 로 나눔, (?: (?<n> (?P<n> \A \z (?i) 로 나눔)의 고정 차단
  const TOK_CASES = [
    "Qz7Lm3Vb9[Xk2]Hd5Pqw", "Qz7Lm3Vb9Xk2|Hd5Pqw", "Qz7Lm3(?:Vb9Xk2)Hd5Pqw", "Qz7Lm3(?<n>Vb9Xk2)Hd5Pqw",
    "Qz7Lm3(?P<n>Vb9Xk2)Hd5Pqw", "Qz7Lm3\\AVb9Xk2Hd5Pqw", "Qz7Lm3\\zVb9Xk2Hd5Pqw", "Qz7Lm3(?i)Vb9Xk2Hd5Pqw",
  ];
  for (const b of TOK_CASES) {
    for (const [k, fn] of FNS.entries()) {
      const r = checkOutbound({ files: [{ path: PATHS[k], patch: "+" + fn("password=" + b) }], texts: [] });
      assert.equal(r.ok, false, "이전 지적 형태 누락: " + b.slice(0, 8));
    }
  }
}

// RPL-541 외부 검수 #921 회귀(단어 비밀번호): 자격 증명 이름 아래 평범한 단어 비밀번호는 base가 막던 형태를 그대로 막는다.
{
  const WORDS = ["CorrectHorse", "BatteryStaple"]; // 평범한 단어로만 된 가짜 비밀번호(대소문자 단어, 16자 이상)
  const JOIN = ["\\w", "[a-z]", "(?:", "|", "*", "\\b", "{2}", "."];
  const BODIES = JOIN.map((t) => WORDS.join(t));
  const FORMS = [
    (b) => ({ path: "src/main/Pattern.kt", patch: "+val password = Regex(\"" + b + "\")" }),
    (b) => ({ path: "src/main/cfg.yml", patch: "+  password: Regex(\"" + b + "\")" }),
    (b) => ({ path: "src/lib/pattern.py", patch: "+password = re.compile(r\"" + b + "\")" }),
    (b) => ({ path: "src/lib/p.js", patch: "+const password = new RegExp('" + b + "')" }),
    (b) => ({ path: "src/main/Pattern.kt", patch: "+password =\n+Regex(\"" + b + "\")" }), // 이름만 있는 줄 다음의 정규식 줄
  ];
  for (const b of BODIES) {
    for (const f of FORMS) {
      const x = f(b);
      assert.equal(checkOutbound({ files: [{ path: x.path, patch: x.patch }], texts: [] }).ok, false, "단어 비밀번호 누락: " + b.slice(0, 12));
    }
  }
  // 범위 우회: 문자 클래스 범위가 같은 종류의 오름차순이 아니어도 원문 그대로 판정해 차단한다
  for (const range of ["[X-9]", "[m-Q]", "[9-0]"]) {
    const body = "CorrectHorse" + range + "BatteryStaple";
    assert.equal(checkOutbound({ files: [{ path: "src/main/Pattern.kt", patch: "+passwordRegex = Regex(\"" + body + "\")" }], texts: [] }).ok, false, "범위 우회 누락: " + range);
  }
  // 정규식 인자 면제는 없다. 정규식 변수 이름이든 예약어 조각이든 원문 그대로 판정한다(단어 값은 차단).
  assert.equal(checkOutbound({ files: [{ path: "src/main/Pattern.kt", patch: "+val passwordRegex = Regex(\"password\\s*=\\s*[a-z]+\")" }], texts: [] }).ok, false, "정규식 변수 이름 원문 판정(면제 없음, base 와 같이 막힘)");
  assert.equal(checkOutbound({ files: [{ path: "src/lib/pattern.py", patch: "+SECRETS_INHERIT_RE = re.compile(r\"secrets\\s*[a-z0-9]+\")" }], texts: [] }).ok, false, "SECRETS_INHERIT_RE 원문 판정 알려진 오탐: 막힘(로컬·수동 검수로 보냄)");
}

// RPL-541 외부 검수 #921 이름 줄 판정: 이름만 있는 줄 다음 정규식 줄도, 키워드 든 일반 정규식 줄 다음 정규식 줄도 면제 없이 원문 그대로 판정한다.
// PR 251 의 연속 정규식 줄 묶음(값 없음)은 확장자 없는 파일 경로에서도 통과한다.
{
  const WORD_BODY = "CorrectHorse" + "\\w" + "BatteryStaple";
  const ok921 = (patch, path = "src/main/Pattern.kt") => checkOutbound({ files: [{ path, patch }], texts: [] }).ok;
  // 키워드가 든 일반 정규식 줄 바로 다음의 정규식 줄: 면제 없이 원문 그대로 판정하며 정상 정규식은 통과한다
  assert.equal(ok921('+x = re.compile(r"secrets\\s*[a-z]+")\n+BARE_RE = re.compile(r"\\b(vars|secrets)\\b(?![.\\[])")', "scripts/x.py"), true, "키워드 일반 정규식 줄 다음 원문 판정 통과");
  // 이름만 있는 줄 다음의 정규식 줄도 원문 그대로 판정한다(단어 비밀번호 차단)
  assert.equal(ok921('+password:\n+Regex("' + WORD_BODY + '")'), false, "password: 이름만 있는 줄 다음 차단");
  assert.equal(ok921('+"password" =\n+Regex("' + WORD_BODY + '")'), false, "\"password\" = 이름만 있는 줄 다음 차단");
  // PR 251 의 연속 정규식 줄 묶음(값 없음)을 확장자 없는 파일 경로로 본다
  const PR251_BLOCK = [
    '+AWS_LOGIN_RE = re.compile(r"aws-actions/configure-aws-credentials@")',
    '+DOT_REF_RE = re.compile(r"\\b(vars|secrets)\\.([A-Za-z_][A-Za-z0-9_]*)")',
    '+BRACKET_REF_RE = re.compile(r"\\b(vars|secrets)\\[\\s*([\'\\"])([^\'\\"]+)\\2\\s*\\]")',
    '+BARE_RE = re.compile(r"\\b(vars|secrets)\\b(?![.\\[])")',
    '+SECRETS_INHERIT_RE = re.compile(r"^\\s*secrets:\\s*inherit\\s*$")',
  ].join("\n");
  // 알려진 오탐: DOT_REF_RE·SECRETS_INHERIT_RE 줄은 base 도 막는다. 로컬·수동 검수로 보낸다(외부 전송 차단 유지).
  assert.equal(ok921(PR251_BLOCK, "scripts/required-settings"), false, "PR 251 알려진 오탐 차단(수동 검수 경로)");
}

// RPL-541 외부 검수 #921 A1 재검수: 정규식 인자 면제를 제거했다. 기존(base ae30af3f)의 비밀값 차단 수준을 그대로 회복하는지 확인한다.
// 정상 정규식 오탐은 허용 가능한 제한이다(PR 251 DOT_REF_RE·SECRETS_INHERIT_RE 는 로컬·수동 검수로 보낸다).
{
  // MINOR-01 형태(범위 우회·수량자·이름 있는 그룹): 면제가 없으므로 차단을 단언한다
  // [z-a] 는 base 도 통과시키는 기존 공백이라 차단 단언에서 뺀다(범위 기록은 PR 한계에 적는다).
  const MINOR01 = [
    "secrets[9-0]vars",
    "secrets{9,2}vars",
    "secrets{4821}vars",
    "(?<secrets>x)vars",
  ];
  for (const body of MINOR01) {
    assert.equal(checkOutbound({ files: [{ path: "src/main/Pattern.kt", patch: "+val passwordRegex = Regex(\"" + body + "\")" }], texts: [] }).ok, false, "MINOR-01 형태 차단");
  }
  // 3,132건(정규식 변수 이름+단어 묶음, 5,000건 중): 생성 규칙을 base 와 같은 시드·순서로 재현한다.
  // 상수: 통과 집합 1,868건 해시 d4dfbb5d1f0b5d5a, 차단 집합 3,132건 해시 9a1264fb5d297a17 (base ae30af3f 에서 계산).
  // 계산 방법: 같은 생성기에서 base 가 통과시킨 줄과 막은 줄의 파일 경로+줄을 이어 SHA-256 앞 16자. 값 원문은 출력하지 않는다.
  {
    let seed = 991; const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n; const pick = (a) => a[rnd(a.length)];
    const T = ["\\w","\\d","\\s","\\b","\\A","\\z","(?:","(?=","(?i)","(?<ab>","(?P<ab>","[a-z]","[^x]","{2}","*","+","?","|","^","$",".","(",")","\\.","\\$","[","]"];
    const W = ["horse","Battery","Staple","CORRECT","Hunter","winter","Dragon","summer"];
    const A = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const N = ["pass" + "word", "api_" + "key", "client_" + "secret", "auth_" + "token"];
    const F = [["a.py", (n, s) => "+" + n + " = re.compile(r\"" + s + "\")"], ["A.kt", (n, s) => "+val " + n + " = Regex(\"" + s + "\")"], ["a.ts", (n, s) => "+const " + n + " = new RegExp('" + s + "')"], ["B.java", (n, s) => "+Pattern " + n + " = Pattern.compile(\"" + s + "\");"]];
    const word = () => pick(W), rand = () => Array.from({ length: 7 }, () => A[rnd(A.length)]).join("");
    const gen = (head0, name, frag, rounds, keep) => {
      for (let i = 0; i < rounds; i++) {
        const n = pick(N); let s = head0(n) + frag();
        for (let j = 0; j < 1 + rnd(3); j++) s += pick(T) + frag();
        s += pick(["", "\\d+", "\\b", "(?:x)"]);
        const [p, f] = pick(F), line = f(name(n), s);
        if (keep) keep.push([p, line]);
      }
    };
    const id = (n) => n, reName = (n) => n.toUpperCase() + "_RE", none = () => "";
    gen(none, id, rand, 5000, null); gen(none, id, word, 5000, null); gen(none, reName, rand, 5000, null);
    const set = [];
    gen(none, reName, word, 5000, set);
    const chk = ([p, l]) => checkOutbound({ files: [{ path: "src/" + p, patch: "@@ -0,0 +1 @@\n" + l }], texts: [] }).ok;
    const passed = set.filter(chk);
    const blocked = set.filter((x) => !chk(x));
    const H = (xs) => createHash("sha256").update(xs.map((x) => x[0] + "\n" + x[1]).join("\n")).digest("hex").slice(0, 16);
    assert.equal(blocked.length, 3132, "정규식 변수 이름+단어 차단 건수(base 3,132)");
    assert.equal(H(blocked), "9a1264fb5d297a17", "기존 차단 집합 해시(base 고정)");
    assert.equal(passed.length, 1868, "통과 건수(base 1,868)");
    assert.equal(H(passed), "d4dfbb5d1f0b5d5a", "통과 집합 해시(base 와 같아야 신규 허용 0)");
  }
  // 신규 허용 54건(79d48bc2 에서 base 는 막고 새 코드만 통과시킨 입력): 원래 54건, 중복을 합친 고유 38건
  const NEW_PASS_BEFORE = [
    "+PASSWORD_PATTERN = re.compile(r\"vars[A-Za-z0-9_]vars\")",
    "+SECRET_RE = re.compile(r\"inherit_vars[A-Za-z0-9_]vars\")",
    "+SECRET_RE = re.compile(r\"secrets[A-Za-z0-9_]vars\")",
    "+tokenRegex = re.compile(r\"inherit[A-Za-z0-9_]vars\\.inherit\")",
    "+tokenRegex = re.compile(r\"secrets[A-Za-z0-9_]inherit\")",
    "+tokenRegex = re.compile(r\"inherit[A-Za-z0-9_]inherit\")",
    "+SECRET_RE = re.compile(r\"env[A-Za-z0-9_]vars\")",
    "+SECRET_RE = re.compile(r\"vars[A-Za-z0-9_]vars\")",
    "+PASSWORD_PATTERN = re.compile(r\"secrets[A-Za-z0-9_]vars\")",
    "+PASSWORD_PATTERN = re.compile(r\"env[A-Za-z0-9_]inherit\")",
    "+PASSWORD_PATTERN = re.compile(r\"env-secrets-env[A-Za-z0-9_]vars\")",
    "+SECRET_RE = re.compile(r\"inherit[A-Za-z0-9_]vars\")",
    "+PASSWORD_PATTERN = re.compile(r\"secrets[A-Za-z0-9_]inherit\")",
    "+tokenRegex = re.compile(r\"vars[A-Za-z0-9_]inherit\")",
    "+PASSWORD_PATTERN = re.compile(r\"secrets[A-Za-z0-9_]secrets\")",
    "+SECRET_RE = re.compile(r\"inherit[A-Za-z0-9_]inherit\")",
    "+SECRET_RE = re.compile(r\"vars[A-Za-z0-9_]secrets\")",
    "+PASSWORD_PATTERN = re.compile(r\"env[A-Za-z0-9_]env[A-Za-z0-9_]inherit\")",
    "+tokenRegex = re.compile(r\"env[A-Za-z0-9_]env\")",
    "+SECRET_RE = re.compile(r\"secrets_inherit[A-Za-z0-9_]inherit\")",
    "+PASSWORD_PATTERN = re.compile(r\"inherit[A-Za-z0-9_]inherit\\.inherit\")",
    "+tokenRegex = re.compile(r\"env[A-Za-z0-9_]vars\")",
    "+PASSWORD_PATTERN = re.compile(r\"vars[A-Za-z0-9_]inherit\")",
    "+SECRET_RE = re.compile(r\"vars_vars[A-Za-z0-9_]vars\")",
    "+SECRET_RE = re.compile(r\"env-env[A-Za-z0-9_]vars\")",
    "+tokenRegex = re.compile(r\"vars[A-Za-z0-9_]vars[A-Za-z0-9_]vars\\.vars\")",
    "+PASSWORD_PATTERN = re.compile(r\"inherit[A-Za-z0-9_]inherit\")",
    "+tokenRegex = re.compile(r\"secrets-env:env:env[A-Za-z0-9_]env\")",
    "+PASSWORD_PATTERN = re.compile(r\"vars[A-Za-z0-9_]vars|secrets\")",
    "+SECRET_RE = re.compile(r\"inherit|inherit_env[A-Za-z0-9_]inherit\")",
    "+SECRET_RE = re.compile(r\"env:env[A-Za-z0-9_]env\")",
    "+PASSWORD_PATTERN = re.compile(r\"env[A-Za-z0-9_]env\\.vars\")",
    "+SECRET_RE = re.compile(r\"inherit[A-Za-z0-9_]inherit\\.inherit:env|env\")",
    "+SECRET_RE = re.compile(r\"inherit_inherit[A-Za-z0-9_]inherit\")",
    "+tokenRegex = re.compile(r\"inherit[A-Za-z0-9_]inherit\\.inherit\")",
    "+SECRET_RE = re.compile(r\"env[A-Za-z0-9_]env\")",
    "+SECRET_RE = re.compile(r\"vars[A-Za-z0-9_]vars|secrets\")",
    "+SECRET_RE = re.compile(r\"env[A-Za-z0-9_]vars_vars:secrets\")",
  ];
  for (const patch of NEW_PASS_BEFORE) {
    assert.equal(checkOutbound({ files: [{ path: "src/a.py", patch: "@@ -0,0 +1 @@\n" + patch }], texts: [] }).ok, false, "기존 차단 입력 신규 허용 0");
  }
}

console.log(`\n대표 판정 ${checks}개 통과`);
if (failures > 0) {
  console.log(`\n${failures}개 실패(차단 놓침 ${missedBlock}, 오탐 ${falseBlock}, 그 밖 대표 판정 실패 포함)`);
  process.exit(1);
}
console.log("\n외부 전송 검사 시험 모두 통과");
