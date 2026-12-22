#!/usr/bin/env node
// DynamoDB Local을 이 실행 전용 포트로 띄우고 oauth-ddb-local-atomicity 시험을 돌린 뒤, 이 프로세스가 띄운 것만 끝낸다.
// 입력: OAUTH_DDB_LOCAL_SRC = DynamoDBLocal.jar와 DynamoDBLocal_lib가 있는 설치 폴더(읽기만 한다).
//       OAUTH_DDB_LOCAL_WORKDIR = 복사본을 둘 작업 폴더(없으면 임시 폴더). 시험이 끝나면 지운다.
// 접속은 127.0.0.1만 쓴다. 자격은 가짜 값이다. AWS를 호출하지 않는다.
// 필요한 것이 없으면(설치 폴더, Java, 포트) 이유를 출력하고 시험을 엔드포인트 없이 돌린다. 그러면 시험은 건너뜀으로 표시된다.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TEST_FILE = path.resolve(here, "..", "oauth-ddb-local-atomicity.test.mjs");
const SRC = process.env.OAUTH_DDB_LOCAL_SRC ?? "";
// --require 또는 OAUTH_DDB_LOCAL_REQUIRE=1: 설치 폴더·Java·포트 문제가 있으면 시험을 건너뛰지 않고 실패 코드 2로 끝낸다.
const REQUIRE = process.argv.includes("--require") || process.env.OAUTH_DDB_LOCAL_REQUIRE === "1";
const KEEP_ENV = ["PATH", "JAVA_HOME", "LANG", "LC_ALL", "TMPDIR"];

// Java 자식과 시험 프로세스에는 AWS 자격 환경변수를 넘기지 않는다(허용 목록만 넘긴다).
function javaEnv() {
  const env = {};
  for (const k of KEEP_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}
function stripAws(env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (k.startsWith("AWS_")) delete out[k];
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ port, host: "127.0.0.1" });
      sock.once("connect", () => { sock.destroy(); resolve(); });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error("DynamoDB Local 포트가 시간 안에 열리지 않았다"));
        else setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

function runTests(endpoint) {
  const env = stripAws({ ...process.env });
  if (endpoint) env.OAUTH_DDB_LOCAL_ENDPOINT = endpoint;
  else delete env.OAUTH_DDB_LOCAL_ENDPOINT;
  const r = spawnSync(process.execPath, ["--test", TEST_FILE], { env, stdio: "inherit" });
  return r.status ?? 1;
}

function skipOrFail(reason) {
  if (REQUIRE) {
    console.log(`[ddb-local] 실패(--require): ${reason}. 실제 엔진 시험을 돌리지 못했다.`);
    process.exitCode = 2;
    return;
  }
  console.log(`[ddb-local] 건너뜀: ${reason}. 실제 엔진 시험은 통과로 세지 않는다.`);
  process.exitCode = runTests("");
}

async function main() {
  if (!SRC || !fs.existsSync(path.join(SRC, "DynamoDBLocal.jar"))) {
    skipOrFail("OAUTH_DDB_LOCAL_SRC에 DynamoDBLocal.jar가 없다");
    return;
  }
  const java = spawnSync("java", ["-version"], { encoding: "utf8", env: javaEnv() });
  if (java.error || java.status !== 0) {
    skipOrFail("java를 실행할 수 없다");
    return;
  }
  const work = fs.mkdtempSync(path.join(process.env.OAUTH_DDB_LOCAL_WORKDIR || os.tmpdir(), "ddb-local-run-"));
  let child;
  try {
    fs.copyFileSync(path.join(SRC, "DynamoDBLocal.jar"), path.join(work, "DynamoDBLocal.jar"));
    fs.cpSync(path.join(SRC, "DynamoDBLocal_lib"), path.join(work, "DynamoDBLocal_lib"), { recursive: true });
    const metadata = path.join(SRC, "dynamodb-local-metadata.json");
    if (fs.existsSync(metadata)) fs.copyFileSync(metadata, path.join(work, "dynamodb-local-metadata.json"));
    const port = await freePort();
    child = spawn("java", [
      "-Djava.library.path=./DynamoDBLocal_lib", "-jar", "DynamoDBLocal.jar",
      "-inMemory", "-disableTelemetry", "-port", String(port),
    ], { cwd: work, stdio: "ignore", env: javaEnv() });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await Promise.race([waitForPort(port, 60_000), exited.then(() => { throw new Error("DynamoDB Local이 바로 종료됐다"); })]);
    console.log(`[ddb-local] DynamoDB Local 시작: 127.0.0.1:${port} (이 실행 전용, 종료 시 이 프로세스만 끝낸다)`);
    process.exitCode = runTests(`http://127.0.0.1:${port}`);
  } catch (err) {
    skipOrFail(err.message);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main();
