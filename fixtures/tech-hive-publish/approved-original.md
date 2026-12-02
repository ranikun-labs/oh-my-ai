# Example Quant — 정량 전략 검증 기술 연구 (synthetic fixture)

## 01. F1 — 30초 핵심 판단

| 질문 | 답 |
| --- | --- |
| 무엇인가 | 백테스트·성과분석 도구 조합 |
| 지금 적용 | 소규모 Pilot |

## 03. 기술 원리

샤프 지수는 초과수익을 변동성으로 나눈 값이다.

$$
Sharpe = \frac{E[R_p - R_f]}{\sigma_p}
$$

동일 수익률 12.5%라도 최대 낙폭(MDD)이 -35%인 전략과 -8%인 전략은 위험이 다르다.

## 05. 기술 비교 매트릭스

| 기술 | 역할 | 실행 모델 | 라이선스 | 판단 |
| --- | --- | --- | --- | --- |
| VectorLab | 전략 탐색 | 벡터화 | Apache-2.0 | 직접 사용 |
| EventCore | 실거래 엔진 | 이벤트 기반 | Apache-2.0 | 보류 |
| StatsKit | 성과 분석 | 리포트 | MIT | 직접 사용 |

## 06. 적용 아키텍처

```mermaid
flowchart LR
  DataFeed[Data Feed] --> StrategyLab[Strategy Lab]
  StrategyLab --> RiskGate[Risk Gate]
  RiskGate --> BrokerAdapter[Broker Adapter]
```

## 07. 사용자 화면 예시

```text
┌ Strategy Lab ───────────────┐
│ 기간: 2015-2025   수수료: 0.015% │
│ [백테스트 실행]  CAGR 9.4%      │
└─────────────────────────────┘
```

## 09. Trade-off

백테스트 1회 250ms, 파라미터 그리드 400개 탐색 시 약 100초. 과최적화 위험이 3배 커진다.

```python
pf = Portfolio.from_signals(close, entries, exits, fees=0.00015)
print(pf.sharpe_ratio())
```

## 14. 원문

- https://example.org/vectorlab/docs (조회일 2026-12-01)
- https://example.org/eventcore/architecture (조회일 2026-12-01)
