# Lambda 배포 ZIP 빌더 (RPL-459)

같은 커밋이면 언제나 같은 SHA-256의 배포 ZIP을 만든다. 배포하지 않는다(build 단계만).

## 사용법

```bash
scripts/deploy/build-lambda-zip.sh --product mcp   --out <zip 경로>
scripts/deploy/build-lambda-zip.sh --product oauth --out <zip 경로>
```

- `--product`는 `mcp`·`oauth`만 받는다. 다른 값은 거부한다.
- `--out` 파일이 이미 있으면 덮어쓰지 않고 중단한다.
- 출력(stdout): `head_sha`, `package_zip`, `package_sha256`, `package_bytes`. 로그는 stderr.
- AWS·토큰·환경변수 비밀을 쓰지 않는다.

## 재현 조건

- 입력은 git HEAD에 추적된 파일뿐이다. 패키지 입력에 수정·추적 안 된 파일이 있으면 중단한다.
- 고정 값: TZ=UTC, 파일 시각 epoch 0, 디렉터리 755·파일 644, 항목 순서(C locale), 디렉터리 항목 없음, 추가 속성 없음.
- 운영 의존성은 `server/package-lock.json` 기준 `npm ci --omit=dev --ignore-scripts`로 설치한다.

## 제품별 입력

- `mcp`: `scripts/deploy/build-package.sh`를 그대로 호출한다. 입력 목록과 zip 구성은 그 스크립트가 맡는다.
- `oauth`: `server/deploy/oauth-lambda-deploy.sh`의 `PACKAGE_PATHS`와 같은 목록을 쓴다. 진입점은 `server/oauth/lambda-handler.mjs`(`handler`).
  - 두 목록이 어긋나면 `scripts/test-lambda-zip-repro.mjs`가 실패한다.

## 만든 뒤 검사

- 비밀·환경 파일(`.env`, `.git`, `.aws`, `.npmrc`, 키 파일)과 시험 파일(node_modules 밖의 `*.test.mjs`, `__tests__/`)이 있으면 zip을 지우고 중단한다.
- 운영 의존성을 설치했으면 zip을 임시 위치에 풀고 진입점을 실제로 `import`해 `handler`가 함수인지 본다.
- 의존성을 건너뛰었으면(`BUILD_PACKAGE_SKIP_NPM=1`) 문법 검사만 한다. 이 zip은 운영 해시와 비교하지 않는다.

## 시험

```bash
node scripts/test-lambda-zip-repro.mjs                       # 오프라인: 목록 대조, 거부 조건, 두 위치 재현
LAMBDA_ZIP_REPRO_NET=1 node scripts/test-lambda-zip-repro.mjs  # 네트워크: 실제 npm ci로 해시·개발 의존성 검사
```

## 한계

- `node_modules` 안 패키지가 제공하는 시험·문서 파일은 zip에 들어간다. 기존 배포 스크립트와 같은 결과다.
- `node_modules/.bin`의 심볼릭 링크는 zip이 따라가 내용을 넣는다(`zip -qr` 기존 동작과 같다). 끊어진 링크나 디렉터리 링크가 있으면 중단한다.
- 이 도구는 배포 함수·별칭·설정을 건드리지 않는다. 기존 배포 스크립트(`oauth-lambda-deploy.sh`, `lambda-pilot.sh`)는 아직 이 빌더를 쓰지 않는다. 그 전환은 별도 변경이다.
- 해시가 같다는 것은 입력이 같다는 뜻이다. 배포된 함수가 그 해시인지는 배포 뒤 `CodeSha256` 비교로 따로 확인한다.
