# 오디오 지문의 원조 기법(2016)과 안정성·다양성 연구(2021)

> 조사일: 2026-12-02 · 관련 계획서 절: §2.3, §4.5

## 1. Englehardt & Narayanan, "Online Tracking: A 1-million-site Measurement and Analysis" (CCS 2016) [확인: 6.4절, 부록 12]

실사용 환경에서 오디오 지문을 처음 대규모로 보고했다. 측정은 Firefox 41로 했다.

| 구성    | 사용 스크립트                         | 그래프                                                                                                                      | 지문                                          |
| ------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| live    | `*.cdn-net.com/cc.js`                 | triangle 오실레이터 → AnalyserNode → ScriptProcessorNode → GainNode(gain 0, 출력 무음화) → AudioContext destination(스피커) | `onaudioprocess`에서 읽은 FFT 값을 SHA-1 해시 |
| offline | `client.a.pxi.pub`, `js.ad-score.com` | sine 오실레이터 → DynamicsCompressor → OfflineAudioContext 버퍼                                                             | 버퍼 값 합계의 해시                           |

- 가장 단순한 경우는 AudioContext와 OscillatorNode 존재 여부만 1비트로 쓰는 스크립트였다(Liverail).
- 같은 기기에서 브라우저 3종의 FFT 값이 서로 달랐고, 각 브라우저 안에서는 여러 번 확인해도 일정했다.
- **2026년 알리 방식은 이 live 구성과 같고 오실레이터 파형만 sawtooth로 바뀌었다.** → [aliexpress-webaudio-2026.md](aliexpress-webaudio-2026.md)

## 2. "A Study of Feasibility and Diversity of Web Audio Fingerprints" (arXiv 2107.14201, 2021)

### 데이터 [확인]

- 참가자 2,093명, 지문 벡터 7종, 벡터마다 30회 반복.
- 벡터: DC(Offline + DynamicsCompressor), FFT, Hybrid(DC+FFT), Custom, Merged, AM, FM.

### 결과 [확인]

- 전체에서 서로 다른 지문은 **95개**뿐이었다.
- 30회 반복 중 사용자당 서로 다른 값의 수(표 1):

| 벡터   | 최대 | 평균  |
| ------ | ---- | ----- |
| DC     | 1    | 1.0   |
| FFT    | 21   | 1.807 |
| Hybrid | 18   | 2.082 |
| Custom | 18   | —     |
| Merged | 21   | —     |
| AM     | 26   | 4.284 |
| FM     | 24   | 4.334 |

- DC는 2,093명 모두 30회 동안 값 1개로 완전히 안정적이었다.
- Hybrid와 DC의 차이는 FFT뿐이므로, 저자들은 FFT 계산을 불안정의 원인으로 지목했다.
- Chrome 계열이 Firefox보다 훨씬 불안정했다. AM 지문이 하나만 나온 브라우저가 Chrome은 0.2% 미만(3개), Firefox는 97.5% 이상이었다.
- 차이의 주원인은 브라우저 개발사마다 다른 Web Audio 구현이다.

### 요약으로만 확인한 내용 [요약, 미검증]

- 브라우저 코드가 OS보다 중요한 구분 요인이라는 결론
- `baseLatency` 고유값 10종(60%가 0.01초)
- 기본 sampleRate가 48 kHz인 사용자 76.8%, 44.1 kHz 22.7%(지문 차이의 원인으로 다루지는 않음)

### 맥락

- 이 연구는 Firefox 118의 Web Audio 정규화(2023-09) 이전이다. 지금의 Firefox는 CPU 종류별 3개 값으로 더 수렴했다(Ritter). → [browser-defenses.md](browser-defenses.md)

## 툴킷 시사점 (계획서 §2.3, §4.5)

- 안정 지문에는 DC 방식(A1)을 쓴다.
- FFT 방식(A5, 알리 재현)은 3~5회 실행해 최빈값을 쓴다.
- 오디오 지문의 다양성 자체가 낮으므로 단독 식별자로는 부적합하다. CPU·브라우저 계열 판별과 교차검증에 쓴다.
- `baseLatency`와 sampleRate는 별도 신호로 수집할 가치가 있다(값의 종류는 적지만 출력 장치·OS 오디오 스택을 반영). [추론]

## 출처

- Englehardt & Narayanan (CCS 2016): https://www.cs.princeton.edu/~arvindn/publications/OpenWPM_1_million_site_tracking_measurement.pdf
- 2021 연구: https://arxiv.org/abs/2107.14201
