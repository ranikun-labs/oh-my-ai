#!/usr/bin/env node
// RPL-541 A안: AUTO 검수 결과를 advisory 기록으로 사용자 로컬 상태에 1줄 추가한다. 병합 자격을 만들지 않는다.
// - 기록 위치: ${XDG_STATE_HOME:-~/.local/state}/oh-my-ai/auto-review-advisory/<owner>/<repo>/pr-<N>.jsonl
// - 같은 dedupeKey(repo#pr@sha:runId)가 이미 있으면 쓰지 않고 duplicate 로 보고한다(exit 0).
// - 네트워크·gh·git 쓰기·API Key 처리 없음. review-receipts 저장소에 쓰지 않는다. 실패 장부(failure-ledger)도 쓰지 않는다.
// 사용: node scripts/auto-review-ingest.mjs --input <JSON 파일 절대경로>
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAdvisoryRecord, findSecretKeyPath, isValidRepo } from "./lib/auto-review-advisory.mjs";

export function advisoryRoot(env = process.env) {
  const base = typeof env.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim() !== "" ? env.XDG_STATE_HOME : join(homedir(), ".local", "state");
  return join(base, "oh-my-ai", "auto-review-advisory");
}

export function advisoryFilePath(root, repo, pr) {
  const [owner, name] = repo.split("/");
  return join(root, owner, name, `pr-${pr}.jsonl`);
}

export function main(argv, env = process.env) {
  const args = argv.slice(2);
  if (args.length !== 2 || args[0] !== "--input" || !isAbsolute(args[1])) {
    console.error("사용법: node scripts/auto-review-ingest.mjs --input <JSON 파일 절대경로>");
    return 2;
  }
  let text;
  try {
    text = readFileSync(args[1], "utf8");
  } catch {
    console.error("입력 파일 읽기 실패");
    return 2;
  }
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    console.error("입력 JSON 파싱 실패");
    return 2;
  }
  // 비밀값으로 보이는 필드가 있으면 기록하지 않는다. 메시지에는 경로만 쓰고 값은 쓰지 않는다.
  const secretPath = findSecretKeyPath(input);
  if (secretPath) {
    console.error(`비밀값으로 보이는 입력 필드 거부(${secretPath}): 기록에 비밀값을 남기지 않는다`);
    return 2;
  }
  const rec = buildAdvisoryRecord(input);
  if (!rec.dedupeKey || !isValidRepo(rec.repo)) {
    console.error("기록 거부: 저장소·PR·고정 HEAD·실행 ID 중 확인할 수 없는 값이 있다");
    return 2;
  }

  const file = advisoryFilePath(advisoryRoot(env), rec.repo, rec.pr);
  let existing = [];
  if (existsSync(file)) {
    try {
      existing = readFileSync(file, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
    } catch {
      console.error("기존 기록 파일을 읽지 못해 거부한다(손상 의심). 파일 내용은 출력하지 않는다.");
      return 2;
    }
  }
  if (existing.some((r) => r && r.dedupeKey === rec.dedupeKey)) {
    console.log(JSON.stringify({ dedupe: "duplicate", disposition: rec.disposition, mergeEligible: false, path: file }));
    return 0;
  }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(rec)}\n`, "utf8");
  console.log(JSON.stringify({ dedupe: "new", disposition: rec.disposition, mergeEligible: false, path: file }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv, process.env);
}
