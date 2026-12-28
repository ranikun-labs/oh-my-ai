// 실제 실행기 목록. 공용 실행 기록 코드는 이름을 모르고 여기서 표시와 모델 형식을 받는다.
import { RUNTIME as claudeCli } from "./claude-cli.mjs";

export const REAL_RUNTIMES = [claudeCli];
export const realRuntime = id => REAL_RUNTIMES.find(item => item.id === id) ?? null;
