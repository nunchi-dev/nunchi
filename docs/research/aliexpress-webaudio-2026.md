# 알리익스프레스 무음 오디오 지문 (2026-08)

> 조사일: 2026-12-02 · 관련 계획서 절: §2, §4.5

## 요약

- 알리 홈페이지의 Alibaba 안티프로드 스크립트 2개가 live `AudioContext`로 무음 신호를 처리하고 FFT 결과를 해시했다. [확인]
- 구성은 2016년 측정 연구가 보고한 `cdn-net.com/cc.js`와 같고, 오실레이터 파형만 triangle에서 sawtooth로 바뀌었다. [확인] → [audio-fp-diversity-2021.md](audio-fp-diversity-2021.md)
- `ctx.close()`를 하지 않아 OS 오디오 출력이 계속 활성 상태였고, 블루투스 멀티포인트 전환이 막히면서 발각됐다. [확인]
- Firefox에서는 CPU 종류별 3개 값으로 수렴해 실효성이 거의 없다. [확인]

## 타임라인

| 날짜          | 사건                                                                                              | 신뢰도 |
| ------------- | ------------------------------------------------------------------------------------------------- | ------ |
| 2026-08-20    | Matt Callaghan 블로그 공개                                                                        | [확인] |
| 2026-08-20    | Tom Ritter(Firefox) 분석 글과 재현 페이지 공개                                                    | [확인] |
| 2026-08-24~28 | TNW, Malwarebytes, InfoQ, The Register 등 보도                                                    | [보도] |
| 2026-08       | Brave가 X에서 "녹음이 아니라 무음 신호 처리 결과를 측정한 것"이라고 설명하고 스크립트 차단을 알림 | [보도] |
| 2026-11-10    | Clubic 재검증                                                                                     | [보도] |

## 발견 경위 [확인]

- 멀티포인트 블루투스 헤드폰이 PC에서 휴대폰으로 전환되지 않았다. 알리 탭을 열어 두고 수 초간 아무것도 하지 않으면 발생했다.
- `AudioContext` 생성자와 `connect()`를 래핑해 추적한 결과, 페이지 유휴 상태에서 컨텍스트 2개가 `running` 상태로 `destination`에 연결돼 있었다.
- 일부 보도는 발견자를 "laserphile"이라는 필명으로 소개했다. 블로그 도메인(blog.laserphile.com)과 같으므로 동일인으로 보인다. [추론]

## 스크립트

| 파일          | 버전                              | 호스트                                        | 출처               |
| ------------- | --------------------------------- | --------------------------------------------- | ------------------ |
| `collina.js`  | `uab/1.140.0` (재검증 때 1.140.1) | assets.aliexpress-media.com                   | Callaghan, Clubic  |
| `fireyejs.js` | 1.231.67 / 1.231.69               | assets.aliexpress-media.com / aeis.alicdn.com | Callaghan / Ritter |

- 두 파일 모두 AWSC 디렉터리에서 서빙된다. AWSC는 Alibaba의 안티봇·안티프로드 제품군이다. [확인]
- baxia, UMID, `_uab_collina` 쿠키와의 관계는 어느 자료에도 나오지 않는다. [미확인]
- 두 버전 표기(1.231.67과 1.231.69)가 다른 빌드인지 호스트별 차이인지는 자료에 없다.

## 오디오 그래프 (fireyejs, Ritter 디옵퓨스케이션 기준) [확인]

```
AudioContext (live)  ← 스크립트당 1개, 페이지에 총 2개
  OscillatorNode, type = sawtooth   (frequency 지정 없음)
    → AnalyserNode                  (fftSize 기본값 → bin 1024개)
    → ScriptProcessorNode(4096, 입력 1ch, 출력 1ch)
    → GainNode, gain = 0
    → destination                   ← 실제 출력 장치
  osc.start(0)
```

- frequency를 지정하지 않으므로 스펙 기본값 440 Hz가 쓰인다. [배경지식]
- `collina.js`의 그래프는 Callaghan이 "비슷하다"고만 기술했다. 정확한 구성은 미확인이다.
- 미확인 항목: `smoothingTimeConstant`, sampleRate, 해시 함수, bin 구분자 값.

## 읽는 값과 처리 [확인: Ritter 재현 코드]

- 첫 `onaudioprocess` 이벤트에서 한 번만 `getFloatFrequencyData`로 1024개 bin을 읽고 핸들러를 해제한다.
- bin 값을 구분자로 이어 붙인 문자열을 해시한다. 해시 함수는 공개된 텍스트에 나오지 않는다.
- `baseLatency`와 `state`를 이어 붙인 값을 별도 키에 기록한다. 최종 해시에 들어가는지는 미확인이다.
- 1초 안에 콜백이 오지 않으면 타임아웃 표식을 기록한다.
- `ctx.close()`를 호출하지 않는다.
- 사용자 활성화: Ritter는 live 컨텍스트가 suspended를 벗어나려면 사용자 제스처가 필요하며 스크립트가 이전의 활성화 상태에 기대는 것으로 봤다. Callaghan은 유휴 상태에서도 `running`을 관찰했다. 두 관찰은 자료 안에서 정리되지 않았다.

## 같은 스크립트가 함께 수집한 항목 [확인: Callaghan]

canvas `toDataURL`, WebGL renderer·확장·셰이더 정밀도, 화면·뷰포트 크기, DPR, hardwareConcurrency, deviceMemory, plugins, 오디오·비디오 포맷 지원, WebRTC 동작, performance timing, 마우스·터치·포커스·스크롤 이벤트, 기기 모션·방향, 자동화 관련 속성.

