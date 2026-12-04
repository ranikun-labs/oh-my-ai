#!/usr/bin/env python3
"""oh-my-ai 호출 빈도 프로파일 (읽기 전용, 숫자만 출력).

Claude Code 대화 기록(~/.claude/projects/**/*.jsonl)과 oh-my-ai 스킬 로그에서
세션·턴·도구 호출 수만 센다. 프롬프트·코드·경로 같은 내용은 출력하지 않는다.
사용: python3 usage_profile.py [일수=14]
"""
import glob, json, os, sys, statistics, time
from collections import Counter

days = int(sys.argv[1]) if len(sys.argv) > 1 else 14
cutoff = time.time() - days * 86400
home = os.path.expanduser("~")

# 훅이 붙는 도구 (claude/settings.json 기준)
PRE = ("Bash",)  # PreToolUse 대상 중 내장 도구
POST = {"Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"}

sessions = 0
turns_per_session, tools_per_turn = [], []
tool_names = Counter()
pre_hook = post_hook = skill_calls = mcp_calls = 0

for f in glob.glob(f"{home}/.claude/projects/**/*.jsonl", recursive=True):
    if "/subagents/" in f or os.path.getmtime(f) < cutoff:
        continue
    turns, cur = 0, None
    try:
        lines = open(f, encoding="utf-8", errors="ignore").read().splitlines()
    except OSError:
        continue
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        msg = r.get("message") or {}
        content = msg.get("content")
        if r.get("type") == "user" and not r.get("isMeta"):
            # 사람이 친 프롬프트(문자열 또는 text 블록)만 턴으로 센다. tool_result는 제외.
            is_prompt = isinstance(content, str) or (
                isinstance(content, list) and any(c.get("type") == "text" for c in content if isinstance(c, dict))
                and not any(c.get("type") == "tool_result" for c in content if isinstance(c, dict)))
            if is_prompt:
                if cur is not None:
                    tools_per_turn.append(cur)
                turns, cur = turns + 1, 0
        elif r.get("type") == "assistant" and isinstance(content, list):
            for c in content:
                if isinstance(c, dict) and c.get("type") == "tool_use":
                    n = c.get("name", "")
                    key = "mcp__*" if n.startswith("mcp__") else n
                    tool_names[key] += 1
                    mcp_calls += n.startswith("mcp__")
                    pre_hook += n in PRE
                    post_hook += n in POST
                    skill_calls += n == "Skill"
                    if cur is not None:
                        cur += 1
    if cur is not None:
        tools_per_turn.append(cur)
    if turns:
        sessions += 1
        turns_per_session.append(turns)

def stat(xs):
    if not xs:
        return "n=0"
    xs = sorted(xs)
    p95 = xs[min(len(xs) - 1, int(len(xs) * 0.95))]
    return f"n={len(xs)} median={statistics.median(xs)} p95={p95} max={xs[-1]}"

total_turns = sum(turns_per_session)
print(f"window_days={days} sessions={sessions} turns={total_turns}")
print(f"turns_per_session: {stat(turns_per_session)}")
print(f"tool_calls_per_turn: {stat(tools_per_turn)}")
print(f"hook_estimate: UserPromptSubmit={total_turns} PreToolUse(Bash)={pre_hook} PostToolUse(edit/bash)={post_hook} Skill={skill_calls} mcp_calls={mcp_calls}")
if total_turns:
    print(f"hooks_per_turn_estimate={(total_turns + pre_hook + post_hook + skill_calls) / total_turns:.1f}")
print("top_tools:", ", ".join(f"{k}={v}" for k, v in tool_names.most_common(12)))

log = os.path.join(os.environ.get("XDG_STATE_HOME", f"{home}/.local/state"), "oh-my-ai/harness-usage.log")
if os.path.exists(log):
    sk = Counter()
    for line in open(log, encoding="utf-8", errors="ignore"):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        sk[(r.get("runtime"), r.get("skill"))] += 1
    print("skill_log:", ", ".join(f"{rt}/{s}={n}" for (rt, s), n in sk.most_common(10)))
else:
    print("skill_log: none")
