# 원격 하네스 서버 — 검토용 근거 자료 (임시)

- 목적: 독립 설계 검토(Astra)가 정본 `../remote-harness-server.md`의 근거를 직접 확인하도록 2026-12-04 설계 세션의 원자료를 모았다.
- 상태: 임시 검토 브랜치 전용. 정본 PR(#282)에 병합하지 않는다. 검토가 끝나면 필요한 것만 정본에 반영하고 이 브랜치는 닫는다.
- 제외: 외부 공식 문서 원문 사본(링크로 대체), 다른 세션의 제목(세션 번호로 바꿈).
- 사업 조사(market-paid-mcp.md)는 Owner 결정(2026-12-04)으로 이 임시 브랜치에만 포함한다. 정본 PR에는 넣지 않는다.

| 파일 | 내용 | 근거 수준 |
|---|---|---|
| architecture-wireframe.html | 목표 아키텍처·코드 배치·로드맵 그림 | 설계안 |
| session-summary-f1.md | 세션 전체 F1 요약 | 요약 |
| hook-latency.md, hook-bench/ | 훅 1회 실행 시간 측정과 측정 스크립트 | 클라우드 컨테이너 실측(20회) |
| session-usage.md | 다른 클라우드 세션 9개의 도구 호출 표본 | 읽기 전용 집계, 표본 작음 |
| usage_profile.py | Owner 로컬 기록 집계 스크립트(숫자만 출력) | 미실행(Owner Mac) |
| client-constraints.md | Claude·Codex·MCP·AWS 제약 | 공식 문서 수집 |
| research-claude-code.md, research-codex.md | 두 제품의 로컬/서버 분담 | 공식 문서 수집, 핵심 3건 원문 대조 |
| classification.md | 스킬·훅·스크립트의 서버/로컬/문안 분류 | 코드 앞부분 읽기 |
| market-paid-mcp.md | 유료 MCP·하네스 시장 사례 | 공개 자료 수집(에이전트) |