- 결과는 직렬화하고 암호화한 뒤 `fetch()`나 `sendBeacon()`으로 Alibaba 텔레메트리에 보낸다. 엔드포인트 도메인은 공개되지 않았다.

## 블루투스 증상이 생긴 이유 [확인]

- gain이 0이어도 `destination`에 연결된 그래프는 계속 렌더링된다.
- OS는 그 프로세스의 오디오 세션을 활성으로 보고, 멀티포인트 헤드셋은 PC를 활성 소스로 유지한다.
- 미디어 요소가 없으므로 탭 음소거는 효과가 없다.
- 컨텍스트를 닫지 않아 탭이 열려 있는 동안 상태가 유지됐다.
- OS 수준에서 직접 측정한 자료는 없다. 위 설명은 발견자와 보도의 해석이다.

## 실효성 [확인: Ritter]

- Firefox 118(2023-09)에서 Web Audio 출력을 상수로 만들었다(bug 1358149).
- 남은 차이는 CPU 수준 3종이다: x86/x64 non-FMA, x64 FMA, ARM NEON.
- Firefox 사용자 99.24%가 이 3개 값 중 하나다. 0.76%는 수집 실패로 0이 나왔다. 나머지 23개 값은 전 세계 48명이다(원인은 불량 RAM이나 CPU 버그 등으로 추정할 뿐 확인되지 않음).
- FMA 버킷을 non-FMA 버킷으로 합치는 작업(bug 2036977)이 진행 중이고, NEON까지 합치는 작업(bug 2040494)은 아직 시작되지 않았다.
- Ritter는 Web Audio 지문이 거의 쓸모없다고 평가했다. Chrome은 오래전에 대략 상수화됐지만 CPU 아키텍처는 여전히 드러날 것으로 추정했다(추정이며 확인 아님).
- 상용 서비스도 오디오 비중이 낮다. Fingerprint Pro는 AudioContext 값이 바뀌어도 방문자 ID를 유지했다(→ [server-side-fp-www26.md](server-side-fp-www26.md)). Mozilla 순위에서 오디오는 FP Pro 기준 Windows 14위였다(→ [mozilla-ccs2026.md](mozilla-ccs2026.md)).

## 브라우저·차단 도구 대응

| 대상          | 내용                                                                                                                          | 신뢰도        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Brave         | 두 스크립트를 기본 차단. farbling 시드는 세션·사이트(eTLD+1)·저장소 단위. 오디오 전용 알고리즘은 확인한 위키 페이지에 없음    | [확인]/[보도] |
| Safari        | AFP가 AudioBuffer 샘플마다 노이즈 주입                                                                                        | [보도]        |
| uBlock Origin | 두 스크립트를 막는 필터 규칙 2개로 해결(규칙 원문은 자료에 없음). 차단하면 CAPTCHA가 늘거나 로그인·결제에 문제가 생길 수 있음 | [보도]        |

## 재검증 (Clubic, 2026-11-10) [보도]

- `collina.js` 1.140.1은 여전히 로드된다.
- Chrome 156 클린 세션에서 오디오 관련 인터페이스 14개를 감시했지만 약 6분간 호출이 없었다. `fireyejs.js`는 로드되지 않았다.
- OS와 유휴 조건은 기사에 없다. 오디오 코드가 제거됐는지 조건부로 바뀌었는지는 알 수 없다.

## 보도 간 불일치

| 항목                | 원문 (Callaghan, Ritter)   | InfoQ 코드      |
| ------------------- | -------------------------- | --------------- |
| 오실레이터          | sawtooth, frequency 미지정 | triangle 10 kHz |
| DynamicsCompressor  | 없음                       | 있음            |
| ScriptProcessorNode | 있음 (4096, 1, 1)          | 없음            |
| 컨텍스트 수         | 2                          | 1               |

- InfoQ 코드의 파라미터는 FingerprintJS 계열의 고전 오디오 지문과 같다. 범용 예제를 옮긴 것으로 보인다. [추론]

## 툴킷 시사점 (계획서 §2.5)

- 안정 지문은 OfflineAudioContext + DynamicsCompressor 방식으로 수집한다(부작용 없음, 안정성 최고).
- live 컨텍스트는 속성만 읽고 즉시 닫는다.
- 알리 방식 재현은 연구 모드에서만 실행하고, FFT 값이 흔들리므로 여러 번 실행해 최빈값을 쓴다.
- 모든 `AudioContext`가 닫혔는지 확인하는 회귀 테스트를 둔다.

## 출처

- Callaghan: https://blog.laserphile.com/2026/08/aliexpress-webpage-keeping-multipoint.html
- Ritter 분석: https://ritter.vg/blog-webaudio_alibaba.html
- Ritter 재현 페이지: https://ritter.vg/misc/ff/webaudio-alibaba.html
- TNW: https://thenextweb.com/news/aliexpress-webaudio-fingerprinting-bluetooth-multipoint-collina-fireyejs
- InfoQ: https://infoq.com/news/2026/08/alibaba-audio-fingerprinting
- Malwarebytes: https://www.malwarebytes.com/blog/privacy/2026/08/aliexpress-caught-using-silent-audio-to-fingerprint-visitors-browsers
- Clubic 재검증: https://clubic.com/actualite-638410-comment-un-bug-bluetooth-a-revele-le-fingerprinting-audio-d-aliexpress.html
- Brave 위키: https://github.com/brave/brave-browser/wiki/Fingerprinting-Protections
- 미확인(접근 불가): https://cybernews.com/security/aliexpress-alibaba-audio-systems-tracking/
