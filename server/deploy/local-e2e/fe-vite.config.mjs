// FE 개발 서버 설정 (RPL-547 LOCAL E2E). FE 저장소 파일은 고치지 않는다. 이 설정이 FE 설정을 불러와 두 가지만 얹는다.
//  1) 소스 상수 스위치(DEVAI_AUTH_ENABLED, BETA_PUBLIC_API_ENABLED)를 빌드 변환으로만 true로 바꾼다(저장소에는 false로 남는다).
//  2) 로컬 호스트 이름(devai.ranikunlabs.com)을 받도록 allowedHosts를 연다. HMR은 끈다(게이트웨이가 웹소켓을 전달하지 않는다).
// 사용: FE_DIR=<oh-my-ai-fe worktree> node <FE_DIR>/node_modules/vite/bin/vite.js --config <이 파일> --host 127.0.0.1 --port 15173
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const feDir = path.resolve(process.env.FE_DIR ?? "");
const require = createRequire(path.join(feDir, "package.json"));
const { defineConfig } = await import(pathToFileURL(require.resolve("vite")).href);
const react = (await import(pathToFileURL(require.resolve("@vitejs/plugin-react")).href)).default;
const tailwindcss = (await import(pathToFileURL(require.resolve("@tailwindcss/vite")).href)).default;

const FLAG_FILES = [
  { suffix: "src/constants/devai-auth-flag.ts", from: "export const DEVAI_AUTH_ENABLED = false;", to: "export const DEVAI_AUTH_ENABLED = true;" },
  { suffix: "src/constants/beta-api.ts", from: "export const BETA_PUBLIC_API_ENABLED = false;", to: "export const BETA_PUBLIC_API_ENABLED = true;" },
];
const localFlags = {
  name: "local-e2e-flags",
  enforce: "pre",
  transform(code, id) {
    for (const f of FLAG_FILES) {
      if (id.split("?")[0].endsWith(f.suffix)) {
        if (!code.includes(f.from)) throw new Error(`스위치 문구를 찾지 못했다: ${f.suffix} (FE 소스가 바뀌었다. fe-vite.config.mjs를 갱신한다)`);
        return code.replace(f.from, f.to);
      }
    }
    return null;
  },
};

export default defineConfig({
  root: feDir,
  plugins: [localFlags, react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(feDir, "src") } },
  server: { allowedHosts: true, hmr: false },
});
