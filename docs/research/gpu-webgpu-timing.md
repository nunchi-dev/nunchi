# GPU·WebGPU 지문 (타이밍 측정과 adapter 정보)

> 조사일: 2026-12-02 · 관련 계획서 절: §3, §4.4 R8·R9

## DrawnApart (Laor 외, NDSS 2022)

- **메커니즘** [확인]: WebGL2 정점 셰이더에서 `gl_VertexID`로 고른 한 점만 지연시킨다. 그러면 `drawArrays` 시간이 실행 유닛(EU) 하나의 속도를 반영한다. EU별 타이밍 트레이스가 지문이다. WebGL 스택의 작업 할당이 대체로 예측 가능하다는 점에 기댄다. compute API는 쓰지 않는다.
- **수집 데이터**
  - 트레이스 1개 = 1,024회 반복, CNN 입력용으로 32×32로 변형 [요약]
  - 타이밍 방식 3종: 온스크린(rAF + `performance.now`), 오프스크린(`convertToBlob` 주변 CPU 시간, 크라우드 연구에 사용), GPU(disjoint timer query) [확인/요약]
- **분류기**: 실험실은 Random Forest, 실사용은 CNN + triplet loss 후 kNN(few-shot 등록)
- **수집 시간**: 트레이스당 중앙값 1.6초, 지문당 7회 반복으로 약 12초. 실험실 정확도는 약 2초에서 포화 [요약, 미검증]
- **실험실 결과** [확인: 표 I]: 9개 하드웨어 클래스 88대. 예: Gen 3 HD2500 10대 온스크린 93.0±0.3%(기준 10%), GTX1650 GPU 타이머 95.8±0.9%, M1 Mac mini GPU 타이머 73.1±0.7%(기준 25%)
- **크라우드 결과** [요약]: 2,550대, 지문 370,392개, 7개월(AmIUnique 확장으로 수집). 단독 top-1 23.33%, top-5 47.23%, top-10 58.83%
- FP-Stalker와 결합하면 추적 기간이 최대 67% 늘어난다 [확인: 초록]
- 코드: https://github.com/drawnapart/drawnapart

## AtomicIncrement (Hohentanner, Kemmerzell, Florschütz; WiSec 2025) [초록만]

- WebGPU compute 셰이더의 스케줄링 동작으로 기기를 식별한다. 정확도가 높고 계산 부담이 낮다고 주장한다.
- 500대 중 70%를 재식별했다. 지문 200만 개 이상으로 다양한 기기 조건에서 정확도가 안정적임을 보였다.
- 수집 시간, 셰이더 구성, 코드 공개 여부는 미확인이다(ACM 본문 403).
- DOI 10.1145/3734477.3734700

## LockedApart (2025 포스터, uASC) [미확인]

- WebGPU 스레드 간 경합을 측정한다. DrawnApart보다 최대 310배 빠르고 1.8배 정확하다고 주장한다(검색 요약 기준).
- 원문 페이지가 접근 차단돼 읽지 못했다. 코드가 GitHub에 공개됐다고 하나 확인하지 못했다.

## WebGPU-SPY (arXiv 2401.04349, 2024) — 범위 밖

- WebGPU로 GPU 캐시 부채널 공격을 한다. 공격 기법이므로 툴킷에서 제외한다.

## adapter 정보와 브라우저 대응

### Brave 1.93 (2026-08-13, 데스크톱·Android 기본 켬) [확인]

- WebGL UNMASKED vendor·renderer를 모든 사용자에게 같은 일반 문자열로 바꾼다(이슈 55443).
- WebGPU adapter 정보를 비운다. 수정 전 Brave 1.90.122(Chromium 148)에서는 `requestAdapter().info`가 vendor `apple`, architecture `metal-3`, subgroupMinSize 32를 반환했다. 수정 후 vendor와 architecture는 빈 값이다(이슈 55677, PR brave-core#36817).
- WebGL 확장 목록을 farbling한다. 고정된 가짜 목록 21개 중에서 고른다. 블로그는 세션·사이트(eTLD+1)·저장소 단위라고 하고, 이슈는 사이트 세션 동안 고정된다고 한다. 두 사이트의 해시가 같을 확률은 1/441이다(이슈 55858).
- WebGPU 확장 무작위화는 예정이다(이슈 56510).
- 타이머 해상도나 DrawnApart류 타이밍 채널에 대한 대응은 언급이 없다.

### 그 밖의 브라우저

- Firefox는 WebGPU vendor·architecture를 제거한다는 언급이 있다(Brave 이슈 코멘트, 미검증).
- Mozilla 3단계(실험)에서 WebGL vendor·renderer를 상수로 만든다. → [mozilla-ccs2026.md](mozilla-ccs2026.md)
- Mozilla 부록 G 기준으로 WebGPU limits·features를 수집하는 상용 모델은 Fingerprint Pro와 Signifyd다(Akamai 아님).

## 툴킷 시사점 (계획서 §4.4 R8·R9)

- R8: adapter 정보가 비어 있으면 Brave 1.93 이상이나 Firefox의 신호로 기록한다. limits와 features는 계속 수집한다.
- R9: DrawnApart 공개 코드로 기준 구현을 만든다. AtomicIncrement와 LockedApart는 원문을 확보한 뒤 구현한다.
- GPU 신원 문자열이 가려지는 추세이므로 타이밍·성능 기반 신호의 상대적 가치가 오른다.

## 출처

- Brave 1.93: https://brave.com/privacy-updates/38-webgl-webgpu-fingerprinting-protections
- Brave 이슈: https://github.com/brave/brave-browser/issues/55677 · https://github.com/brave/brave-browser/issues/55858
- DrawnApart: https://arxiv.org/abs/2201.09956
- AtomicIncrement: https://cris.fau.de/publications/348779971
- LockedApart: https://ojs.ub.rub.de/index.php/uASC/article/view/12008
