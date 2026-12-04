import { spawnSync } from "node:child_process";
const R="/home/user/oh-my-ai";
const env={...process.env, XDG_STATE_HOME:"/tmp/claude-0/s/127723048111/scratchpad/hook-bench/xdg"};
const cases={
 "prompt-routing-hook (UserPromptSubmit 자식)": {f:`${R}/scripts/prompt-routing-hook.mjs`, a:["--format=claude-json"], in:JSON.stringify({session_id:"bench-s1",cwd:R,hook_event_name:"UserPromptSubmit",prompt:"훅 지연 측정용 테스트 문장입니다. 수정 작업이 아닙니다."})},
 "tech-hive-publish-check hook (PreToolUse Bash 자식)": {f:`${R}/scripts/tech-hive-publish-check.mjs`, a:["hook"], in:JSON.stringify({session_id:"bench-s1",cwd:R,hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"echo bench"}})},
};
const out={};
for (const [k,c] of Object.entries(cases)) {
  const ts=[]; let st=new Set(); let err="";
  for (let i=0;i<22;i++){ const t=process.hrtime.bigint(); const r=spawnSync(process.execPath,[c.f,...c.a],{cwd:R,env,input:c.in,encoding:"utf8"}); const ms=Number(process.hrtime.bigint()-t)/1e6; if(i>=2){ts.push(ms); st.add(r.status); if(r.status!==0) err=(r.stderr||"").slice(0,200);} }
  ts.sort((a,b)=>a-b); const med=ts[Math.floor(ts.length/2)]; const p95=ts[Math.ceil(0.95*ts.length)-1];
  out[k]={median_ms:+med.toFixed(1),p95_ms:+p95.toFixed(1),exit:[...st].join(","),err};
}
console.log(JSON.stringify(out,null,2));
