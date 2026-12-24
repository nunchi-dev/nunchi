# Nunchi — 클라이언트 지문 수집 툴킷 조사 결과 및 구현 계획서

> 작성일: 2026-12-02 · 문서 상태: 초안 v3 (리서치 노트, 이름·모노레포·재현성·병렬 트랙 반영)
> 범위: 웹 브라우저 클라이언트(데스크톱·모바일). 서버측 네트워크 계층 + 클라이언트 JS + 상호작용 + 동의 기반 고권한 API
> 표기: **[확인]** 원문·1차 자료로 확인 · **[보도]** 2차 보도 기준 · **[추론]** 이 문서의 분석/가설, 구현 단계에서 검증 필요
> 근거 자료: [research/](research/README.md) — 출처별 세부 수치, 표, 자료 간 충돌, 읽은 방식

---

## 0. 요약

**목표**: 접속한 클라이언트에서 지문으로 쓸 수 있는 신호를 빠짐없이 수집하고, 신호별 식별력·안정성을 평가한 뒤, 여러 계층의 식별자를 만들고 위·변조를 탐지하는 툴킷.

**알리익스프레스 사례에서 확인한 것** (2026-08, 상세는 §2)

- 원리 자체는 새롭지 않다. live `AudioContext`에서 `sawtooth` 오실레이터 → `AnalyserNode` → `ScriptProcessorNode(4096)` → `GainNode(0)` → `destination`을 연결하고, 첫 `onaudioprocess`에서 `getFloatFrequencyData` 1024 bin을 읽어 해시한다. **[확인]** 2016년 Englehardt·Narayanan이 실사용 환경에서 보고한 `cdn-net.com/cc.js`의 구성(triangle 오실레이터 → AnalyserNode → ScriptProcessorNode → GainNode(0) → destination)과 같고, 오실레이터 파형만 다르다(2016년 논문 부록 12).
- 발각된 이유는 구현 결함이다. `ctx.close()`를 호출하지 않아 OS 오디오 출력이 계속 활성 상태로 남았고, 블루투스 멀티포인트 헤드폰이 휴대폰으로 전환되지 못했다. **[확인]**
- 실효성은 낮다. Firefox에서는 출력이 CPU 종류별 3개 값으로 수렴하고(사용자 99.24%), Firefox 엔지니어는 "거의 쓸모없다"고 평가했다. **[확인]** 오디오의 실질적 가치는 **CPU 아키텍처 판별, 노이즈 주입 탐지, 다른 신호와의 교차검증**이다.
- 툴킷 반영: 같은 정보를 `OfflineAudioContext`로 부작용 없이 수집한다. live 전용 정보(sampleRate, baseLatency, outputLatency, maxChannelCount, 초기 state)는 생성 즉시 읽고 바로 닫는다. 알리 방식 재현은 연구 모드에서만 실행하며, 컨텍스트 해제를 회귀 테스트로 강제한다.

**2025~2026 연구가 주는 설계 원칙** (상세는 §3)

1. **소수 신호가 식별력 대부분을 차지한다.** Fingerprint Pro 모델은 수집하는 50개 이상 중 8개, Signifyd는 80개 이상 중 9개로 자기가 고유하다고 판정한 사용자의 80%를 식별한다(Mozilla 외, CCS 2026, Firefox 사용자 약 2,500만 명). FP Pro 기준 상위 신호는 폰트 탐지 → WebGL renderer → Canvas → 타임존 이름 → CSS 시스템 색상 → 가용 해상도 → Accept-Language → UA → 음성 합성 목록 → CPU 코어 수 순이다. 어떤 신호도 혼자서는 사용자의 1.2% 미만만 식별한다. 핵심은 조합이다.
2. **상용 서비스는 클라이언트 해시 하나로 식별하지 않는다.** Fingerprint Pro는 원시 속성을 서버로 보내고, 1년짜리 1P 쿠키, IP /24 접두사, 속성 유사도로 퍼지 매칭한다. 캔버스·폰트처럼 엔트로피가 높은 신호는 가중치가 낮고, 색심도·코어 수·화면 크기·GPU 같은 안정 속성은 일치해야 한다. 쿠키가 남아 있으면 브라우저·OS·IP가 모두 바뀌어도 같은 ID가 나온다. 오픈소스 해시가 서로 다른 합성 지문 2,000개 중 24~33%가 같은 방문자로 병합됐다(WWW '26, §3.3).
3. **프라이버시 브라우저는 상위 신호를 정규화하거나 무작위화한다.** Brave 1.93, Firefox 118→145, Safari AFP가 해당한다. 그래도 IP가 그대로면 서버측 퍼지 매칭이 Firefox ETP Strict, Brave, 캔버스 차단 확장을 뚫었다(WWW '26). 툴킷은 "노이즈가 있다는 사실" 자체를 신호로 쓰고, IP·네트워크 계층 신호의 비중을 높인다.
4. **엔트로피와 작은 표본은 오판을 부른다.** Shannon 엔트로피와 Simpson 지수 모두 신호 하나를 뺐을 때의 실제 영향(SMR)을 예측하지 못했다. 고유 비율은 사용자가 약 400만 명을 넘어서야 안정됐다. 평가는 OS별로 나누고 표본 크기를 함께 보고한다(Mozilla).

**구현 구성**: 프로젝트 이름은 **Nunchi**(눈치)이고, 모든 구성요소를 단일 모노레포에 둔다(§6.6).

- 구성: TypeScript 수집 SDK + Go 수집 서버(TCP/TLS/HTTP2/HTTP3 캡처, STUN/TURN, 권한 DNS) + Python 분석 + 재현성 도구 + ClickHouse/PostgreSQL + 데모·리포트 UI
- **재현성 원칙**: 모든 관측을 원시 증거 번들로 손실 없이 저장한다. 파생값(해시·지문·판정)은 언제든 다시 계산하고, 파이프라인 리플레이와 에뮬레이터 재생성으로 검증한다(§6.7).
- **병렬 구현**: 계약(신호 레지스트리·스키마)을 먼저 고정한 뒤 8개 트랙을 동시에 진행한다(§9.1). 순차로 하면 1~2인 기준 약 16주 걸리는 일정이다.
- 공개·홍보 전략: 별도 비공개 문서로 관리한다.

---

## 1. 목적·범위·원칙

### 1.1 목적

1. **수집**: 지문에 쓸 수 있는 모든 신호를 원시값 그대로 수집한다. 정규화값과 해시도 함께 보존한다.
2. **평가**: 신호별 고유 비율, Simpson 지수, 엔트로피, 시간 안정성, 수집 성공률, 수집 비용(ms)을 측정한다.
3. **식별**: 4개 계층의 식별자를 만든다. 브라우저 지문, 기기(크로스브라우저) 지문, 네트워크 지문, 서버가 할당하는 방문자 ID.
4. **탐지**: 봇·자동화·헤드리스, 안티디텍트 브라우저, VM·RDP·에뮬레이터, VPN·프록시·Tor, 프라이버시 보호 기능(Brave farbling, Firefox RFP/FPP, Safari AFP).
5. **리포트**: 방문자 본인용 "내 지문" 화면(AmIUnique·CreepJS 형태)과 연구자용 대시보드.
6. **재현**: 모든 관측을 원시 증거로 저장한다. 그래서 파생 결과를 비트 단위로 다시 계산하고, 저장된 세션을 파이프라인에 리플레이하거나 고정된 에뮬레이터 환경에서 다시 수집해 같은 결과가 나오는지 검증할 수 있다(§6.7).

### 1.2 비목표 (구현하지 않음)

- 브라우저 취약점이나 마이크로아키텍처 부채널(Spectre류, JS 캐시 Prime+Probe, WebGPU-SPY) 악용
- 권한 프롬프트 우회, 사용자가 삭제한 식별자의 재생성(evercookie식 respawning)
- 앱 계정과 웹 방문을 결합하기 위한 localhost 통신(2025년 Meta·Yandex 사례)
- 키 입력 **내용** 수집. 행동 생체는 타이밍과 키 분류만 수집한다.
- 안티디텍트·스푸핑 부품: 저장하거나 합성한 지문을 제3자 사이트나 서비스에 내보이는 기능. 그런 값을 심는 브라우저 API 심과 주입, 그 값을 내보이는 브라우저 자동화, 값을 와이어 바이트로 만드는 직렬화기, 벤더의 실제 ID 재현이 여기에 든다. 환경 에뮬레이터는 오프라인 분석용으로만 둔다(§6.9). 우리 파이프라인을 시험하는 고정 브라우저 러너(루프백, 네트워크 없음)와, 실제 값 그대로 사이트를 관찰하는 Radar 크롤러는 이 항목에 들지 않는다.

### 1.3 수집 계층(Tier)

| Tier   | 정의                                      | 대표 항목                                                                      | 기본값         |
| ------ | ----------------------------------------- | ------------------------------------------------------------------------------ | -------------- |
| **T0** | 패시브, JS 불필요(서버측)                 | IP·ASN, TCP SYN, TLS ClientHello, HTTP/2·3 프레임, 헤더, DNS 리졸버            | ON             |
| **T1** | JS, 권한·제스처 불필요, 부작용 없음       | navigator, 화면, Intl, CSS, Canvas, WebGL/WebGPU, OfflineAudio, 폰트, 코덱     | ON             |
| **T2** | 사용자 상호작용 또는 시간 필요            | 행동 생체, live AudioContext 속성, 게임패드, 모션 센서(Android)                | 제스처 후 ON   |
| **T3** | 기능별 명시 동의 필요(대개 권한 프롬프트) | 미디어 장치 라벨, 위치, Local Font Access, 화면 상세, MIDI, 로컬 네트워크(LNA) | OFF(옵트인)    |
| **T4** | 연구 전용·고비용·고위험                   | GPU 타이밍(수 초~십수 초), 확장 프로그램 프로빙, 알리 방식 재현                | OFF(연구 모드) |

---

## 2. 사례 분석: 알리익스프레스 "무음 오디오" 지문 (2026-08)

> 세부 근거: [research/aliexpress-webaudio-2026.md](research/aliexpress-webaudio-2026.md), [research/audio-fp-diversity-2021.md](research/audio-fp-diversity-2021.md)

### 2.1 경위

- **2026-08-20** 개발자 Matt Callaghan이 블로그에 공개했다. 멀티포인트 블루투스 헤드폰이 PC에서 휴대폰으로 전환되지 않는 문제였고, 알리 탭을 열어 둔 채 수 초간 아무것도 하지 않으면 발생했다. 그는 `AudioContext` 생성자와 `connect()`를 래핑해 원인을 추적했다. **[확인]**
- **스크립트**: Alibaba의 AWSC(안티봇·안티프로드) 디렉터리에 있는 두 파일이다. **[확인]**
  - `collina.js` (`uab/1.140.0`)
  - `fireyejs.js` (Callaghan 기준 1.231.67 @ `assets.aliexpress-media.com`, Ritter 기준 1.231.69 @ `aeis.alicdn.com`)
- **Firefox 엔지니어 Tom Ritter**가 `fireyejs`를 디옵퓨스케이션해 재현 페이지와 분석 글을 공개했다. **[확인]**
- **2026-11 Clubic 재검증**: `collina.js` 1.140.1은 여전히 로드되지만, Chrome 156 클린 세션에서 약 6분간 오디오 호출이 없었고 `fireyejs.js`는 로드되지 않았다. 오디오 부분이 제거됐거나 조건부로 바뀐 것으로 보인다. **[보도]**

### 2.2 기술 구조 (Ritter 디옵퓨스케이션 기준, fireyejs) **[확인]**

```
AudioContext (live, 스크립트당 1개 → 페이지에 2개)
  OscillatorNode  type="sawtooth"   (frequency 미설정 → 스펙 기본값 440 Hz)
    → AnalyserNode                  (fftSize 기본 2048 → frequencyBinCount 1024)
    → ScriptProcessorNode(4096, 1, 1)
    → GainNode  gain.value = 0
    → ctx.destination               ← 실제 출력 장치에 연결
  osc.start(0)

첫 onaudioprocess 이벤트에서 1회:
  analyser.getFloatFrequencyData(new Float32Array(1024))
  → 각 bin 값을 구분자로 이어 붙인 문자열 → 해시 (해시 함수는 원문에 미공개)
별도 기록: ctx.baseLatency + "+" + ctx.state
1초 안에 콜백이 없으면 "AcTimeOut" 기록 (setTimeout 1000ms)
ctx.close() 호출 없음
```

- **collina.js의 그래프**는 Callaghan이 "유사한 그래프"라고만 기술했다. 정확한 구성은 미확인이다.
- **블루투스가 막힌 이유**: gain이 0이어도 `destination`에 연결된 그래프는 계속 렌더링된다. OS는 해당 프로세스의 오디오 세션을 활성으로 간주하고, 멀티포인트 헤드셋은 PC를 활성 소스로 유지한다. 미디어 요소가 없으므로 탭 음소거도 효과가 없다. `close()`를 하지 않았기 때문에 컨텍스트가 탭이 살아 있는 동안 유지됐다. **[확인]**
- **값이 기기마다 달라지는 원인**
  - 브라우저의 Web Audio 구현: 밴드리밋 wavetable 오실레이터, FFT 구현, Blackman 윈도, dB 변환 **[추론]**
  - CPU 부동소수점 경로: FMA 유무, x86 SSE/AVX 대 ARM NEON. Firefox에서는 이것만 남았다. **[확인]**
  - live 컨텍스트의 `sampleRate`는 출력 장치 설정(44.1/48 kHz 등)을 따른다. 같은 440 Hz라도 bin 위치와 값이 달라질 수 있다. **[추론]**
  - 첫 `onaudioprocess`까지 렌더링된 양(타이밍)에 따라 값이 흔들릴 수 있다. **[추론]**
- **같은 스크립트가 함께 수집한 신호** (Callaghan) **[확인]**: canvas `toDataURL`, WebGL renderer·확장·셰이더 정밀도, 화면·뷰포트 크기, DPR, hardwareConcurrency, deviceMemory, plugins, 오디오·비디오 포맷 지원, WebRTC 동작, performance timing, 마우스·터치·포커스·스크롤 이벤트, 기기 모션·방향, 자동화 관련 속성. 결과는 직렬화·암호화한 뒤 `fetch()`나 `sendBeacon()`으로 Alibaba 텔레메트리에 전송한다. 엔드포인트 도메인은 공개되지 않았다.

### 2.3 실효성 평가

| 브라우저 | 상태                                                                                                                                                                                                                              | 근거                  |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Firefox  | 118(2023-09)부터 Web Audio 출력 상수화(bug 1358149). 남은 차이는 CPU 수준 3종(x86/x64 non-FMA, x64 FMA, ARM NEON). 사용자 99.24%가 3개 값, 0.76%는 0(수집 실패), 그 외 23개 값은 전 세계 48명. FMA 버킷 통합(bug 2036977) 진행 중 | **[확인]** Ritter     |
| Chrome   | "오래전에 대략 상수화됐지만 CPU 아키텍처는 여전히 샐 것"                                                                                                                                                                          | Ritter의 추정         |
| Safari   | AFP가 AudioBuffer 샘플마다 노이즈를 주입(2D Canvas·WebGL readback도 동일). 17은 사설 브라우징, 26부터 전체 브라우징 기본                                                                                                          | **[보도]**            |
| Brave    | 해당 스크립트 차단 + farbling. 시드는 세션·사이트(eTLD+1)·저장소 단위                                                                                                                                                             | **[확인]** Brave wiki |

**방식별 안정성** (2021 연구 "A Study of Feasibility and Diversity of Web Audio Fingerprints", 사용자 2,093명 × 방식 7종 × 30회 반복) **[확인]**

- 전체 사용자에서 서로 다른 오디오 지문은 **95개**뿐이었다.
- Offline + DynamicsCompressor(DC) 방식은 30회 반복 동안 모든 사용자가 **값 1개로 완전히 안정**적이었다.
- FFT(AnalyserNode)를 쓰는 방식은 반복마다 값이 흔들렸다. 사용자당 최대 21개 값이 나왔고, 특히 Chrome 계열이 Firefox보다 훨씬 불안정했다. 저자들은 FFT 계산을 불안정의 원인으로 지목했다.
- 상용 서비스에서도 비중이 낮다. Fingerprint Pro는 AudioContext 값이 바뀌어도 방문자 ID를 유지했고(WWW '26), Mozilla 순위에서 오디오 지문은 FP Pro 기준 Windows 14위, Android 17위, macOS 20위였다.
- 즉 알리가 쓴 live FFT 방식은 **식별력도 낮고 안정성도 나쁜** 축에 속한다. 툴킷의 안정 지문에는 DC 방식(A1)을 쓰고, FFT 방식(A5)은 여러 번 실행해 최빈값을 취한다.

**결론**: 오디오 신호는 다음 용도로 쓴다.

1. CPU 아키텍처·FMA 클래스 판별
2. 노이즈 주입 탐지(2회 실행 결과 비교 → 프라이버시 브라우저·안티디텍트 식별)
3. 교차검증(예: UA-CH `architecture=arm`인데 오디오 클래스가 x64-FMA면 위조)
4. Chrome 계열 사용자에서의 보조 엔트로피

### 2.4 보도 간 불일치

- InfoQ가 게재한 "triangle 10 kHz + DynamicsCompressor" 코드는 원문(Callaghan, Ritter)과 다르다. 이 파라미터는 FingerprintJS 등에서 널리 쓰는 고전적 오디오 지문(OfflineAudioContext, threshold −50, knee 40, ratio 12, attack 0, release 0.25)과 같다. 범용 예제를 옮겨 쓴 것으로 보인다. **[추론]**
- 툴킷은 두 방식을 각각 별도 수집기로 구현하고 결과를 비교한다(§4.5 A1, A5).

### 2.5 툴킷 반영 사항

1. **A1/A2 Offline (기본, T1)**: `OfflineAudioContext`로 고전 방식과 변형을 수집한다. 출력 장치를 쓰지 않으므로 부작용이 없다.
2. **A4 live 속성 (T2)**: 사용자 제스처 뒤에 `AudioContext`를 생성해 속성만 읽고, 오실레이터를 시작하지 않은 채 즉시 `close()`한다. 초기 `state`도 신호로 기록한다. 생성 직후에 읽으므로 제스처 뒤에도 생성 중에 렌더링을 시작하는 엔진(Chromium)에서만 `running`이다(4.5 해석). 제스처 뒤에는 컨텍스트 자체가 시작되어 출력 장치가 열리므로 `finally`의 `close()`가 필수다.
3. **A5 알리 재현 (T4)**: 그래프를 그대로 재현하되 사용자 제스처 후에만 실행한다. 1회 읽은 뒤 `osc.stop()` → `disconnect()` → `ctx.close()`를 반드시 실행한다.
4. **회귀 테스트 "블루투스 멀티포인트 테스트"**: SDK 실행 후 N초 안에 모든 `AudioContext`가 `closed` 상태인지 생성자 래핑으로 계측한다. OS 오디오 세션 표시와 실제 멀티포인트 헤드셋으로도 확인한다(§10).

---

## 3. 2025~2026 연구·방어 동향과 시사점

| 연구·사건                                                                                                              | 핵심 내용                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 툴킷 시사점                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Mozilla 외, CCS 2026** "Large-Scale Measurement and Real-World Mitigation of Web Browser Fingerprinting in the Wild" | Firefox 약 2,500만 브라우저 텔레메트리(2026-03~04, 특성 133개 → 측정값 708개). 상용 스크립트(Fingerprint Pro·Signifyd·Akamai)를 역공학해 재현. 기준 고유 비율 FP Pro 75.65%, Signifyd 60.88%, Akamai 18.16%. 주요 원인: Windows 설치 폰트(Office·Adobe), macOS Dock 크기 슬라이더, Android 시스템 로캘과 Material You 색상, Linux 테마. 순위 원표는 §3.1                                                                                                                                     | 상위 신호를 우선 구현. OS별로 분리 평가. Simpson 지수와 SMR 지표 채택                                                                    |
| Firefox 보호 단계 (위 논문 + Mozilla 발표)                                                                             | 118: 폰트 축소 목록, Math 함수, Web Audio 수학 정규화. **145(2025-11-11, "2단계")**: 폰트, 하드웨어 정보, 터치 능력, CPU 코어 수(논문 부록 기준 4/8 버킷화), 가용 해상도(작업표시줄·Dock 크기) 제한. 논문 부록은 이 단계를 143으로 표기. 157(실험): WebGL vendor 상수, 저장소 quota 상수. 검토 중: 소프트웨어 렌더 Canvas, Accept-Language·타임존 축약 → FP Pro 모델 고유 비율 75.65% → 46.79%. **기본 적용은 사설 브라우징과 Strict ETP이고, 작업표시줄·Dock 크기 숨김만 모든 모드에 적용** | Firefox에서 이 신호들이 버킷값으로 보이면 "정규화됨" 플래그를 세우고 가중치를 낮춤. 일반 모드 Firefox는 여전히 대부분의 신호가 살아 있음 |
| **Luo·Ritter·Savage·Voelker, WWW '26** "Understanding Server-side Commercial Fingerprinting"                           | 주요 벤더 8곳 중 6곳(Akamai, Fingerprint Pro, Imperva, Adscore, Sift, Human Security)이 원시 속성을 서버로 전송. 연구진이 FP Pro 유료 고객으로 가입해 그레이박스 실험: 쿠키가 최우선이고, IP가 /24를 벗어나면 매칭이 엄격해지며, 고엔트로피 속성은 가중치가 낮음. TLS·HTTP/2 지문은 논문 범위 밖(§3.3)                                                                                                                                                                                       | 원시값 수집과 서버 매칭 구조 채택(§5.5). 정확 해시 고유성과 퍼지 연결 고유성을 둘 다 보고                                                |
| **Luo 외, IMC 2025** "Canvassing the Fingerprinters"                                                                   | 상위 2만 사이트의 12.7%, 롱테일 사이트의 9.9%가 캔버스 지문 사용(2016년 1.6%). 벤더 비중: Akamai 23%, FingerprintJS 22%, mail.ru 12%. 가장 흔한 캔버스 6종이 상위 지문 사이트의 70%를 차지. 45%가 같은 캔버스를 두 번 그려 무작위화를 탐지하지만, 세션 동안 고정된 노이즈(Firefox)는 못 잡음. 스크립트 약 절반이 1P로 서빙되어 차단 목록을 피함                                                                                                                                              | 캔버스 변형 세트와 노이즈 탐지 설계에 반영(§4.4 R1)                                                                                      |
| **CISPA, NDSS 2025** "Cascading Spy Sheets"                                                                            | **JS 없이 CSS만으로** 지문 수집. `@container` 크기 쿼리(글리프 상대 단위로 폰트 탐지), `calc()`·삼각함수 연산 결과(OS, CPU 아키텍처, 32/64비트까지), `@supports`(주요 릴리스 922개 중 76%가 고유한 기능 집합), `env()`, 속성 기본값, 선택자(확장 탐지)를 조건부 리소스 로드로 전송. 브라우저·OS 구성 49개(쌍 1,176개) 중 97.95%의 쌍을 구분. 메일 클라이언트 8곳에서 동작. PoC 공개                                                                                                          | No-JS 수집기(§4.3 C6). JS로 보고된 값과 교차검증하는 수단으로도 사용                                                                     |
| **AtomicIncrement, WiSec 2025**                                                                                        | WebGPU compute 셰이더의 atomic 스케줄링으로 GPU 식별. 500대 중 70% 재식별, 지문 200만 개 이상으로 강건성 검증                                                                                                                                                                                                                                                                                                                                                                                | T4 GPU 타이밍 모듈                                                                                                                       |
| **LockedApart, 2025 포스터**                                                                                           | WebGPU 스레드 경합 측정. DrawnApart보다 최대 310배 빠르고 1.8배 정확하다고 주장(원문 미확인)                                                                                                                                                                                                                                                                                                                                                                                                 | T4 후보                                                                                                                                  |
| **DrawnApart, NDSS 2022**                                                                                              | WebGL2 정점 셰이더로 실행 유닛(EU)별 속도 차이 측정. 1,024회 반복 트레이스, 실사용 환경 2,550대                                                                                                                                                                                                                                                                                                                                                                                              | T4 기준 구현(코드 공개) → [research/gpu-webgpu-timing.md](research/gpu-webgpu-timing.md)                                                 |
| **WASM Cloak, arXiv 2025-08**                                                                                          | 지문 스크립트를 WASM으로 변환하면 ML 기반 탐지기의 재현율이 떨어지지만, 브라우저 자체 방어는 영향 없음                                                                                                                                                                                                                                                                                                                                                                                       | WASM은 계산·무결성 용도로만 고려. 사용자 보호 도구 회피는 목표가 아님                                                                    |
| **Brave 1.93 (2026-08-13)**                                                                                            | WebGL UNMASKED vendor·renderer를 단일 일반 문자열로 대체. WebGPU adapter info 비움. WebGL 확장 목록 farbling(고정 목록 21개 중 선택)                                                                                                                                                                                                                                                                                                                                                         | Brave 탐지 규칙 갱신. GPU 신원은 타이밍·성능 기반 신호로 보완 → [research/browser-defenses.md](research/browser-defenses.md)             |
| **Safari AFP (17 → 26)**                                                                                               | Safari 17에서 사설 브라우징용으로 도입. **2D Canvas·WebGL readback과 Web Audio의 AudioBuffer 샘플에 노이즈 주입**. 26(2025-09)부터 전체 브라우징 기본값으로 확대 **[보도]**. 실제 적용 범위가 발표보다 좁다는 분석이 있고, Fingerprint(업체)는 샘플별 독립 노이즈라 일부 무력화된다고 주장                                                                                                                                                                                                   | Safari에서 Canvas·WebGL·Audio 노이즈 탐지 필수. 노이즈 유무를 "AFP 켜짐" 신호로 기록                                                     |
| **Chrome**                                                                                                             | TLS 확장 순서 무작위화(110), PQ 하이브리드 키 교환(X25519MLKEM768), UA 축소, `:visited` 분할(136), 로컬 네트워크 접근 권한 프롬프트(LNA, 142)                                                                                                                                                                                                                                                                                                                                                | JA3 대신 JA4 사용. localhost·사설망 접근은 T3/T4로 격리                                                                                  |
| **IEEE S&P 2023** "Fashion Faux Pas" (IBM·UIC)                                                                         | 스타일·레이아웃 계열의 암묵적 지문으로 프라이버시 브라우저 방어 우회(세부 특징은 논문 원문 확인 필요)                                                                                                                                                                                                                                                                                                                                                                                        | CSS·레이아웃 수집기(§4.3)의 근거                                                                                                         |
| **2025 Meta·Yandex localhost 추적**                                                                                    | 웹 스크립트가 localhost 포트로 쿠키를 넘겨 Android 앱 신원과 결합                                                                                                                                                                                                                                                                                                                                                                                                                            | **제외**. 문서화만                                                                                                                       |

### 3.1 상용 스크립트별 핵심 신호 순위 (Mozilla 부록 원표)

탐욕적 순위다. 각 순위는 새로 고유해지는 사용자가 가장 많은 신호를 하나씩 추가한 결과이고, 비율은 4개 OS 인구 가중 **누적 고유 비율**이다. 정확 해시 기준이므로 실제 퍼지 매칭보다 높게 나오는 상한값이다.

| 순위 | Fingerprint Pro                            | 누적   | Signifyd           | 누적   | Akamai           | 누적   |
| ---- | ------------------------------------------ | ------ | ------------------ | ------ | ---------------- | ------ |
| 1    | 탐지 폰트(FPJS 목록, Firefox 허용 목록 밖) | 0.49%  | Accept-Language    | 0.37%  | Accept-Language  | 0.37%  |
| 2    | WebGL Renderer                             | 4.86%  | CSS 시스템 색상    | 2.55%  | FPJS Canvas 1    | 2.53%  |
| 3    | FPJS Canvas 1                              | 12.48% | Canvas 8           | 8.64%  | 가용 해상도      | 6.89%  |
| 4    | 타임존 이름                                | 25.61% | WebGL Renderer     | 16.66% | 타임존 오프셋    | 9.74%  |
| 5    | CSS 시스템 색상                            | 39.97% | 가용 해상도        | 27.68% | CPU 코어 수      | 12.96% |
| 6    | 가용 해상도                                | 50.81% | 타임존 이름        | 39.24% | User-Agent       | 16.32% |
| 7    | Accept-Language                            | 56.42% | User-Agent         | 44.36% | 최대 터치 포인트 | 17.28% |
| 8    | User-Agent                                 | 61.15% | CPU 코어 수        | 47.70% | Do Not Track     | 17.91% |
| 9    | 음성 합성 목록                             | 65.02% | ClientRects(Range) | 50.28% | FPJS Canvas 2    | 18.12% |
| 10   | CPU 코어 수                                | 67.29% | Pixel Ratio        | 52.02% | 화면 해상도      | 18.15% |
| 11   | MathML                                     | 68.64% |                    |        | 쿠키 허용        | 18.16% |
| 12   | 탐지 폰트(허용 목록 안)                    | 69.70% |                    |        |                  |        |
| 13   | 저장소 quota                               | 70.70% |                    |        |                  |        |
| 14   | Pixel Ratio                                | 71.62% |                    |        |                  |        |
| 15   | prefers-reduced-motion                     | 72.26% |                    |        |                  |        |
| 최종 | 측정 52개                                  | 75.65% | 측정 82개          | 60.88% | 측정 16개        | 18.16% |

**OS별 FP Pro 상위 3개** (누적)

- Windows: 탐지 폰트(0.79%) → WebGL Renderer(9.31%) → Canvas 1(23.48%)
- macOS: 탐지 폰트(1.10%) → 가용 해상도(5.74%) → 타임존 이름(17.39%)
- Android: Accept-Language(0.91%) → CSS 시스템 색상(6.10%) → Canvas 1(22.37%)
- Linux: 가용 해상도(1.15%) → WebGL Renderer(8.71%) → 타임존 이름(26.99%)

**OS별 원인과 수치**

- Android: Accept-Language가 약 10만 종(68% 고유)으로 데스크톱(5천~9천 종)보다 훨씬 다양하다. 시스템 로캘에서 오기 때문이다. accentcolor는 17,479종(Material You). 패치 버전만 지워도 고유 비율이 7.5%p 떨어진다(주간 업데이트).
- macOS: highlight 색이 13,910종(89% 고유). 가용 화면 크기를 표준화하면 고유 비율이 25.2%p 떨어진다(Dock 크기 슬라이더 + Retina 배율).
- Linux: accentcolor·highlight·selecteditem이 각각 1.4만~1.7만 종(GTK/Qt, 데스크톱 환경 테마).
- Windows: 폰트 허용 목록만으로 고유 비율이 18.1%p 떨어진다(Office·Adobe 설치 폰트). FingerprintJS가 탐지하는 폰트 52종은 기본 Android·Linux에 하나도 없다.
- 기타: hardwareConcurrency는 99종(1~768). 가용 화면 오프셋은 Windows 48px(51%), Linux 0px(58%).

### 3.2 상용 스크립트의 수집 항목 (툴킷의 최소 기준선)

| 계열      | Fingerprint Pro                                                                                         | Signifyd                                                                                              | Akamai                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Canvas    | WebGL 캔버스, FPJS 이미지 1·2                                                                           | 이미지 01·02·07·08, FPJS 이미지 2                                                                     | FPJS 이미지 1·2                                                                             |
| 오디오    | 오실레이터 지문(float 1개)                                                                              | OfflineAudioContext, 고유 샘플 수, 주파수·시간 영역 합, 컴프레서 gain reduction, channels·frames·rate | —                                                                                           |
| 폰트      | FPJS 탐지 폰트 52종                                                                                     | 탐지 변형 F~I                                                                                         | —                                                                                           |
| 레이아웃  | MathML 폭, 이모지·MathML bbox                                                                           | ClientRects(요소·Range·이모지), SVG 메트릭                                                            | —                                                                                           |
| CSS       | 시스템 색상 42개, 시스템 폰트 18개, 미디어 쿼리(색 구성표·reduced motion·contrast·reduced transparency) | 시스템 색상, 시스템 폰트, 색 구성표·reduced motion                                                    | —                                                                                           |
| JS 엔진   | Math 연산 24종                                                                                          | —                                                                                                     | —                                                                                           |
| GPU       | WebGL renderer·vendor·정밀도·파라미터·확장·확장 파라미터, WebGPU limits·features                        | WebGL renderer·vendor, WebGPU limits·features                                                         | —                                                                                           |
| 미디어    | WebRTC SDP 코덱 목록, Media Capabilities, H.264, EME, 음성 합성 목록, WebAuthn                          | —                                                                                                     | —                                                                                           |
| 화면      | 해상도, 가용 해상도, 가용 left/top, 색심도, DPR, inverted·monochrome, video dynamic range               | 해상도, 가용 해상도, 색심도, 픽셀 심도, DPR, 방향                                                     | 해상도, 가용 해상도, 색심도, 픽셀 심도                                                      |
| 기기·환경 | UA·oscpu·platform, 코어 수, 최대 터치, 저장소 quota, PDF 뷰어, 쿠키 동작, 타임존·로캘·Accept-Language   | UA 등, 코어 수, 최대 터치, quota, 포인터 유형, DNT, GPC                                               | UA·oscpu·platform, 코어 수, 최대 터치, 타임존 오프셋, Accept-Language, languages, DNT, 쿠키 |

**Fingerprint Pro의 실제 페이로드** (WWW '26 복호화 결과. 키 41개 → 속성 122개, 그중 8개 필드는 브라우저에서 해시한 뒤 암호화해 POST):
applePay, architecture, audio, colorDepth, colorGamut, contrast, hdr, screenFrame, screenResolution, deviceMemory, hardwareConcurrency, cpuClass, osCpu, platform, vendor, vendorFlavors, touchSupport, canvas(geometry·text 해시, winding), 이모지·MathML bbox, fontPreferences(apple·default·min·mono·sans·serif·system 7개 폭), fonts, cookiesEnabled, domBlockers, forcedColors, invertedColors, monochrome, reducedMotion, indexedDB, localStorage, sessionStorage, openDatabase, pdfViewerEnabled, privateClickMeasurement, plugins, languages, timezone, math(해시), WebGL(기본 문자열과 UNMASKED + 확장·파라미터·정밀도 해시).

**다른 벤더**: Akamai는 키 24개 → 속성 132개(캔버스 3종 SHA-1). Human Security는 키 65개(AudioContext `getChannelData`, 캔버스 4종, WebGL 파라미터를 해시하고 키 이름까지 암호화). Sift Science는 키 72개를 1×1 GIF 요청의 쿼리 파라미터로 전송(MD5).

**해시 전송의 함의**: 브라우저에서 해시하면 수집 측은 프라이버시 도구가 넣은 노이즈를 볼 수 없고, 값 사이의 불일치도 검사할 수 없다. 툴킷은 **원시값을 서버로 보내고 서버에서 해시한다.**

**미개척 신호**: Firefox는 수집했지만 세 모델 모두 쓰지 않은 신호다. CPU 아키텍처·모델, 기기 모델, OS 버전·배포판, 모션 센서, 장치 개수, FPU 제어 워드, ICE 후보, 폰트 설정, 스크롤·줌 설정, 포인터 압력·기울기, 화면 개수, 안티에일리어싱. 툴킷은 이 중 웹에서 접근 가능한 것을 별도 수집기로 둔다(B2의 architecture·model·platformVersion, H1, B11의 enumerateDevices, M6, H3, B4의 isExtended 등).

### 3.3 서버측 매칭 동작 (WWW '26, Fingerprint Pro 그레이박스 실험)

속성 하나만 바꿨을 때의 결과를 IP 조건(같은 IP / /24 밖 IP)과 사설 모드별로 묶으면 다음과 같다.

| 결과                                       | 속성                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| 항상 같은 ID 유지                          | UA 버전 업·다운그레이드, 화면 해상도, DNT, 플러그인, WebGL context 파라미터, AudioContext, 이모지·MathML·폰트 설정 bbox, deviceMemory |
| IP가 /24를 벗어날 때만 새 ID               | JS 폰트 목록, Canvas(toDataURL), WebGL 셰이더 정밀도                                                                                  |
| 일반 모드에서 새 ID (사설 모드에서는 유지) | Accept 헤더, WebGL renderer·vendor, WebGL 확장, WebGL context attributes, UNMASKED renderer·vendor, Math 연산                         |
| 항상 새 ID                                 | colorDepth, hardwareConcurrency                                                                                                       |
| 새 ID + 위조 플래그                        | UA 완전 변경, platform, oscpu, vendor                                                                                                 |
| 새 ID + 봇 플래그                          | Content-Language(언어 불일치)                                                                                                         |

- **쿠키가 최우선**: 방문마다 쿠키 2개(`_vid_t` SameSite=Lax, `_iidt` SameSite=None, 유효기간 1년)와 localStorage 변수 2개를 기록한다. 쿠키가 남아 있으면 모든 속성 변화를 무시한다. 브라우저·OS·IP를 모두 바꿔도 같은 ID가 나오고 위조 플래그만 붙는다. localStorage는 ID에 영향이 없었다.
- **IP**: 같은 /24 안에서 바뀌는 것은 IP를 유지한 것과 똑같이 처리됐다. VPN 탐지와 IP 평판 점수도 쓴다.
- **사설 모드**: 탐지되면 매칭이 관대해진다. colorDepth와 hardwareConcurrency 변경만 새 ID를 만들었다.
- **같은 ID 안에서 자주 달랐던 속성**(Mac/Windows): screen.outerHeight 94.9%/89.1%, availHeight, fullVersionList, userAgent, outerWidth, screenX, availTop, appVersion → 휘발 속성으로 취급한다.
- **같은 ID 안에서 유지된 속성**: colorDepth·hardwareConcurrency·pixelDepth 100%, deviceMemory, maxTouchPoints, screen.width/height, WebGL renderer, availWidth → 하드 매칭 후보다.
- **합성 코호트**: 오픈소스 FingerprintJS 해시가 모두 다른 합성 지문 2,000개 중 Mac 66.7%, Windows 76.2%만 별도 ID를 받았다.

**프라이버시 도구별 재식별 방지 여부** (오픈소스 FingerprintJS / FP Pro / FP Pro + VPN)

| 도구                         | FPJS | FP Pro                                     | FP Pro + VPN |
| ---------------------------- | ---- | ------------------------------------------ | ------------ |
| Firefox ETP Strict           | 방지 | 실패                                       | 방지         |
| Firefox resistFingerprinting | 방지 | 방지                                       | 방지         |
| Brave                        | 방지 | 실패                                       | 방지         |
| Tor Browser                  | 방지 | 방지                                       | 방지         |
| 캔버스 차단 확장             | 방지 | 실패                                       | 방지         |
| UA 변경 확장                 | 방지 | 방지(OS·브라우저를 바꿀 때만, 위조 플래그) | 방지(동일)   |
| 폰트·오디오·WebGL 방어 확장  | 방지 | 실패                                       | 실패         |

**툴킷 반영**: §5.5 매칭 알고리즘의 하드 규칙·휘발 속성·IP 처리, §10.2 재식별 실험 설계.

---

## 4. 신호 카탈로그 — 기법별 "필요한 정보" 명세

**범례**

- 안정성: **S** = 하드웨어·OS 수준(브라우저 업데이트에도 유지) / **M** = 브라우저 버전·설정에 따라 변동 / **V** = 휘발(세션·환경마다 변동)
- 식별력: ★ 낮음 / ★★ 중간 / ★★★ 높음 (OS·브라우저별로 크게 다름. 최종값은 수집 데이터로 산출)
- 모든 수집기는 결과와 함께 **오류 이름·메시지, 소요 시간(ms), 실행 컨텍스트**를 기록한다. 오류 문구와 소요 시간도 지문이 된다.

### 4.1 네트워크·전송 계층 (T0, 서버측 패시브)

| ID  | 신호                | 수집 위치·방법                                                         | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                                      | 안정성 | 식별력 | 비고                                                                                                                                                                                     |
| --- | ------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | IP·ASN·위치         | 소켓 원격 주소 + IP 인텔리전스 DB                                      | 원시 IP(v4/v6), 접두사(/24, /48), ASN·조직명, 연결 유형(주거/모바일/호스팅/교육), GeoIP(국가·도시·좌표·정확도 반경), rDNS, Tor exit·VPN·프록시 목록 매칭 결과, IPv4·IPv6 동시 관측 쌍                                                                                                                                                                     | V~M    | ★★     | GeoLite2/ipinfo, Tor bulk exit list, 상용 VPN DB                                                                                                                                         |
| N2  | TCP SYN (p0f, JA4T) | eBPF(XDP/TC) 또는 AF_PACKET으로 SYN 캡처, 4-튜플로 연결과 매칭         | IP 버전, 초기 TTL(→ 64/128/255 추정), DF 비트, IP ID 패턴, Window size, Window scale, **MSS**(→ MTU, 터널·VPN·PPPoE 흔적), TCP 옵션 순서(MSS·SACK·TS·NOP·WS), TCP timestamp 값(가동시간·클럭 스큐 추정), ECN                                                                                                                                              | S(OS)  | ★★     | CDN·L4 LB 뒤에서는 CDN의 값이 보임. p0f 형식 `ver:ittl:olen:mss:wsize,scale:olayout:quirks:pclass`                                                                                       |
| N3  | TLS ClientHello     | TLS 종단 전에 첫 레코드를 엿보는 래핑 리스너                           | 레코드·핸드셰이크 버전, cipher 목록과 순서, 확장 목록과 순서, GREASE 위치, supported_groups(PQ 하이브리드 포함), key_share 그룹과 길이, signature_algorithms 순서, ALPN, supported_versions, psk_key_exchange_modes, compress_certificate, ALPS, ECH(GREASE) 유무, padding 길이, record_size_limit, delegated_credentials, SNI 유무, **원시 바이트(hex)** | M      | ★★     | 파생값: JA3, JA3N, **JA4**, PeetPrint. Chrome 110+는 확장 순서를 무작위화하므로 JA3는 불안정하고, JA4는 정렬 방식이라 안정적                                                             |
| N4  | HTTP/2              | 클라이언트 프리페이스 직후 프레임 캡처                                 | SETTINGS 파라미터·값·순서, WINDOW_UPDATE 증분, PRIORITY 프레임 유무·트리, HEADERS 우선순위 플래그, pseudo-header 순서, 일반 헤더 순서, HPACK 인덱싱·허프만 사용 패턴                                                                                                                                                                                      | M      | ★★     | Akamai 형식(아래 참고)                                                                                                                                                                   |
| N5  | HTTP/3·QUIC         | UDP 443, quic-go 훅 또는 원시 Initial 파싱                             | QUIC 버전, Initial 패킷 크기·패딩, Connection ID 길이, transport parameters(종류·값·순서·GREASE), CRYPTO 프레임 안의 ClientHello(JA4 `q` 접두), H3 SETTINGS(QPACK 등)                                                                                                                                                                                     | M      | ★★     | `Alt-Svc`를 광고한 뒤 재접속할 때 수집                                                                                                                                                   |
| N6  | HTTP 헤더           | 원시 요청 바이트 캡처(헤더 순서 보존)                                  | 요청 유형별(document/script/image/fetch) `Accept`, `Accept-Encoding`(br, zstd), `Accept-Language`(q값 포함), `User-Agent`, `Sec-CH-UA*`, `Sec-Fetch-*`, `Priority`(RFC 9218), `Upgrade-Insecure-Requests`, `DNT`, `Sec-GPC`, `Save-Data`, `ECT`/`RTT`/`Downlink`, `Device-Memory`, 헤더 순서와 대소문자(HTTP/1.1), 쿠키 이름 집합                         | M      | ★★     | `Accept-CH` + `Critical-CH`로 고엔트로피 힌트 요청(Arch, Bitness, Full-Version-List, Model, Platform-Version, WoW64, Form-Factors). Windows 11 판별: Platform-Version ≥ 13. 파생값: JA4H |
| N7  | 지연(RTT)           | 커널 `TCP_INFO`(tcpi_rtt), TLS 왕복, WebSocket ping, 다지역 엔드포인트 | TCP RTT, TLS 핸드셰이크 시간, 앱 계층 RTT(WS), 지역별 RTT 벡터                                                                                                                                                                                                                                                                                            | V      | ★      | TCP RTT가 앱 RTT보다 훨씬 짧으면 프록시·VPN 의심(JA4L 개념). 광속 한계로 GeoIP 타당성 검증                                                                                               |
| N8  | DNS 리졸버          | 세션별 고유 서브도메인 리소스를 로드 → 자체 권한 DNS 로그              | 리졸버 IP, ECS 서브넷, 질의 유형(A/AAAA/HTTPS), DoH 공급자 추정, DNSSEC 검증 여부(의도적으로 서명을 깨뜨린 도메인 사용)                                                                                                                                                                                                                                   | M      | ★      | IP 위치와 리졸버 위치가 다르면 VPN 의심                                                                                                                                                  |
| N9  | TLS 세션 재개       | 세션 티켓·PSK identity                                                 | 재사용 여부, 티켓 연령                                                                                                                                                                                                                                                                                                                                    | V      | 연결용 | 브라우저가 top-level 사이트 단위로 분할                                                                                                                                                  |

> **Akamai HTTP/2 지문 형식**: `SETTINGS|WINDOW_UPDATE|PRIORITY|PSEUDO_HEADER_ORDER`
> 예(Chrome 계열 관측값, 버전에 따라 다름): `1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p`
> **JA4 형식**: `t13d1516h2_8daaf6152771_e5627efa2ab1` → 프로토콜·TLS 버전·SNI 유무·cipher 수·확장 수·ALPN, 정렬된 cipher 해시, 정렬된 확장+서명 알고리즘 해시
> **JA4T 형식**: `<window size>_<TCP 옵션 순서>_<MSS>_<window scale>`

### 4.2 브라우저·환경 속성 (T1)

| ID  | 신호                 | 수집 API                  | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                                 | 안정성 | 식별력 |
| --- | -------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ |
| B1  | navigator 기본       | `navigator.*`             | userAgent, appVersion, platform, vendor, product/productSub(Firefox 20100101, Chromium·Safari 20030107), oscpu(Firefox), language, languages, cookieEnabled, doNotTrack, globalPrivacyControl, webdriver, pdfViewerEnabled, plugins·mimeTypes(이름·순서), onLine                                                                                     | M      | ★★     |
| B2  | UA Client Hints      | `navigator.userAgentData` | brands, mobile, platform + `getHighEntropyValues([architecture, bitness, model, platformVersion, fullVersionList, wow64, formFactors])`. HTTP 헤더 값과 교차검증                                                                                                                                                                                     | M      | ★★     |
| B3  | 하드웨어 힌트        | navigator, performance    | hardwareConcurrency(메인 스레드 대 워커), deviceMemory, maxTouchPoints, `performance.memory.jsHeapSizeLimit`(Chromium, 32/64비트 단서)                                                                                                                                                                                                               | S      | ★★     |
| B4  | 화면·창              | screen, window, rAF       | width/height, availWidth/availHeight/**availLeft/availTop**(작업표시줄·Dock 위치와 크기), colorDepth/pixelDepth, orientation, `screen.isExtended`, devicePixelRatio(→ OS 배율·줌), inner/outer 크기(→ 툴바·북마크바 높이), screenX/Y, visualViewport, 스크롤바 폭, rAF 간격(→ 주사율 60/120/144 Hz)                                                  | S~V    | ★★★    |
| B5  | 로캘·시간            | Intl, Date                | `Intl.DateTimeFormat().resolvedOptions()`(timeZone, locale, calendar, numberingSystem, hourCycle), 1월·7월 `getTimezoneOffset`(DST 규칙), `Intl.supportedValuesOf(timeZone/currency/collation/calendar/numberingSystem/unit)` 개수(ICU 버전), 샘플 날짜·숫자·상대시간·목록 포맷 결과 문자열(ICU 데이터 버전), `localeCompare` 정렬 결과              | S~M    | ★★★    |
| B6  | 권한 상태            | `permissions.query`       | 약 30개 권한 이름별 상태(granted/denied/prompt)와 이름 지원 여부                                                                                                                                                                                                                                                                                     | M      | ★★     |
| B7  | 저장소               | `navigator.storage`       | `estimate()`의 quota(Chrome은 디스크의 약 60% → 디스크 용량 구간이 드러남. 시크릿 모드는 소용량), `persisted()`, cookie/localStorage/IndexedDB/Cache/ServiceWorker/OPFS 가용성                                                                                                                                                                       | S~V    | ★★     |
| B8  | 네트워크 정보        | `navigator.connection`    | effectiveType, rtt, downlink, saveData, type(Android: wifi/cellular/ethernet)                                                                                                                                                                                                                                                                        | V      | ★      |
| B9  | API 존재 벡터        | 프로토타입 열거           | window·navigator·Element 프로토타입 속성 목록·개수·순서, CSS 속성 목록, JS 내장 기능 수백 개의 비트벡터 → 정확한 엔진·버전 추정, UA 위조 탐지                                                                                                                                                                                                        | M      | ★★     |
| B10 | 프라이버시 설정 흔적 | 여러 API                  | `navigator.brave`, 3자 쿠키 차단 여부(별도 도메인 iframe 테스트), 저장소 분할, 시크릿 모드 추정(quota, ServiceWorker 부재 등은 약한 신호)                                                                                                                                                                                                            | M      | ★      |
| B11 | 기타 기기 API        | 개별 API                  | `getBattery()`(level·charging·시간, Chromium, 휘발), `bluetooth.getAvailability()`, `xr.isSessionSupported()`, `keyboard.getLayoutMap()`(자판 배열), `mediaDevices.enumerateDevices()`(권한 전에는 종류별 개수만), `getGamepads()`(상호작용 후 id에 vendor/product 포함), `PressureObserver`(Compute Pressure), devicePosture, windowControlsOverlay | S~V    | ★~★★   |
| B12 | 인증·결제            | WebAuthn, PaymentRequest  | `isUserVerifyingPlatformAuthenticatorAvailable()`, `isConditionalMediationAvailable()`, `getClientCapabilities()`, `PaymentRequest.canMakePayment()`(Apple Pay/Google Pay 가용 여부)                                                                                                                                                                 | S      | ★      |

### 4.3 CSS·레이아웃 (T1, 일부는 JS 없이 가능)

| ID  | 신호                       | 방법                                                                                                                                                | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                                                                 | 안정성 | 식별력 |
| --- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------ |
| C1  | 미디어 쿼리                | `matchMedia` (No-JS로도 가능)                                                                                                                       | prefers-color-scheme / reduced-motion / contrast / reduced-transparency / reduced-data, forced-colors, inverted-colors, monochrome, color-gamut(srgb/p3/rec2020), dynamic-range / video-dynamic-range(HDR), pointer/any-pointer, hover/any-hover, update, overflow-block, scripting, display-mode, device-posture, resolution                                                        | S~M    | ★★     |
| C2  | **CSS 시스템 색상**        | 요소에 색상 키워드 적용 후 `getComputedStyle`                                                                                                       | Canvas, CanvasText, LinkText, VisitedText, ActiveText, ButtonFace, ButtonText, ButtonBorder, Field, FieldText, Highlight, HighlightText, SelectedItem(Text), Mark(Text), GrayText, AccentColor, AccentColorText + 레거시 키워드(ActiveBorder … WindowText), 총 42개의 계산된 rgb 값                                                                                                  | S      | ★★★    |
| C3  | 시스템 폰트                | `font:` 키워드                                                                                                                                      | caption / icon / menu / message-box / small-caption / status-bar, system-ui, -apple-system, ui-monospace 등의 계산된 family·size(상용 스크립트는 18개 측정)                                                                                                                                                                                                                          | S      | ★★     |
| C4  | 기본 스타일·레이아웃       | 계산 스타일, 요소 크기                                                                                                                              | 기본 폰트 크기·줌, 폼 컨트롤 기본 크기(OS 테마), 계산 스타일 속성 개수·순서                                                                                                                                                                                                                                                                                                          | S~M    | ★★     |
| C5  | CSS 기능 지원              | `CSS.supports()`                                                                                                                                    | container query, `:has()`, anchor positioning, `@scope`, view transitions, text-wrap, `color-mix()`, relative color, 삼각함수 등 → 엔진 버전                                                                                                                                                                                                                                         | M      | ★      |
| C6  | **CSS 전용(No-JS) 프로빙** | 조건부 리소스 로드: `@media`·`@supports`·`@container`·`@import` 안의 `url()`, `image-set()` 선택, `@font-face src` 폴백 체인. 세션 ID를 경로에 포함 | 조건 카탈로그와 서버에 도착한 URL 비트 집합. 조건 예: 글리프 상대 단위(`ch`·`ex`·`ic`·`cap`)로 잰 폰트 크기, `lh`(기본 줄 높이·글꼴 크기), OS 스타일 `<button>`과 언어별 `<input type=file>`의 폭, `calc()`·`sin`·`asin` 결과의 소수 픽셀 처리(Chromium·WebKit은 1/64px 단위, Firefox는 다름), `@supports` 기능 집합, `env(safe-area-inset-*)`, 확장 프로그램이 주입한 클래스 선택자 | S~M    | ★★★    |

- C2 해석: Mozilla 연구에서 FP Pro 상위 5위였다. Android는 배경화면에서 추출한 Material You 액센트, Linux는 GTK/Qt 테마, Windows는 액센트 색과 고대비 설정이 반영된다.
- C6 용도: JS를 끈 클라이언트와 메일 클라이언트를 처리하고, JS로 보고된 값과 비교해 위조를 탐지한다. JS 계층의 스푸퍼는 CSS 엔진 동작까지 바꾸기 어렵다.
- C6 추론 범위(논문 기준): 엔진·브라우저·주요 버전, OS, CPU 아키텍처(ARM/x86-64)와 32/64비트 빌드, 설치 폰트와 폰트 설정, 뷰포트, 언어와 번역 기능 사용, 확장 프로그램. 논문의 PoC(github.com/cispa/cascading-spy-sheets)를 기준 구현으로 쓴다.
- C6 방어 탐지: 조건과 무관하게 모든 리소스를 미리 받는 방어(논문 제안)가 적용되면 모든 비트가 1로 도착한다. 이 패턴 자체를 신호로 기록한다.

### 4.4 렌더링 (T1, R9만 T4)

| ID  | 신호              | 방법                   | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                                                                                                          | 안정성 | 식별력 |
| --- | ----------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ |
| R1  | Canvas 2D         | 여러 변형 장면 렌더    | 변형별 해시: 텍스트(여러 폰트·폴백·크기, 스크립트별 셰이핑: 라틴·한글·CJK·아랍·데바나가리), 이모지, 그림자·블러, 그라디언트, 합성 모드(multiply·screen·difference 등), 베지어·호, winding(`isPointInPath` evenodd) → `toDataURL('image/png')` 해시 + `getImageData` 해시 + webp/jpeg 인코딩 해시. **2회 렌더 비교(노이즈 탐지)**, OffscreenCanvas(워커) 결과와 비교                                                           | S~M    | ★★★    |
| R2  | TextMetrics       | `measureText`          | 테스트 문자열×폰트별 width, actualBoundingBox(Left/Right/Ascent/Descent), fontBoundingBox(Ascent/Descent), emHeight, 베이스라인 값                                                                                                                                                                                                                                                                                            | S      | ★★     |
| R3  | DOMRect·SVG       | 레이아웃 API           | `getClientRects`·`getBoundingClientRect`(변환·서브픽셀 요소), Range rects, SVG `getBBox`·`getComputedTextLength`·`getSubStringLength`·`getExtentOfChar`, 이모지 박스 크기                                                                                                                                                                                                                                                     | S      | ★★     |
| R4  | **폰트 탐지**     | 폴백 대비 폭·높이 비교 | 후보 폰트 500~1,000개의 존재 비트셋과 측정값, 사용한 프로브 문자열·크기, 폴백 기준값. 보조 수단으로 `FontFace(local())`, `document.fonts.check`                                                                                                                                                                                                                                                                               | S      | ★★★    |
| R5  | MathML            | 수식 렌더 크기         | 수식 요소 렌더 크기(수학 폰트·엔진 의존)                                                                                                                                                                                                                                                                                                                                                                                      | S      | ★      |
| R6  | WebGL 파라미터    | WebGL1/2 컨텍스트      | VERSION, SHADING_LANGUAGE_VERSION, VENDOR, RENDERER, **UNMASKED_VENDOR/RENDERER**(ANGLE 백엔드·GPU 모델·드라이버), getParameter 약 40개(MAX_TEXTURE_SIZE 등) + WebGL2 추가 파라미터, `getSupportedExtensions()`(목록·순서), 확장 파라미터(최대 이방성 등), `getShaderPrecisionFormat`(셰이더 2종×타입 6종의 rangeMin/rangeMax/precision), `getContextAttributes`, `failIfMajorPerformanceCaveat` 결과(소프트웨어 렌더링 탐지) | S      | ★★★    |
| R7  | WebGL 렌더 이미지 | `readPixels`           | 셰이딩·그라디언트·블렌딩 장면의 픽셀 해시                                                                                                                                                                                                                                                                                                                                                                                     | S      | ★★     |
| R8  | WebGPU            | `navigator.gpu`        | `requestAdapter`(powerPreference low/high 각각 → 듀얼 GPU), `adapter.info`(vendor, architecture, device, description, subgroupMin/MaxSize), features 집합, **limits(스펙 기준 30여 개)**, isFallbackAdapter, `wgslLanguageFeatures`, `getPreferredCanvasFormat()`, 간단한 compute 셰이더 결과(부동소수 정밀도)                                                                                                                | S      | ★★★    |
| R9  | GPU 타이밍 (T4)   | WebGL2/WebGPU 측정     | DrawnApart(EU별 지연, 1,024샘플 트레이스 반복), AtomicIncrement(atomic 스케줄링), LockedApart(경합)의 타이밍 벡터 + 타이머 해상도 + 전원 상태                                                                                                                                                                                                                                                                                 | S      | ★★★    |

- R1 노이즈 탐지는 두 방법을 함께 쓴다.
  - **같은 캔버스 2회 렌더 비교**: 호출마다 바뀌는 노이즈를 잡는다. 상용 지문 사이트의 45%가 이 방법을 쓴다(IMC '25). 하지만 세션 동안 고정된 노이즈(Firefox의 도메인·세션별 결정적 노이즈, Brave farbling)는 못 잡는다.
  - **정답이 정해진 패턴(known-answer)**: 정수 좌표의 축 정렬 사각형처럼 안티에일리어싱 없이 픽셀값을 정확히 예측할 수 있는 장면을 그리고 편차를 본다. Firefox는 **단색 캔버스를 노이즈 대상에서 제외**하므로 두 가지 이상의 색을 쓴다.
  - 다른 사이트(eTLD+1) iframe과 비교하는 방법은 쓰지 않는다. Firefox와 Brave의 노이즈 시드는 최상위 사이트에 묶여 있어서, 같은 페이지 안의 교차 사이트 iframe도 같은 노이즈를 받는다. 사이트별 시드 노이즈는 known-answer 편차와 반복 실행의 일치로 판정하고(실행이 일치하는데 known-answer가 어긋나면 사이트·세션 단위 노이즈), 서로 다른 최상위 사이트 사이의 차이는 세션 간 비교로만 드러난다.
- R1 변형 구성: 가장 흔한 캔버스 6종이 상위 지문 사이트의 70%를 차지한다(IMC '25). FingerprintJS의 텍스트·기하 이미지("Cwm fjordbank gly" 팬그램, 이모지, winding)와 Signifyd·Akamai 계열을 재현한 변형을 먼저 넣고, 한글·CJK 텍스트 변형을 추가한다.
- R4 후보 폰트 구성: OS 기본 폰트, 오피스·디자인 툴 폰트, 그리고 한국 환경 특화 폰트를 포함한다.
  - 기준선: FingerprintJS의 52종. 기본 Android·Linux에는 이 중 하나도 없으므로 이들 OS용 목록을 따로 둔다. Windows에서는 Office·Adobe가 설치한 폰트가 핵심이다(Firefox 허용 목록 적용 시 고유 비율 −18.1%p).
  - 폰트 설정: apple·default·min·mono·sans·serif·system 7개 기준 폭(FP Pro의 fontPreferences).
  - Windows 기본: 맑은 고딕, 굴림, 돋움, 바탕, 궁서(및 -체 계열)
  - macOS 기본: Apple SD Gothic Neo, AppleMyungjo, 나눔 계열
  - 한컴오피스: 함초롬바탕, 함초롬돋움, HY 계열
  - 네이버: 나눔고딕, 나눔바른고딕, 나눔스퀘어, D2Coding(개발자 단서)
  - 개발자·디자이너: Pretendard, Noto Sans KR
  - (T3) `queryLocalFonts()`를 허용하면 전체 목록(postscriptName 등)을 수집한다.
- R6 방어 동향: Brave 1.93은 UNMASKED 값을 일반 문자열로 바꾸고, Firefox는 renderer를 정리(sanitize)한다.
- R8 방어 동향: Brave 1.93은 adapter info를 비우고, Firefox도 일부 필드를 제거하는 것으로 알려져 있다. limits와 features는 남는 경우가 많다. Fingerprint Pro와 Signifyd가 WebGPU limits·features를 수집한다(FP Pro 쪽이 더 많음).
- R9: 수 초에서 십수 초가 걸리고 ML 분류기와 등록(enrollment) 데이터가 필요하다. Phase 5 연구 과제로 둔다.

### 4.5 오디오 (T1~T4)

| ID  | 신호                 | 방법                                                                                                                                                | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                               | Tier  | 식별력 |
| --- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| A1  | Offline 고전형       | `OfflineAudioContext(1, 5000, 44100)`, triangle 10 kHz → DynamicsCompressor(threshold −50, knee 40, ratio 12, attack 0, release 0.25) → destination | 샘플 4500~5000 구간의 절댓값 합, 전체 버퍼 해시, 2회 실행 일치 여부                                                                                                                                                                                                                                                                                | T1    | ★~★★   |
| A2  | Offline 변형         | 노드 그래프 여러 개                                                                                                                                 | 노드별 해시 벡터: 오실레이터 단독(sawtooth·square·custom PeriodicWave), BiquadFilter(lowpass·peaking), WaveShaper(oversample 4x), Convolver(FFT 컨볼루션), Panner(equalpower), IIRFilter, `suspend()` 시점의 Analyser FFT. Signifyd 계열 통계: 고유 샘플 수, 주파수·시간 영역 합, 렌더 후 `DynamicsCompressorNode.reduction`, channels·frames·rate | T1    | ★★     |
| A3  | 디코더 지문          | `decodeAudioData`                                                                                                                                   | 소형 MP3·AAC·Opus·FLAC·Vorbis 샘플을 디코딩한 PCM 해시(디코더 구현·버전 차이) **[추론]**                                                                                                                                                                                                                                                           | T1    | ★★?    |
| A4  | live 속성            | `AudioContext` 생성 → 읽기 → 즉시 `close()`                                                                                                         | sampleRate(출력 장치 설정), baseLatency, outputLatency, `destination.maxChannelCount`(2/6/8 → 서라운드·HDMI), **초기 state**(제스처 뒤: suspended/running), latencyHint별 baseLatency, 지원 sampleRate 범위, `setSinkId` 지원                                                                                                                      | T2    | ★★     |
| A5  | live FFT (알리 재현) | §2.2 그래프 → 읽기 → 즉시 해제. FFT 값이 불안정하므로 3~5회 실행해 최빈값 사용                                                                      | 회차별 1024 bin 값과 해시, 최빈 해시, baseLatency+state, 첫 콜백까지 지연                                                                                                                                                                                                                                                                          | T4    | ★      |
| A6  | 음성 합성 목록       | `speechSynthesis.getVoices()`                                                                                                                       | 음성별 name, lang, localService, default, voiceURI(`voiceschanged` 대기)                                                                                                                                                                                                                                                                           | T1    | ★★★    |
| A7  | 오디오 코덱·공간음향 | `canPlayType`, `MediaSource.isTypeSupported`, `MediaCapabilities.decodingInfo`                                                                      | mp4a.40.2/40.5, opus, flac, ac-3, ec-3, alac, dts 등 지원 결과, `spatialRendering` 지원                                                                                                                                                                                                                                                            | T1    | ★★     |
| A8  | 마이크 트랙          | `getUserMedia` 후 `getSettings()`/`getCapabilities()`                                                                                               | sampleRate, sampleSize, channelCount, echoCancellation, autoGainControl, noiseSuppression, latency, 장치 라벨, deviceId, groupId                                                                                                                                                                                                                   | T3    | ★★★    |
| A9  | 음향 특성 (연구)     | 스피커 스윕 재생 → 마이크 녹음                                                                                                                      | 주파수 응답 곡선, 잡음 바닥                                                                                                                                                                                                                                                                                                                        | T3/T4 | ?      |

- A3: 플랫폼 디코더(Apple AudioToolbox, Windows Media Foundation)와 FFmpeg 계열이 서로 다른 PCM을 내는지 검증이 필요하다.
- A4 해석
  - sampleRate는 출력 장치 설정을 따른다(44.1/48/96 kHz).
  - 블루투스 출력이면 outputLatency가 클 것으로 예상된다 **[추론]**.
  - 초기 state는 생성 직후 동기적으로 읽는다. 제스처 뒤 Chromium은 생성 중에 렌더링을 시작하므로 `running`이다. Gecko와 (명세상) WebKit은 시작이 허용돼도 그 순간에는 `suspended`이고, 나중의 statechange로 `running`이 된다. 그래서 이 값은 Chromium과 Gecko/WebKit을 가를 뿐, Chrome의 Media Engagement나 Firefox 자동재생 설정·차단 정책은 드러내지 않는다. 정책을 읽으려면 첫 statechange를 제한 시간 안에서 기다린 뒤 닫는 `audio.live.props` v2가 필요하다(별도 변경과 버전 올림).
- A6: OS, 설치된 언어팩, 브라우저(Edge의 온라인 Natural 음성, Chrome의 Google 음성)를 드러낸다.
- A7: `spatialRendering` 지원은 Dolby Atmos 등 공간음향 장치의 단서다.
- A9: 같은 모델의 개별 기기까지 구분되는지는 연구 과제다.
- **제외**: 초음파 비컨을 이용한 크로스디바이스 추적. 마이크 권한이 필요하고 윤리 문제가 크다.

### 4.6 미디어·DRM·WebRTC (T1. M3는 T3, M6 일부는 서버 결합)

| ID  | 신호        | 방법                                                                            | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                                                                                                    | 안정성 | 식별력 |
| --- | ----------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ |
| M1  | 비디오 코덱 | `canPlayType`, `isTypeSupported`, `MediaCapabilities.decodingInfo/encodingInfo` | H.264 프로파일, HEVC(hvc1/hev1), VP8, VP9 프로파일(10bit·HDR), AV1(main·10bit), Dolby Vision 지원 여부. 각 구성의 supported / smooth / **powerEfficient**, HDR 메타데이터(smpteSt2086/2094), 색역, 전달함수(pq/hlg)                                                                                                                                                                                                     | S~M    | ★★★    |
| M2  | WebCodecs   | `VideoDecoder/VideoEncoder/AudioEncoder.isConfigSupported`                      | 코덱×해상도 단계×`hardwareAcceleration`(prefer-hardware/software) 지원 결과                                                                                                                                                                                                                                                                                                                                             | S~M    | ★★     |
| M3  | EME·DRM     | `requestMediaKeySystemAccess`                                                   | com.widevine.alpha의 robustness별 지원(SW_SECURE_CRYPTO ~ HW_SECURE_ALL → L1/L3), 암호화 방식(cenc·cbcs·cbcs-1-9)과 persistent-license 지원. com.microsoft.playready와 .hardware의 robustness(기본값·150·2000·3000), com.apple.fps(1_0~3_0), org.w3.clearkey. `getConfiguration()`의 initDataTypes, sessionTypes, persistentState, distinctiveIdentifier, 허용된 비디오·오디오 capability(robustness, encryptionScheme) | S      | ★★     |
| M4  | WebRTC 코덱 | `RTCRtpSender/Receiver.getCapabilities('audio'/'video')`                        | mimeType, clockRate, channels, sdpFmtpLine(H.264 profile-level-id 등), headerExtensions 목록·순서                                                                                                                                                                                                                                                                                                                       | M      | ★★     |
| M5  | SDP         | `createOffer()`                                                                 | 정규화한 SDP 해시(코덱 순서, fmtp, extmap, ice-options), `generateCertificate` 지원 알고리즘                                                                                                                                                                                                                                                                                                                            | M      | ★★     |
| M6  | ICE·IP      | 자체 STUN/TURN으로 후보 수집 + 서버 로그                                        | host 후보(mDNS `.local` 또는 사설 IP), srflx 후보(공인 IP), IPv6, relay, 서버측 STUN 로그(UDP 소스 IP:port), IP가 다른 두 STUN 서버로 측정한 NAT 매핑 유형                                                                                                                                                                                                                                                              | V      | ★★     |

- M1 해석: powerEfficient는 하드웨어 디코딩 여부를 보여 주므로 GPU 세대를 추정하는 단서가 된다. 예를 들어 Windows의 HEVC 확장 설치 여부나 AV1 하드웨어 디코더 유무.
- M3 해석: Widevine 보안 수준(L1/L3)과 PlayReady 보안 수준(2000/3000)으로 하드웨어 보안 디코딩 경로가 있는지 추정할 수 있다.
- M3 티어: 키 시스템 요청은 브라우저에 따라 권한 프롬프트나 CDM 설치 안내를 띄울 수 있다. 그래서 M3는 T3이고(`may_prompt`), 방문자가 encrypted-media 수집에 동의한 뒤 t5 단계에서만 실행한다.
- M3 범위: Gecko에서는 org.w3.clearkey만 요청한다. 상용 CDM을 요청하면 데스크톱 Firefox가 DRM 알림 표시줄을 띄우고 CDM 다운로드를 시작할 수 있기 때문이다. com.microsoft.playready.recommendation 계열은 Windows Chromium이 접근할 때마다 콘솔 경고를 남기므로(§7.5) 요청하지 않는다. `MediaKeys`는 만들지 않는다. CDM 프로비저닝(Android에서는 네트워크 통신)이나 라이선스 교환이 시작될 수 있기 때문이다. 그래서 `MediaKeys`가 있어야 하는 `getStatusForPolicy`(HDCP 정책)는 수집하지 않고, 모니터·케이블의 HDCP 능력도 추정하지 않는다.
- M6 해석: srflx IP가 HTTP 요청의 IP와 다르면 프록시나 VPN을 우회한 실제 IP가 노출된 것이다.
- **주의**: 로컬 네트워크·localhost 스캔은 Chrome 142 이후 LNA 권한 프롬프트가 뜬다. T3/T4로 격리한다.

### 4.7 JS 엔진·런타임 (T1)

| ID  | 신호               | **저장할 원시 정보**                                                                                                                                                                                                                                                                                                                                 | 안정성 | 식별력 |
| --- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ |
| J1  | Math 정밀도·CPU    | acos/acosh/asin/asinh/atan/atanh/atan2/cbrt/cos/cosh/exp/expm1/log1p/pow/sin/sinh/tan/tanh에 특정 입력을 넣은 결과(예: `tan(-1e300)`, `sinh(1)`, `expm1(1)`. FP Pro는 24종) → 엔진의 libm과 CPU. 추가로 `Infinity - Infinity`로 만든 NaN의 부호 비트(Float32 최상위 바이트가 x86은 255, ARM은 127. FingerprintJS의 architecture 방식) → CPU 아키텍처 | S~M    | ★★     |
| J2  | 오류·스택          | 오류 메시지 문구(null 속성 접근 등), stack 형식, `Error.captureStackTrace` 유무, 최대 재귀 깊이, 네이티브 함수 `toString` 형식, `eval.toString().length`(Chrome 33 / Firefox 37)                                                                                                                                                                     | M      | ★★     |
| J3  | 최신 ES 기능 존재  | Float16Array, `Uint8Array.fromBase64`, `Promise.try`, `RegExp.escape`, `Error.isError`, `Math.sumPrecise`, Iterator helpers, Set 메서드, Temporal, Intl.DurationFormat, explicit resource management 등 → 버전 추정                                                                                                                                  | M      | ★★     |
| J4  | WebAssembly        | `WebAssembly.validate`로 기능 탐지(SIMD, relaxed-SIMD, threads, exceptions/exnref, GC, tail-call, memory64, multi-memory, JS string builtins, JSPI). **relaxed-SIMD 결과값**(`relaxed_madd`의 FMA 사용 여부, 범위 밖 `relaxed_trunc` 처리가 x86과 ARM에서 다름) → CPU 판별 **[추론]**, Chromium 우선                                                 | S~M    | ★★     |
| J5  | 타이머             | `performance.now()` 해상도·지터, crossOriginIsolated·SharedArrayBuffer 가용성, `performance.timeOrigin`과 `Date.now()`의 차이(클럭)                                                                                                                                                                                                                  | M      | ★      |
| J6  | 성능 마이크로벤치  | 정수·부동소수·메모리 접근·정규식 연산의 상대 속도 비율, 워커 병렬 확장성(→ 실제 코어 수 추정)                                                                                                                                                                                                                                                        | S~V    | ★      |
| J7  | 실행 컨텍스트 비교 | 메인 스레드, Dedicated/Shared/Service Worker, sandbox iframe 각각의 UA, languages, hardwareConcurrency, 타임존, WebGL(OffscreenCanvas), 폰트 → 불일치는 위조 신호                                                                                                                                                                                    | —      | 탐지   |
| J8  | 변조(lie) 탐지     | navigator getter 디스크립터의 위치, `Function.prototype.toString` 결과, Proxy 흔적, 네이티브 함수의 `prototype` 속성 유무, 오류 스택의 확장 프로그램 경로, 깨끗한 iframe 원본과의 비교, getter 실행 시간                                                                                                                                             | —      | 탐지   |

### 4.8 하드웨어·센서 (T1~T3)

| ID  | 신호           | **저장할 원시 정보**                                                                                                                                                               | Tier                                       | 식별력 |
| --- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------ |
| H1  | 모션·방향 센서 | DeviceMotion/Orientation 원시 샘플 100개 이상(가속도·자이로), interval, 정지 상태의 바이어스·노이즈 → 공장 보정값 기반 지문(SensorID, IEEE S&P 2019. iOS 12.2에서 완화)            | T1(Android)/T3(iOS 13+는 권한·제스처 필요) | ★★     |
| H2  | Generic Sensor | Accelerometer/Gyroscope/Magnetometer 가용성과 최대 주파수                                                                                                                          | T1                                         | ★      |
| H3  | 터치·포인터    | maxTouchPoints, Touch.radiusX/Y·force, PointerEvent pressure·tilt, `getCoalescedEvents()`로 측정한 **마우스 폴링 레이트**(125/500/1000 Hz)                                         | T2                                         | ★★     |
| H4  | 화면 상세      | `getScreenDetails()`: 화면별 label(모니터 모델명), isInternal, isPrimary, DPR, 좌표                                                                                                | T3                                         | ★★★    |
| H5  | 장치 목록      | 미디어 장치 라벨(예: "AirPods Pro"), deviceId(오리진별 지속), groupId. WebUSB/WebHID/Serial/Bluetooth로 허용된 장치의 vendorId·productId·serialNumber. Web MIDI 입출력 이름·제조사 | T3                                         | ★★★    |
| H6  | 위치           | Geolocation(위경도·정확도), GeoIP와 비교                                                                                                                                           | T3                                         | ★★★    |

### 4.9 저장소 기반 식별자 (지문과 결합해 쓰는 상태 정보)

| ID  | 항목                 | 내용                                                                                                                                                                          | 정책                                                   |
| --- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| S1  | 1P 식별자 보존 감사  | 서버가 설정한 HttpOnly 쿠키, localStorage, IndexedDB, Cache Storage, OPFS에 같은 무작위 ID를 기록 → 재방문 시 어느 저장소가 살아남았는지 확인(삭제 습관·프라이버시 모드 추정) | 삭제된 ID를 다른 저장소 값으로 **재생성하지 않음**     |
| S2  | 세션 상관 키         | 세션 ID(쿠키) ↔ 연결 4-튜플 ↔ TLS/H2/TCP 지문                                                                                                                                 | §6.2                                                   |
| S3  | 완화된 슈퍼쿠키      | HSTS, 파비콘 캐시, ETag, window.name                                                                                                                                          | 캐시 분할로 대부분 무력화. 문서화만 하고 구현하지 않음 |
| S4  | Push 구독 엔드포인트 | 알림 권한이 있으면 프로필별 고유 값                                                                                                                                           | T3, 동의한 경우에만                                    |

### 4.10 확장 프로그램·설치 소프트웨어·실행 환경 (T1/T4)

| ID  | 항목                 | **수집 정보**                                                                                                                                                                                                                                              | Tier |
| --- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| E1  | 광고 차단 탐지       | 미끼 요소(`class="ad-banner"` 등)의 숨김 여부, 미끼 요청 차단 여부, 필터 리스트별 미끼로 어느 리스트인지 추정                                                                                                                                              | T1   |
| E2  | 확장 프로그램 흔적   | DOM 주입 흔적(속성·요소·스타일), 전역 변수. `web_accessible_resources` 프로빙(Chromium만. MV3 `use_dynamic_url`이면 불가, Firefox는 설치별 UUID라 불가)                                                                                                    | T4   |
| E3  | 설치 소프트웨어 단서 | 폰트(Office·Adobe·한컴), 코덱(Windows HEVC 확장), 음성(언어팩), Windows 11 여부. DRM 수준은 키 시스템 요청이 필요하므로 E3에서 읽지 않고, encrypted-media 동의 뒤 M3(T3)에서만 얻는다                                                                      | T1   |
| E4  | VM·RDP·에뮬레이터    | WebGL renderer(VMware SVGA 3D, VirtualBox, Microsoft Basic Render Driver, llvmpipe, SwiftShader, Parallels), 오디오 출력 장치 부재, 하드웨어 디코딩 전무, 낮은 코어·메모리, 전형적인 VM 해상도, 데이터센터 ASN                                             | T1   |
| E5  | 자동화·헤드리스      | `navigator.webdriver`, chromedriver 흔적(`cdc_*`), Playwright·Puppeteer 바인딩 흔적, CDP 연결 부작용, outer와 inner 크기가 같음, 기본 800×600, 음성 0개, 미디어 장치 0개, SwiftShader, `Notification.permission`과 `permissions.query` 불일치, 워커 불일치 | T1   |
| E6  | 안티디텍트 브라우저  | 교차 일관성 규칙(§5.7) + 캔버스 노이즈 패턴 + getter 위조 흔적 + 네트워크 지문과 JS 지문 불일치                                                                                                                                                            | T1   |

- E5 주의: CDP 부작용 기반 탐지는 브라우저 버전에 따라 유효성이 달라지므로 지속적으로 검증해야 한다.
- **제외**: 커스텀 프로토콜 스킴 플러딩(설치 앱 탐지, 2021). 팝업이 떠서 UX를 깨고 대부분 완화됐다. T4에 문서화만 한다.

### 4.11 행동 생체 (T2)

| ID  | 항목          | **수집 정보** (원시 이벤트 스트림 + `event.timeStamp`)                                                                                                                                       |
| --- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | 마우스·포인터 | (timestamp, x, y, buttons, movementX/Y, pointerType, pressure, tilt, isTrusted) → 속도·가속도·저크·곡률·정지 분포, 클릭 dwell, 더블클릭 간격, coalesced 이벤트로 측정한 폴링 레이트          |
| K2  | 스크롤        | wheel deltaY, deltaMode, 값의 연속성(마우스 휠 대 터치패드, OS 스크롤 설정), 관성 패턴                                                                                                       |
| K3  | 키보드        | keydown/keyup 타이밍(dwell, flight, 연속 두 키 지연), `code`와 `key`의 대응(자판 배열), 자동 반복 간격(OS 설정), IME composition 이벤트 패턴(한글 IME 종류 단서). **키 값 자체는 저장 금지** |
| K4  | 터치          | 접촉 반경·압력, 제스처 속도, 터치 중 기기 미세 진동(모션 센서)                                                                                                                               |
| K5  | 페이지 행동   | 첫 상호작용까지 시간, 포커스·가시성 전환, isTrusted 비율 → 봇 탐지                                                                                                                           |

### 4.12 알려졌지만 구현하지 않는 기법

| 기법                                               | 제외 사유                                     |
| -------------------------------------------------- | --------------------------------------------- |
| localhost를 통한 앱-웹 신원 결합(2025 Meta·Yandex) | 플랫폼 정책·법 위반 소지. Chrome LNA로 차단   |
| 스킴 플러딩(설치 앱 탐지)                          | UX 파괴, 대부분 완화                          |
| `:visited`·캐시 타이밍 기반 방문 기록 추정         | 완화됨(Chrome 136 `:visited` 분할, 캐시 분할) |
| HSTS·파비콘 슈퍼쿠키, 식별자 재생성                | 완화됐고 법적 위험이 큼                       |
| 마이크로아키텍처 부채널(Spectre류, WebGPU-SPY)     | 공격 기법에 해당                              |
| 초음파 비컨 크로스디바이스 추적                    | 마이크 필요, 윤리 문제                        |
| 카메라 센서 PRNU                                   | 카메라 필요, 과도한 수집                      |
| DRM 고유 식별자 추출                               | 라이선스 서버 필요, 약관 위반                 |

---

## 5. 지문 생성 파이프라인

### 5.1 수집 레코드 스키마

```json
{
  "sid": "세션 ID",
  "signal": "audio.offline.compressor",
  "v": 1,
  "ctx": "window",
  "ok": true,
  "err": null,
  "ms": 23.4,
  "raw": { "sumAbs": 124.04347527516074, "bufHash": "9f2c..." },
  "norm": { "sumAbs": "124.0434752" },
  "hash": "c1d5...",
  "stable2x": true,
  "tier": "T1"
}
```

### 5.2 정규화 규칙

- **집합형**(폰트, 확장, 음성, 코덱)은 정렬한 뒤 해시한다. 원래 순서도 별도 필드로 보존한다(순서 자체가 신호일 수 있음).
- **부동소수**는 원시값을 보존하고, 노이즈가 있는 신호에 한해 반올림 버전을 추가로 만든다.
- **버전 문자열**은 major(안정 계층용)와 full(정밀 계층용)로 분리한다.
- **휘발 필드**(배터리, rtt, 현재 창 크기, IP)는 browserFP와 deviceFP에서 제외하고 매칭 점수에만 쓴다.
- 신호마다 정규화 함수에도 버전을 붙인다. 브라우저 변경에 대응해 재계산할 수 있어야 한다.

### 5.3 안정성 분류와 가중치

- 레지스트리의 기본값(S/M/V)으로 시작하고, 쿠키로 확인된 재방문 쌍에서 "Δt 경과 후 값 유지 확률"을 측정해 갱신한다.
- 가중치는 `w_i = f(식별력_i, 안정성_i, 수집 성공률_i)` 형태로 정한다. OS·브라우저 계열별로 따로 학습한다.

### 5.4 식별자 계층

| 계층          | 정의                      | 구성                                          | 용도                                              |
| ------------- | ------------------------- | --------------------------------------------- | ------------------------------------------------- |
| L1 signalHash | 신호별 해시               | 정규화값 → MurmurHash3 x64 128 또는 xxHash64  | 저장·비교                                         |
| L2 browserFP  | 브라우저 지문(정확 일치)  | S+M 등급 클라이언트 신호                      | 같은 브라우저 재방문. 브라우저 업데이트 시 변경됨 |
| L3 deviceFP   | 기기 지문(크로스브라우저) | 하드웨어·OS 수준 신호만                       | 같은 기기의 다른 브라우저 연결                    |
| L4 networkFP  | 네트워크 지문             | JA4 + Akamai H2 + JA4T/p0f + 헤더 순서 + JA4H | 클라이언트 스택 판별, 위조 탐지                   |
| L5 visitorId  | 서버 할당 방문자 ID       | 저장 식별자 → 없으면 퍼지 매칭(§5.5)          | 최종 식별                                         |

- L3 구성 예: GPU(일반화한 renderer, WebGPU limits), 화면 해상도·DPR·색심도, 타임존, OS 기본 폰트 부분집합, CPU 코어 수, 오디오 CPU 클래스, TCP/IP OS 지문, IP 접두사. 크로스브라우저 지문의 근거는 Cao 외(NDSS 2017).

### 5.5 방문자 연결(퍼지 매칭) 알고리즘

Fingerprint Pro의 관측된 동작(WWW '26, §3.3)과 FP-STALKER(IEEE S&P 2018)를 참고한다.

1. **저장 식별자 우선**: 서버가 설정한 1P 쿠키 ID가 있으면 그 ID를 쓰고 지문은 갱신한다. 속성이 크게 바뀌었으면(OS·브라우저 변경) ID는 유지하되 위조 플래그를 남긴다. FP Pro도 같은 방식으로 동작한다.
2. **후보 검색(blocking)**: 최근 N일 지문 중 IP /24, JA4, GPU renderer, 타임존, 화면 해상도 가운데 2개 이상 일치하는 것을 후보로 고른다.
3. **하드 규칙으로 탈락**: 다음 속성이 다르면 후보에서 뺀다.
   - OS 계열, CPU 아키텍처, 오디오 CPU 클래스
   - FP Pro 실험에서 같은 ID 안에서 항상 유지된 속성: colorDepth, pixelDepth, hardwareConcurrency, deviceMemory, maxTouchPoints, screen.width/height, WebGL renderer
   - 브라우저 버전은 증가 방향만 허용한다.
4. **휘발 속성은 점수에서 빼거나 가중치를 크게 낮춘다**: outerWidth/outerHeight, availHeight/availTop, screenX, UA·fullVersionList·appVersion의 버전 부분.
5. **IP 맥락에 따라 엄격도를 조절한다**: 같은 /24 안이면 캔버스·폰트·셰이더 정밀도의 변화를 허용하고, /24를 벗어나면 이 속성들도 일치해야 한다.
6. **사설 모드를 탐지하면 관대하게 매칭한다**: 저장소가 비어 있는 상태이므로 하드 규칙 속성 위주로 판정한다.
7. **점수 계산**: 신호별 일치도(정확 일치, 집합 Jaccard, 수치 거리) × 가중치를 합산한다. 모델은 로지스틱 회귀에서 시작해 랜덤 포레스트나 GBDT로 확장하고, 쿠키로 확인된 재방문을 정답 라벨로 쓴다.
8. **판정**: 점수 ≥ τ_high면 같은 방문자, τ_low ~ τ_high면 확률적 링크(보류, 추가 신호 대기), < τ_low면 신규 방문자.
9. **위조·봇 플래그**: UA 완전 변경이나 platform·oscpu·vendor 불일치에는 위조 플래그, 언어 불일치에는 봇 플래그를 남긴다(§5.7 규칙과 연동).
10. **링크 감사**: 링크마다 방법(저장 ID/퍼지), 점수, 기여 상위 신호를 기록한다.

### 5.6 평가 지표

- **고유 비율**(% unique), **Simpson 지수**(무작위로 고른 두 사용자가 같은 지문을 가질 확률. 1/Simpson이 "N명 중 1명"), 코호트 크기 분포. 모두 OS별로 따로 보고한다. Mozilla 논문은 Σp²와 불편 추정식 중 무엇을 썼는지 밝히지 않았으므로, 툴킷은 불편 추정식 Σnᵢ(nᵢ−1)/N(N−1)을 쓰고 이를 명시한다.
- **SMR(single-measurement removal)**: 신호 하나를 뺐을 때 고유 상태에서 벗어나는 사용자 비율. 엔트로피나 Simpson 지수보다 실제 영향을 잘 보여 준다.
- Shannon 엔트로피와 정규화 엔트로피(참고용), 방문자별 surprisal(−log2 p).
- **누적 고유성 곡선**: 탐욕적 순위로 신호를 하나씩 추가할 때의 고유 비율(Mozilla 방식).
- **정확 해시 고유성과 퍼지 연결 고유성을 함께 보고한다**: 정확 해시는 고유성을 과대평가한다(WWW '26에서 서로 다른 해시 2,000개 중 24~33%가 병합).
- **표본 크기 주의**: 고유 비율은 표본이 작을수록 높게 나온다. Mozilla 데이터에서는 약 400만 명을 넘어서야 안정됐다. 표본 크기를 항상 함께 표기하고, 부트스트랩으로 표본 크기별 곡선을 그린다.
- 안정성: 재방문 시 일치율(1일·7일·30일).
- 링크 precision/recall, 크로스브라우저 연결 정확도.
- 수집 성공률, 수집 시간 p50/p95.

### 5.7 교차 일관성(위·변조) 규칙 예시

| #   | 규칙                                                                                        | 의심 대상                           |
| --- | ------------------------------------------------------------------------------------------- | ----------------------------------- |
| 1   | UA의 OS ≠ `navigator.platform` 또는 UA-CH platform                                          | UA 스푸핑                           |
| 2   | UA는 Chrome인데 JA4·Akamai H2가 Firefox, curl, Go 등과 일치                                 | 자동화, 위조                        |
| 3   | UA가 주장하는 버전과 API 존재 벡터로 추정한 버전의 차이가 2 이상                            | UA 스푸핑                           |
| 4   | UA는 Chrome 131 이상인데 TLS에 PQ 키 쉐어가 없음                                            | 위조(엔터프라이즈 정책은 예외 처리) |
| 5   | H2 pseudo-header 순서가 브라우저 계열과 맞지 않음                                           | 위조                                |
| 6   | TCP 초기 TTL로 추정한 OS(64 → Linux/macOS/Android, 128 → Windows)와 UA의 OS가 다름          | 프록시, VM, 위조                    |
| 7   | MSS가 작고 ASN이 데이터센터                                                                 | VPN, 터널                           |
| 8   | Intl 타임존과 GeoIP 타임존이 다름                                                           | VPN, 프록시                         |
| 9   | `Accept-Language`와 `navigator.languages`가 다름                                            | 위조                                |
| 10  | WebRTC srflx IP ≠ HTTP IP                                                                   | 프록시                              |
| 11  | DNS 리졸버 국가 ≠ IP 국가                                                                   | VPN                                 |
| 12  | 메인 스레드와 워커의 hardwareConcurrency·UA·타임존이 다름                                   | 안티디텍트                          |
| 13  | WebGL renderer가 Apple인데 UA는 Windows. 일반 소비자 UA인데 renderer가 SwiftShader/llvmpipe | 위조, 헤드리스, VM                  |
| 14  | WebGPU adapter vendor와 WebGL UNMASKED vendor가 다름                                        | 위조                                |
| 15  | 폰트 집합이 OS와 맞지 않음(Windows UA인데 Segoe UI가 없고 Apple SD Gothic Neo가 있음)       | 위조                                |
| 16  | 오디오 CPU 클래스와 UA-CH architecture가 다름                                               | 위조                                |
| 17  | Math 결과가 주장하는 엔진과 맞지 않음                                                       | 위조                                |
| 18  | Canvas·Audio 2회 실행 결과가 다르거나 단색 readback에 편차가 있음                           | Brave, Safari AFP, 안티디텍트       |
| 19  | 화면 크기 < 창 외부 크기, availHeight > height                                              | 위조                                |
| 20  | 기기 모델 대비 DPR이나 해상도가 불가능한 값                                                 | 위조                                |
| 21  | 음성 목록이 OS와 맞지 않음(Windows UA인데 macOS 음성)                                       | 위조                                |
| 22  | 코덱 지원이 OS와 맞지 않음                                                                  | 위조                                |
| 23  | `navigator.webdriver`, CDP 흔적, getter가 네이티브가 아님                                   | 자동화                              |
| 24  | isTrusted=false 이벤트, 클릭 전 마우스 이동 없음, 완전히 직선인 이동                        | 봇                                  |
| 25  | CSS 전용 프로빙 결과와 JS 보고값(화면·미디어 쿼리 등)이 다름                                | JS 계층 스푸핑                      |

### 5.8 서비스별 지문 어댑터 계층

수집한 원시 신호(클라이언트 + 네트워크 캡처)로 **각 서비스·라이브러리·표준이 계산하는 지문 값을 재현**하는 계층이다(사용자 요구사항. 설계 초안은 리서치 분기 세션, 근거는 [research/prior-art.md](research/prior-art.md)).

**용도**

- 리포트: 한 화면에 "내 FingerprintJS ID, ThumbmarkJS ID, JA4, Akamai HTTP/2 지문"을 보여 준다. 데모의 화제 장치가 된다.
- 비교 평가: 같은 데이터로 서비스별 고유 비율과 병합률을 비교한다(Mozilla 방식).
- 위조 탐지: 어댑터 사이의 불일치(예: JA4는 Firefox인데 FingerprintJS 구성요소는 Chrome)를 §5.7 규칙의 입력으로 쓴다.
- 매칭 검증: §5.5 매칭 엔진을 상용 서비스 동작 모델과 비교한다.

**위치**: 수집(원시) → 정규화 → **어댑터** → 평가·매칭·리포트. 서버가 저장된 원시 증거 위에서 실행하므로, 알고리즘이 바뀌면 과거 데이터에 다시 돌릴 수 있다(§6.7).

**인터페이스**

- `adapter = { id, target(서비스와 버전 고정), fidelity, requires(신호 ID 목록), compute(raw) → { value, components, missing[] } }`
- 필요한 신호를 못 모았으면 값 대신 `null`과 `missing` 목록을 돌려준다.
- 레지스트리의 "이 신호를 쓰는 어댑터" 역참조는 어댑터의 `requires`에서 코드 생성으로 만든다. 두 곳에 손으로 적지 않는다.
- A등급 재현에는 대상 라이브러리와 같은 입력이 필요하다. 그래서 W1·W2 수집기는 대상 라이브러리의 측정 방식을 변형으로 포함한다(예: R1의 FingerprintJS 캔버스, A1의 FingerprintJS 오디오 파라미터, R4의 FingerprintJS 폰트 52종).

**충실도 등급**

| 등급             | 뜻                                                        | 대상                                                                                                                                         | 검증                                                                              |
| ---------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A 정확 재현      | 공개 알고리즘을 그대로 구현                               | FingerprintJS OSS(v5 이상, 버전 고정), ThumbmarkJS, ClientJS, CreepJS, JA3·JA3N·JA4·JA4H·JA4T, Akamai HTTP/2 문자열, PeetPrint, p0f 시그니처 | 고정 브라우저에서 실제 라이브러리를 돌린 출력(골든 벡터)과 비트 단위 일치         |
| B 측정 집합 모델 | 공개 연구로 알려진 상용 벤더의 측정 집합에 대한 정확 해시 | Fingerprint Pro, Signifyd, Akamai, Human, Sift (근거: Mozilla CCS '26 부록, WWW '26 페이로드 분석)                                           | 연구에 나온 측정 집합과 일치. **실제 벤더 ID가 아니라 상한 모델**임을 결과에 명시 |
| C 매칭 동작 모사 | 관찰된 매칭 정책을 구현해 "같은 방문자로 볼지" 예측       | WWW '26의 Fingerprint Pro 동작(쿠키 우선, IP /24 허용, 하드 속성, 사설 모드 완화, 위조·봇 플래그)                                            | 실제 서비스와의 비교는 정식 계정과 약관 범위 안에서만                             |
| D 제외           | 만들지 않음                                               | 벤더의 실제 visitorId(서버의 비밀 상태라 재현 불가). 벤더 페이로드 복호화나 난독화 스크립트 역공학에 기반한 구현(약관·법적 위험)             | —                                                                                 |

- B·C 등급은 공개 연구 자료만 근거로 한다.
- **라이선스**: FingerprintJS는 v5 이상(MIT)만 참조하고 v4(BSL 1.1) 코드는 쓰지 않는다. JA4(TLS 클라이언트)는 BSD-3이지만 JA4H·JA4T 등 JA4+는 FoxIO License 1.1이라, 상업 이용 조건을 확인한 뒤 활성화한다. CreepJS·ClientJS·ThumbmarkJS 라이선스도 확인한다.
- **구현 위치**: 네트워크 어댑터(JA3·JA4·Akamai·PeetPrint·p0f)는 W3가 Go로 구현해 수집 시점과 재계산에서 같은 코드를 쓴다. 클라이언트 라이브러리 어댑터와 B·C 등급은 새 트랙 W9가 `analysis/`에 구현한다. 골든 벡터는 W6의 고정 브라우저 이미지에서 실제 라이브러리를 실행해 만든다.
- **테스트**: 어댑터별 골든 벡터, 브라우저 릴리스마다 회귀, 대상 라이브러리·벤더 알고리즘 버전 변경 감지(고정 버전과 최신 버전 출력 비교).

---

## 6. 시스템 아키텍처

```
┌──────────────── 브라우저 ────────────────┐
│  수집 SDK (TypeScript, 의존성 없음)        │
│   ├ 메인 스레드 수집기 (T1/T2/T3)          │
│   ├ Dedicated/Shared Worker 수집기         │
│   ├ Service Worker 수집기                  │
│   ├ sandbox iframe 수집기                  │
│   └ CSS 전용 프로브 (No-JS)                │
└──┬───────────┬──────────┬──────────┬────────┘
   │HTTPS(H1/H2)│HTTP/3    │STUN/TURN │DNS(고유 서브도메인)
┌──▼───────────▼──────────▼──────────▼───────────────────┐
│  지문 수집 프론트 서버 (Go, TLS 직접 종단, CDN 없음)       │
│   ├ syncap : SYN 캡처(eBPF/AF_PACKET) → p0f/JA4T        │
│   ├ tlscap : ClientHello 원시 캡처 → JA3/JA3N/JA4       │
│   ├ h2cap  : SETTINGS/WINDOW_UPDATE/PRIORITY/헤더 순서   │
│   ├ h1cap  : 원시 요청 바이트 → 헤더 순서·대소문자        │
│   ├ quiccap: transport params + ClientHello             │
│   ├ rtt    : TCP_INFO + WebSocket ping                  │
│   ├ stun   : STUN/TURN (pion) → srflx, NAT 유형         │
│   ├ dnsauth: 권한 DNS (miekg/dns) → 리졸버·ECS           │
│   ├ cssprobe: 조건부 리소스 엔드포인트                   │
│   └ ingest : /collect (SDK 페이로드)                    │
└──────────────────────┬──────────────────────────────────┘
                       ▼
     Redis (세션↔연결 상관, 단기) ── ipintel (GeoIP/ASN/VPN/Tor)
                       ▼
     ClickHouse (신호 원시·분석)   PostgreSQL (방문자·링크·규칙)
                       ▼
  분석 서비스 (Python/Go): 정규화 · 해시 계층 · 엔트로피/Simpson ·
  퍼지 매칭 · 일관성 규칙 엔진 · ML(GPU 타이밍/링크 모델)
                       ▼
  리포트 UI: 방문자 "내 지문" 화면 / 연구 대시보드
```

### 6.1 구성요소

| 구성요소    | 기술                                                                                                            | 역할                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 수집 SDK    | TypeScript, esbuild, ESM + IIFE 빌드                                                                            | 수집기 레지스트리, 스케줄러, 타임아웃, 전송  |
| 프론트 서버 | Go (`crypto/tls` + 래핑 리스너, `x/net/http2` Framer, quic-go, pion/turn, miekg/dns, cilium/ebpf 또는 gopacket) | T0 캡처, 수집 API                            |
| 상관 저장소 | Redis                                                                                                           | (sid, conn_id, 4-튜플, nonce) 매핑, TTL 10분 |
| 분석 DB     | ClickHouse                                                                                                      | 신호 롱 포맷 테이블, 엔트로피·코호트 집계    |
| 서비스 DB   | PostgreSQL                                                                                                      | visitors, links, anomalies, consent          |
| 분석 서비스 | Python(pandas/scikit-learn/PyTorch) + Go                                                                        | 매칭, 규칙, 모델                             |
| UI          | React(또는 Svelte)                                                                                              | 리포트·대시보드                              |

### 6.2 상관(correlation) 설계

- **문서 요청**: 서버가 `sid` 쿠키를 발급하고 페이지에 nonce를 넣는다. 연결 수준 지문(TLS/H2/TCP)은 `conn_id`에 묶인다.
- **SDK 전송**: `POST /collect`가 같은 연결이나 새 연결로 도착하면 (sid, conn_id) 쌍을 기록한다. 세션당 여러 연결을 허용한다(H2 연결 병합, H3 별도 연결).
- **SYN 캡처**: (src_ip, src_port, dst_port) 키로 `accept()` 시점에 조회한다.
- **DNS 프로브**: SDK가 `https://<nonce>.r.example.com/p.gif`를 로드한다. DNS 로그(nonce → 리졸버)와 HTTP 로그(nonce → sid)를 결합한다.
- **WebRTC**: TURN `username`에 nonce를 넣거나(서버 할당 로그와 결합), 클라이언트가 보고한 srflx (ip, port)를 STUN 로그와 대조한다.
- **RTT**: 같은 오리진의 WebSocket에서 서버가 ping을 보내 앱 RTT를 재고, 커널 `TCP_INFO`의 tcpi_rtt와 비교한다.

### 6.3 배포 제약

- 지문 수집 엔드포인트 앞에 **TLS를 종단하는 CDN·L7 LB를 두면 안 된다.** 두면 CDN의 지문이 보인다. 대안은 Cloudflare 등이 제공하는 JA4·봇 필드를 헤더로 받는 것이다.
- SYN 캡처에는 raw 소켓이나 eBPF 권한(CAP_NET_RAW/CAP_BPF)이 필요하다.
- UDP 3478(STUN/TURN)과 UDP 443(QUIC)을 열어야 한다.
- DNS 프로브용 서브도메인을 자체 권한 DNS로 NS 위임해야 한다.
- 대부분의 API가 보안 컨텍스트(HTTPS)를 요구한다.
- 고해상도 타이머가 필요한 수집기(J5, R9)는 COOP/COEP를 적용한 별도 페이지에서 실행한다.
- `Accept-CH`, `Critical-CH`, `Permissions-Policy` 헤더를 설정한다.

### 6.4 데이터 모델 (요약)

```
sessions(sid, created_at, ip, ua, consent_level, research_mode)
connections(conn_id, sid, proto, src_ip, src_port, ja3, ja3n, ja4, peetprint,
            akamai_h2, ja4h, ja4t, p0f_label, tls_raw, h2_raw, quic_raw, syn_raw,
            tcp_rtt_ms, created_at)
signals(sid, signal_id, version, ctx, ok, err, ms, raw_json, norm_json, hash, stable2x)
netprobes(sid, resolver_ip, ecs, doh_guess, stun_srflx, nat_type, ws_rtt_ms, rtt_vector)
fingerprints(sid, layer, hash, components_json, algo_version)
visitors(visitor_id, first_seen, last_seen, n_sessions)
links(sid, visitor_id, method, score, top_features_json, created_at)
anomalies(sid, rule_id, severity, details_json)
```

### 6.5 재사용 가능한 오픈소스와 라이선스 확인

| 프로젝트                          | 용도                                                              | 라이선스 메모                                                                                      |
| --------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| FingerprintJS (OSS)               | 수집기 구현 참고, 결과 비교, 어댑터 대상(A)                       | v5.0(2025-10-22)부터 다시 MIT, 현재 5.3.0. v4.x는 BSL 1.1이므로 v5 이상만 참조                     |
| ThumbmarkJS                       | 클라이언트 지문 라이브러리, 어댑터 대상(A)                        | MIT(1.12.0 기준, 리서치 노트)                                                                      |
| CreepJS                           | lie 탐지, 워커 비교 참고, 어댑터 대상(A)                          | 라이선스 확인                                                                                      |
| FPScanner                         | 셀프호스팅 봇 탐지 참고(실행 컨텍스트 간 검증, 서버 검증)         | github.com/antoinevastel/fpscanner, 라이선스 확인                                                  |
| TrackMe (tls.peet.ws)             | Go 기반 JA3/JA4/Akamai/PeetPrint 서버 구현 참고                   | 라이선스 확인                                                                                      |
| malivvan/server/fingerprint       | Go 패키지: JA3·JA4·PeetPrint·Akamai H2·HTTP/1 헤더 순서 계산 참고 | 검색 결과로만 확인, 라이선스 확인                                                                  |
| FoxIO JA4                         | JA4 계열 명세와 참조 구현                                         | JA4(TLS 클라이언트)는 BSD-3. 나머지 JA4+(JA4S/H/L/X/T 등)는 FoxIO License 1.1(상업 이용 조건 확인) |
| p0f v3                            | TCP SYN 시그니처 DB                                               | 라이선스 확인                                                                                      |
| DrawnApart                        | GPU 타이밍 기준 구현                                              | github.com/drawnapart/drawnapart                                                                   |
| Cascading Spy Sheets PoC          | CSS 전용 프로브 기준 구현                                         | github.com/cispa/cascading-spy-sheets, 라이선스 확인                                               |
| GeoLite2 / ipinfo / Tor exit list | IP 인텔리전스                                                     | 각 EULA 확인                                                                                       |

### 6.6 단일 모노레포 구조

**하나의 레포로 가는 이유**

- **계약 공유**: 신호 레지스트리와 스키마를 TS·Go·Python이 함께 쓴다. 수집기·서버·분석을 한 커밋으로 바꿀 수 있어 서로 어긋나지 않는다.
- **재현성**: 커밋 해시 하나가 SDK·서버·분석·스키마 버전을 모두 고정한다. 증거 번들에 이 해시를 남기면 언제든 같은 코드로 다시 계산할 수 있다.
- **화제성**: 스타·이슈·기여가 레포 하나에 모인다.
- **비용**: 다언어 CI가 복잡해진다. 경로 필터로 바뀐 부분만 빌드하고, 배포물(npm·PyPI·Docker·Go 모듈)은 따로 낸다.

**구조** (W0 스캐폴딩 기준)

```
nunchi/
  packages/sdk/          @nunchi/sdk           클라이언트 수집 SDK (TS)
  packages/css-probes/   @nunchi/css-probes    No-JS CSS 프로브 생성기
  packages/demo/         @nunchi/demo          공개 데모 "사이트가 보는 나"
  packages/report-ui/    @nunchi/report-ui     연구·운영 대시보드
  packages/extension/                          무음 오디오·지문 탐지 확장
  server/                Go 모듈                syncap·tlscap·h2cap·h1cap·quiccap·rtt·stun·dnsauth·cssprobe·ingest·bundle
  analysis/              nunchi-analysis       정규화, 해시 계층, 엔트로피·Simpson·SMR, 매칭, 규칙
  registry/              signals.yaml + schema 신호 정의의 단일 원천
  schemas/                                     수집 페이로드·증거 번들·환경 명세 스키마
  repro/                                       리플레이, 환경 명세, 고정 브라우저 이미지, 시뮬레이터
  radar/                                       사이트 스캔 크롤러 (Fingerprinting Radar)
  deploy/                                      docker compose, Helm, Terraform 예시
  docs/                                        계획서, 리서치 노트, 명세, ADR
  scripts/                                     레지스트리 검증, 코드 생성
```

- 도구: pnpm 워크스페이스 + Turborepo(TS), go.work(Go), uv(Python), Biome·Vitest·ruff·pytest
- 계약 코드 생성: `registry/`와 `schemas/`에서 TS·Go·Python 상수와 타입을 생성해 커밋한다. 생성물이 최신인지 CI가 검사한다.
- 이름 자산(가정, 아직 미등록): GitHub 조직 `nunchi-dev`, npm 스코프 `@nunchi`, PyPI `nunchi-analysis`

### 6.7 재현성 설계: 원시 증거 우선

**목표**: 저장된 관측 하나로 다음 네 가지를 할 수 있어야 한다.

1. **재계산**: 모든 파생값(해시, JA4, 지문 계층, 매칭 점수, 위조 판정)을 비트 단위로 다시 계산한다.
2. **리플레이**: 저장된 세션을 서버 파이프라인에 다시 흘려 같은 결과를 얻는다.
3. **재생성**: 고정된 에뮬레이터·브라우저 환경에서 다시 수집해 같은 원시값이 나오는지 확인한다. 소프트웨어로 결정되는 신호에만 해당한다.
4. **출처 추적**: 어떤 코드·설정·환경에서 나온 값인지 남긴다(분쟁·감사 대응).

**증거 번들** (세션 1개 = 번들 1개, 내용 주소 방식)

| 경로                   | 내용                                                                                                                                                                                              | 형식                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `manifest.json`        | 번들·SDK·서버·레지스트리 버전, 빌드 해시, 수집기 목록과 버전, 동의 수준, (실험실이면) 환경 명세, 파일 목록과 SHA-256, Merkle 루트, 선택적 서명                                                    | JSON (스키마 검증)                                        |
| `client/signals.jsonl` | 신호별 원시값(잘라내지 않음), 오류, 소요 시간, 실행 컨텍스트                                                                                                                                      | JSON Lines. 부동소수는 왕복 보장 형식, 큰 배열은 blob으로 |
| `client/blobs/`        | Canvas PNG 원본 + getImageData RGBA, WebGL readPixels, 오디오 Float32 PCM 전체 버퍼(+WAV), FFT 배열, decodeAudioData 출력, SDP 원문, 폰트 측정 벡터, 행동 이벤트 스트림, CSS 프로브 적중 목록     | 바이너리(리틀엔디언)                                      |
| `network/`             | TCP SYN 패킷, TLS ClientHello 원본 바이트(가능하면 핸드셰이크 pcapng), HTTP/2 프레임 원본, HTTP/1.1 요청 원본, QUIC Initial(ClientHello·transport params), DNS 질의 로그, STUN 트랜잭션, RTT 샘플 | pcapng + 원본 바이트                                      |
| `derived/`             | JA3/JA4/Akamai/p0f, 신호 해시, L1~L5 식별자, 이상 플래그와 알고리즘 버전                                                                                                                          | JSON. **캐시일 뿐**이며 언제든 다시 계산                  |

**재현 등급** (레지스트리의 `repro` 필드)

| 등급          | 뜻                                                                        | 예                                                                                              | 검증 방법                                          |
| ------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `emulator`    | 고정 환경에서 비트 단위로 다시 만들 수 있음                               | navigator, Intl, CSS, 폰트·텍스트 메트릭, JS 엔진 특성, HTTP/2 SETTINGS·헤더                    | 고정 브라우저 이미지로 재수집 후 비교(골든 픽스처) |
| `raw`         | 하드웨어·네트워크에 묶여 재생성은 불가. 원시값으로 재계산·리플레이만 가능 | Canvas·WebGL·OfflineAudio 출력, 코덱·WebRTC 능력, TLS ClientHello(GREASE 무작위), TCP SYN, 센서 | pcap·번들 리플레이, 결정적 재계산                  |
| `statistical` | 매번 값이 달라 분포로만 재현                                              | GPU 타이밍, 성능 벤치, 행동 생체, RTT                                                           | 반복 측정 분포와 허용 오차 비교                    |

- 등급은 **방문자 기기에서 나온 값** 기준이다. Canvas·WebGL·OfflineAudio 출력과 코덱·WebRTC 능력은 방문자 기기에서는 하드웨어에 묶여 `raw`지만, 고정 실험실 환경(소프트웨어 GPU, 고정 CPU 클래스)에서는 결정적이다. 그래서 레지스트리에 `goldenFixture: true`를 붙여 골든 픽스처도 둔다(현재 41개 신호가 골든 픽스처 대상: `emulator` 33개 + 명시 8개).

**도구** (`repro/`)

- **재계산 CLI**: `nunchi recompute --bundle <path> --algo <version>`. 파생값을 다시 만들어 기존 값과 비교한다. 파생 함수는 모두 버전이 붙은 순수 함수다. 방문자·실험실 번들의 네트워크 파생값(JA3·JA4 등)은 보관한 원본 와이어 바이트를 다시 파싱해 계산한다(합성 번들은 §6.9의 출력 항목). 그래서 알고리즘이 바뀌어도 과거 번들에 새 버전을 적용할 수 있다.
- **리플레이 하네스**: 저장된 pcapng를 가상 소켓으로 캡처 모듈에 넣어 같은 네트워크 지문이 나오는지, 저장된 페이로드를 수집 API에 다시 보내 같은 서버 출력이 나오는지 확인한다. 버그 리포트에 번들을 첨부하면 그대로 재현된다.
- **고정 브라우저 이미지**: Chromium·Firefox·WebKit 버전, 폰트 세트, 타임존·로캘, 소프트웨어 렌더링(SwiftShader/llvmpipe)을 고정한 Docker 이미지 + Playwright. `emulator` 등급 신호의 골든 픽스처를 CI에서 만든다.
- **기기 에뮬레이션 매트릭스**: Android 에뮬레이터(AVD 시스템 이미지 고정), iOS 시뮬레이터(macOS 러너), 실기기 팜. 쓴 환경은 환경 명세(`env.yaml`)로 번들 manifest에 남긴다.
- **환경 명세 → 재수집 → 비교**: `env.yaml`에 OS·브라우저·버전·로캘·타임존·폰트·GPU 백엔드·화면을 선언하면, 하네스가 맞는 에뮬레이터를 띄워 번들을 만들고 저장된 번들과 신호별 차이를 보여 준다.
- **합성 코호트 시뮬레이터**: 측정된 분포에서 합성 지문을 만든다. 매칭 알고리즘의 병합률 실험(WWW '26 방식, [research/server-side-fp-www26.md](research/server-side-fp-www26.md))과 변별력 추정에 쓴다. 환경 에뮬레이터(§6.9)의 `coherent` 샘플러 첫 구현이라 출력은 오프라인 파이프라인에만 들어간다. 공개 예제에는 집계 결과만 싣는다. 수집 서버와 인제스트의 부하·지속 시험은 실험실 캡처를 리플레이 하네스로 재생해 한다.
- **네트워크 시뮬레이터**: tc/netem으로 지연·손실을 주고, 프록시·VPN 컨테이너로 RTT·프록시 탐지를 시험한다.

**범위 제한**: 리플레이와 에뮬레이션은 **우리 파이프라인을 검증하는 용도로만** 쓴다. 환경 에뮬레이터의 그 밖의 오프라인 용도와 소비자는 §6.9와 ADR 0007이 정한다. 저장된 지문을 브라우저에 주입해 제3자 사이트에 다른 기기인 척 보이게 하는 범용 기능(안티디텍트 기능)은 만들지 않는다. 그런 기능은 사기 도구가 되고 엔터프라이즈 신뢰를 잃는다. SDK 단위 테스트용 모의 환경은 테스트 빌드에만 둔다.

**개인정보**: 실사용자 번들에는 IP·행동 스트림 같은 개인정보가 들어 있다. 암호화해 저장하고 보존 기간(`retainUntil`)과 접근 감사를 적용한다. 공개 픽스처는 실험실 기기와 합성 데이터로만 만든다.

### 6.8 중복 수집 방지

같은 브라우저의 신호는 한 번 수집하고, 바뀌었을 수 있을 때만 다시 수집한다. 중복은 다섯 계층에서 막는다(명세 `docs/specs/dedup.md`, ADR 0005).

| 계층               | 막는 중복                              | 방법                                                                                                                                                                                                                                    |
| ------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 수집 계획       | 페이지 이동·새로고침마다 전체 재수집   | SDK가 저비용 환경 요약의 해시(`envDigest`)를 `POST /plan`으로 보내면, 서버가 신호별 재수집 주기와 비교해 `full`·`delta`·`heartbeat`·`none` 중 하나로 답한다. 계획을 1.5초 안에 못 받으면 `full`로 수집하고 아래 계층이 중복을 걸러 낸다 |
| 2. 탭 간 단일 실행 | 여러 탭의 동시 수집                    | Web Locks(`nunchi:collect:<sid>`)로 한 탭만 수집하고, 지원하지 않는 브라우저는 `localStorage` 임대로 대신한다. 같은 페이지 안의 중복 호출은 진행 중인 작업을 재사용한다                                                                 |
| 3. 멱등 전송       | 재시도, `fetch`·`sendBeacon` 이중 전송 | 페이로드마다 `payloadId`를 붙이고, 서버는 같은 `(sid, payloadId)`를 한 번만 저장한다. nonce는 같은 `payloadId`의 재시도에만 재사용을 허용한다                                                                                           |
| 4. 내용 주소 저장  | 같은 원시 데이터의 반복 저장           | blob은 SHA-256 기준으로 한 번만 저장하고, 세션 안의 같은 네트워크 캡처는 `occurrences`로 센다. 페이로드는 번들에 `segments`로 덧붙는다                                                                                                  |
| 5. 집계 단위       | 자주 오는 사용자의 통계 왜곡           | 브라우저 인스턴스를 기간(기본 30일)당 1회만 센다. 자동화 트래픽은 따로 센다                                                                                                                                                             |

- **재수집 주기** (레지스트리 `refresh`, 없으면 안정성 등급 기본값): S는 30일, M은 7일(둘 다 `envDigest`가 바뀌면 즉시), V는 매 세션. 서버측·CSS 신호는 들어오는 대로 수집하고 4계층에서 중복을 지운다. 신호의 레지스트리 `version`이 바뀌거나 새 동의 티어가 허용되면 다시 수집한다.
- **남용 제한**: 세션당 분당 계획 요청 10회·페이로드 20회. 넘으면 계획은 `none`, 페이로드는 `429`로 거절한다.

### 6.9 환경 에뮬레이터 (오프라인 신호 생성기)

실제 관찰 대신 **기술하거나 합성한 환경**에서, 수집기가 내는 것과 같은 모양의 원시 신호 집합을 만들어 분석 파이프라인에 넣는 오프라인 생성기다(사용자 요구사항. 설계 초안은 리서치 분기 세션). 출력은 우리 분석 코드 안에서만 쓴다([ADR 0007](adr/0007-environment-emulator.md)).

**용도**

- 어댑터와 정규화 경로를 실사용자 없이 테스트한다(회귀 벡터). 기대값을 우리 코드가 만들기 때문에, A등급 어댑터가 실제 라이브러리와 일치하는지는 여전히 실제 라이브러리를 돌린 골든 벡터로만 검증한다(§5.8).
- 위·변조 탐지기(§5.7)를 채점한다. 일부러 제약을 깬 프로파일로 적발률과 오탐률을 잰다.
- 신호 집합의 변별력(익명 집합 크기, Simpson, SMR, §5.6)을 합성 인구로 미리 잰다.
- 데모와 문서에서 "이런 환경이면 지문이 이렇게 나온다"를 보여 준다. 집계 결과와 설명용 예시 몇 개만 싣고, 합성 프로필 묶음(코호트)은 배포하지 않는다. 일관된 프로필 묶음은 안티디텍트 프로필과 같기 때문이다([ADR 0004](adr/0004-scope-guard.md)).

**위치**: 에뮬레이터 → 원시 신호 집합 → 정규화 → 어댑터(§5.8) → 평가(탐지기 채점, 매칭·연결 실험, 변별력) → 리포트(데모·문서의 집계 포함). 출력 스키마는 수집기 출력(§5.1)과 같다. 이렇게 만든 번들의 `origin`은 항상 `synthetic`이다.

**구성요소**

- **프로파일 스키마**: 신호 레지스트리를 뒤집은 환경 기술이다. 필드마다 신호 ID와 수집 계층(클라이언트·네트워크)을 붙이고, 스키마 버전은 레지스트리 버전을 따른다.
  - 플랫폼: UA, `navigator.platform`, Client Hints, 엔진과 버전
  - 디스플레이와 로캘: 화면·뷰포트·DPR·색 심도, 타임존·언어·`Accept-Language`
  - 렌더링: 폰트 집합과 글리프 메트릭, Canvas 렌더 경로와 노이즈 동작, WebGL·WebGPU 파라미터
  - 오디오와 하드웨어: DSP 버킷, 코어·메모리 버킷, 포인터·터치, 미디어 장치
  - CSS 프로브 파생값: 엔진, 메이저 버전, OS 버킷, `@supports` 기능 집합
  - 네트워크 계층 값: JA3·JA4, HTTP/2 SETTINGS, p0f형 TCP 특징(TCP 특징은 일관성 모델에만 쓰고 지금은 번들에 출력하지 않는다. 출력 항목 참고)
- **일관성 모델**: 탐지기 규칙(§5.7)과 **같은 아티팩트**를 쓴다. 정방향으로는 일관된 프로파일을 만들고, 역방향으로는 조작된 프로파일을 잡는다.
  - 플랫폼: UA ↔ `navigator.platform` ↔ Client Hints ↔ OS 기본 폰트 ↔ CSS OS 버킷
  - GPU: WebGL vendor·renderer ↔ 플랫폼 ↔ WebGPU adapter ↔ Canvas 렌더 경로
  - 오디오: DSP 버킷 ↔ CPU 아키텍처 버킷 ↔ 플랫폼
  - 로캘: 타임존 ↔ 언어 ↔ `Accept-Language` ↔ 폰트
  - 버전: `@supports` 기능 집합 ↔ 브라우저 메이저 버전
  - 방어 상태: RFP·파블링이 켜지면 의존 신호가 알려진 버킷이나 자리표시 값으로 바뀐다([research/browser-defenses.md](research/browser-defenses.md))
- **샘플러** (시드를 고정한 난수 사용)
  - `coherent`: 제약을 지키며 인구 분포에서 뽑는다. 변별력 측정과 회귀 벡터에 쓴다.
  - `adversarial`: 제약을 일부러 깨고, 깬 제약을 태그로 남긴다. 탐지기 채점에 쓴다.
  - `replay`: 기록했거나 손으로 쓴 프로파일을 그대로 읽는다(결정적). 네트워크 값은 실험실에서 캡처한 원본 바이트의 고정 집합을 파서에 통과시켜 얻는다.
- **출력**: 수집기와 같은 모양의 데이터 객체다. 네트워크 계층은 `replay`면 실험실 캡처 바이트를 파싱해 얻는다. 합성이면 바이트 없이, 파싱된 TLS ClientHello·HTTP/2 필드를 원시 레코드로 `network/signals.jsonl`에 넣는다. JA3·JA4·PeetPrint·Akamai 값은 그 필드에서 캡처 경로와 같은 파생 함수로 계산하므로 합성 번들도 재계산할 수 있다(§6.7). p0f 시그니처와 JA4T는 원시 SYN 패킷에서 계산하는데 합성 번들에는 그 패킷이 없으므로 넣지 않는다. `net.tcp.syn` 원시 레코드가 필요한 필드를 모두 싣게 되면(계약 변경) 필드 기반 변형을 둘 수 있지만, 패킷을 인코딩해 계산하지는 않는다.

**봉쇄 불변식** (구현과 리뷰에서 지킨다)

1. 출력은 오프라인 파이프라인(정규화 → 어댑터 → 평가 → 리포트)만 소비한다. 수집 API나 다른 서비스로 내보내는 경로를 두지 않는다. 우리 수집 서버로도 보내지 않으므로, 페이로드를 보내는 도구(`nunchi-replay ingest` 등)는 `origin: synthetic` 번들을 거부해야 한다. 검증·확인·재계산은 합성 번들을 받아들인다.
2. 브라우저 API 구현, 헤드리스 브라우저 구동, 네트워크 전송 기능을 넣지 않는다.
3. 네트워크 계층에는 파서(바이트 → 값)와 실험실 캡처의 리플레이만 둔다. **직렬화기(값 → 와이어 바이트, 예: ClientHello 생성기)는 만들지 않는다.**
4. 외부 HTTP·TLS 클라이언트에 의존하지 않고, 그런 클라이언트가 읽을 프로파일 내보내기 형식도 두지 않는다.
5. 합성 데이터는 `origin: synthetic`으로 표시하고 방문자 데이터셋·통계와 섞지 않는다.
6. 에뮬레이터 코드는 브라우저 러너, 리플레이 하네스, HTTP·TLS 클라이언트, 테스트용 패킷 인코더(`syncap/syntest`, `tlscap/tlstest`, `h2cap/h2test`)를 import하지 않는다. CI의 import 검사로 강제한다.

이 선을 넘는 부품은 안티디텍트 도구의 핵심 부품이라 범위 밖이다(§1.2, §5.8의 D등급 제외와 같은 이유).

**구현**: W6의 합성 코호트 시뮬레이터(`nunchi simulate`, PR #24)가 `coherent` 샘플러의 첫 구현이다. 위 불변식에 맞추는 작업(부하 시험 용도와 코호트 공개 문구 삭제, 페이로드를 보내는 도구의 `synthetic` 거부, import 검사)도 W6가 한다(#18, #24). 그 전까지 불변식 1과 6은 요구 사항이다. 프로파일 스키마와 일관성 모델을 W5 규칙과 공유하는 작업, `adversarial`·`replay` 샘플러는 M1 이후 W5·W6가 이어서 한다. 미결 사항은 §13의 13번에 있다.

---

## 7. 클라이언트 SDK 설계

### 7.1 디렉터리 구조

```
sdk/src/
  core/        registry.ts scheduler.ts context.ts transport.ts hash.ts errors.ts timing.ts consent.ts
  collectors/
    env/       navigator.ts uach.ts screen.ts intl.ts permissions.ts storage.ts features.ts privacy.ts
    css/       media.ts systemColors.ts systemFonts.ts supports.ts
    render/    canvas.ts textMetrics.ts domRect.ts svg.ts mathml.ts fonts.ts webgl.ts webgpu.ts
    audio/     offlineClassic.ts offlineVariants.ts decode.ts liveProps.ts liveFftReplica.ts voices.ts codecs.ts
    media/     videoCodecs.ts mediaCapabilities.ts webcodecs.ts eme.ts rtcCapabilities.ts sdp.ts
    network/   webrtcIce.ts dnsProbe.ts wsRtt.ts
    engine/    math.ts errors.ts esFeatures.ts wasm.ts timers.ts bench.ts contexts.ts lies.ts
    hardware/  sensors.ts pointer.ts gamepad.ts keyboardLayout.ts pressure.ts battery.ts
    storage/   persistenceAudit.ts
    ext/       adblock.ts domTraces.ts
    behavior/  pointerDynamics.ts wheel.ts keyTiming.ts touch.ts
    consent/   mediaDevices.ts geolocation.ts localFonts.ts screenDetails.ts midi.ts lna.ts
    research/  gpuTimingWebgl.ts gpuTimingWebgpu.ts
  workers/     worker.ts sw.ts
  iframe/      probe.html probe.ts
css-probes/    generator.ts (조건 카탈로그 → CSS·엔드포인트 생성)
registry/      signals.yaml
```

### 7.2 수집기 인터페이스

```ts
type Tier = 'T0' | 'T1' | 'T2' | 'T3' | 'T4';
type Stability = 'S' | 'M' | 'V';

interface Collector<T = unknown> {
  id: string; // 'audio.offline.compressor'
  version: number; // 로직이 바뀌면 증가
  tier: Tier;
  stability: Stability;
  cost: 'cheap' | 'medium' | 'heavy';
  contexts: Array<'window' | 'worker' | 'serviceworker' | 'iframe'>;
  requires?: {
    secureContext?: boolean;
    userActivation?: boolean; // T2
    permission?: string; // T3: 동의 UI를 통과해야 실행
    crossOriginIsolated?: boolean;
  };
  timeoutMs: number;
  repeat?: number; // 노이즈 탐지용 반복 횟수 (canvas·audio = 2)
  collect(ctx: CollectContext): Promise<T>;
  cleanup?(): Promise<void>; // 컨텍스트 해제 강제 (오디오·WebGL·워커)
}
```

**신호 레지스트리 예시** (`registry/signals.yaml`). SDK, 서버, 분석이 같은 정의를 공유한다.

```yaml
- id: audio.offline.compressor
  version: 1
  tier: T1
  category: audio
  stability: S
  repro: raw # 방문자 기기에서는 CPU·브라우저에 묶임
  goldenFixture: true # 고정 실험실 환경에서는 비트 단위로 재생성
  cost_ms: 30
  repeat: 2 # 2회 결과가 다르면 노이즈 주입 플래그
  raw: [sumAbs, bufHash]
  normalize: none
  hash: murmur3_x64_128
  defenses: [firefox-118-constant, safari-afp-noise, brave-farbling]
  refs: [FingerprintJS, "Feasibility and Diversity of Web Audio Fingerprints (2021)"]

- id: audio.live.props
  version: 1
  tier: T2
  requires: { userActivation: true } # 첫 신뢰 상호작용 뒤에만 실행
  category: audio
  stability: M
  repro: raw # 출력 장치에 묶여 재생성 불가, 원시값으로만 재현
  raw: [sampleRate, baseLatency, outputLatency, maxChannelCount, initialState]
  side_effects: must_close_context # 회귀 테스트 대상

- id: net.tls.clienthello
  version: 1
  tier: T0
  category: network
  stability: M
  repro: raw # pcapng 리플레이로 재현
  raw: [raw_hex]
  derived: [ja3, ja3n, ja4, peetprint]
  capture: server.tlscap
```

### 7.3 실행 스케줄과 시간 예산

| 단계               | 내용                                                                                              | 예산           |
| ------------------ | ------------------------------------------------------------------------------------------------- | -------------- |
| t0 동기            | navigator, screen, Intl, 미디어 쿼리, API 존재 벡터                                               | < 30 ms        |
| t1 비동기 병렬     | Canvas·WebGL·OfflineAudio(각 2회), 폰트, 음성, 권한, 저장소, UA-CH, 코덱·RTC capabilities, WebGPU | < 400 ms (p95) |
| t2 워커·iframe     | 컨텍스트 비교, OffscreenCanvas, 워커 Math·벤치                                                    | < 500 ms 병렬  |
| t3 네트워크 프로브 | WebRTC ICE, DNS 프로브, WebSocket RTT                                                             | < 2 s          |
| t4 상호작용 후     | 행동 스트림(롤링 윈도우), live 오디오 속성, 게임패드                                              | 지속 수집      |
| t5 동의 후         | T3 항목(EME 포함)                                                                                 | 개별           |
| 연구 모드          | GPU 타이밍, 알리 재현, 확장 프로빙                                                                | 5~15 s         |

- 무거운 작업은 `requestIdleCallback`과 워커로 분산한다. Web Audio는 메인 스레드에서만 동작한다.
  - t1은 t0이 끝나면 유휴 시간을 기다리지 않고 바로 시작한다. 수집기마다 유휴 콜백을 기다리면 서로의 작업 뒤로 밀려 무거운 수집기가 예산 400 ms 가까이 늦게 시작했다(#63). 대신 t0과 t1 모두 수집기를 비싼 것부터 하나씩 시작하면서 동기 작업이 32 ms를 넘을 때마다 메시지 작업으로 페이지에 차례를 넘기고, 수집기는 무거운 단계마다 background 우선순위 작업으로 양보한다. 한 작업 안에서 모두 시작하면(a15d953) 페이지가 Chromium 93~127 ms, Firefox 162~206 ms, WebKit 646~762 ms 동안 멈췄고, 유휴 시간에 시작하는 main은 106~174 ms, 213~445 ms, 1,033~1,321 ms였다. 이렇게 나누면 104~130 ms, 91~186 ms, 244~428 ms로 줄었다. 남은 멈춤은 WebKit `media.webcodecs` 같은 수집기 하나짜리다(#106 리뷰 1·2차). t2 이후 단계는 유휴 시간에 시작한다.
- 모든 수집기를 `Promise.allSettled`와 개별 타임아웃으로 격리한다.

### 7.4 전송과 무결성

- JSON → CBOR(또는 MessagePack) → `CompressionStream('gzip')` → `POST /collect`. `pagehide`에서는 `sendBeacon`으로 보낸다.
- 서버가 발급한 세션 nonce와 타임스탬프를 포함해 재전송을 막는다. 클라이언트 측 서명은 추출 가능하므로 보조 수단으로만 쓴다.
- 서버는 JS 보고값을 그대로 믿지 않고, 서버측 관측값(T0)과 CSS 프로브로 교차검증한다.

### 7.5 부작용 방지 체크리스트 (알리 사례 교훈)

- [ ] 생성한 모든 `AudioContext`는 `close()`한다. 오실레이터는 `stop()`·`disconnect()`한다. live 그래프를 `destination`에 남기지 않는다.
- [ ] WebGL 컨텍스트는 `WEBGL_lose_context`로 해제한다. WebGPU device는 `destroy()`한다.
- [ ] 워커와 iframe은 수집이 끝나면 종료하거나 제거한다.
- [ ] T1에서는 권한 프롬프트를 띄우는 API를 절대 호출하지 않는다(테스트 빌드에서 래퍼로 검증).
- [ ] 팝업, 외부 프로토콜 실행, localhost·사설망 요청을 하지 않는다.
- [ ] 콘솔 오류나 경고를 남기지 않는다.

### 7.6 예시 코드 (오디오)

```ts
// A1: OfflineAudioContext 고전형 — 출력 장치를 쓰지 않으므로 부작용 없음
export async function offlineClassic(): Promise<{ sumAbs: number; bufHash: string }> {
  const ctx = new OfflineAudioContext(1, 5000, 44100);
  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.value = 10000;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -50;
  comp.knee.value = 40;
  comp.ratio.value = 12;
  comp.attack.value = 0;
  comp.release.value = 0.25;
  osc.connect(comp);
  comp.connect(ctx.destination);
  osc.start(0);
  const buf = await ctx.startRendering();
  const data = buf.getChannelData(0);
  let sumAbs = 0;
  for (let i = 4500; i < 5000; i++) sumAbs += Math.abs(data[i]);
  return { sumAbs, bufHash: await sha256Hex(data.buffer) };
}

// A4: live 속성 — 소스를 시작하지 않고 읽은 뒤 즉시 닫음(제스처 뒤에는 컨텍스트가 시작되어 출력 장치가 열림)
export async function liveProps() {
  const ctx = new AudioContext();
  try {
    return {
      sampleRate: ctx.sampleRate,
      baseLatency: ctx.baseLatency,
      outputLatency: (ctx as any).outputLatency ?? null,
      maxChannelCount: ctx.destination.maxChannelCount,
      initialState: ctx.state, // 제스처 뒤의 초기 state (4.5 해석)
    };
  } finally {
    await ctx.close(); // 알리 사례의 핵심 결함 방지
  }
}
```

---

## 8. 서버측 수집 구현 상세

| 계층      | 캡처 지점       | 구현 방법                                                                                                                                                                      | 출력                               |
| --------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| TCP SYN   | 커널 수신 경로  | eBPF(XDP/TC) 또는 AF_PACKET + BPF 필터(`tcp[tcpflags] & (tcp-syn\|tcp-ack) == tcp-syn`)                                                                                        | 원시 SYN, p0f 라벨, JA4T           |
| TCP 상태  | 연결 소켓       | `getsockopt(TCP_INFO)`                                                                                                                                                         | tcpi_rtt, MSS, 옵션 플래그, wscale |
| TLS       | `Accept()` 직후 | 래핑 `net.Conn`이 첫 TLS 레코드를 버퍼링·파싱한 뒤 그대로 `tls.Server`에 재주입. PQ 키 쉐어로 ClientHello가 커지면 여러 TCP 세그먼트에 걸칠 수 있으므로 레코드 길이만큼 읽는다 | 원시 hex, JA3/JA3N/JA4/PeetPrint   |
| HTTP/2    | TLS 이후        | 프리페이스와 초기 프레임을 tee로 읽어 `x/net/http2` Framer로 파싱한 뒤 서버에 전달                                                                                             | Akamai 문자열, 원시 프레임         |
| HTTP/1.1  | TLS 이후        | 원시 요청 바이트 캡처(Go `net/http`는 헤더 순서를 잃으므로 파싱 전에 캡처)                                                                                                     | 헤더 순서·대소문자, JA4H           |
| HTTP/3    | UDP 443         | quic-go 연결 트레이서로 transport parameters 수집, Initial CRYPTO 프레임의 ClientHello 파싱                                                                                    | transport params, JA4(q)           |
| STUN/TURN | UDP 3478        | pion/turn. 서로 다른 IP를 가진 2개 인스턴스로 NAT 매핑 판별                                                                                                                    | srflx, NAT 유형, nonce 매칭        |
| DNS       | UDP/TCP 53      | miekg/dns 권한 서버, 와일드카드 서브도메인                                                                                                                                     | 리졸버 IP, ECS, 질의 유형          |
| 대안      | 기존 프록시     | nginx/Caddy/HAProxy의 JA3·JA4 모듈, Zeek + JA4 플러그인(pcap 오프라인 분석)                                                                                                    | 빠른 프로토타입용                  |

**검증 기준**: tls.peet.ws, JA4 데이터베이스, Wireshark 등 공개 도구가 같은 브라우저에 대해 내는 값과 일치해야 한다. curl-impersonate, curl_cffi로 위조한 트래픽도 비교 대상에 포함한다.

---

## 9. 단계별 로드맵

| 단계                    | 기간 | 내용                                                                                                                                                                    | 완료 기준                                                                                                                  |
| ----------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **P0 준비**             | 1주  | 법무·동의 설계(§11), 신호 레지스트리(`signals.yaml`) 초안, 테스트 매트릭스, 저장소 구조, CI                                                                             | 레지스트리 120개 이상 항목 정의, 동의 수준 정책 확정                                                                       |
| **P1 클라이언트 코어**  | 3주  | SDK 코어(레지스트리·스케줄러·전송) + T1 핵심 수집기(B1~B12, C1~C5, R1~R8, A1·A2·A6·A7, M1·M2·M4·M5, J1~J3) + 제스처 뒤 T2 수집기(A4) + 수집 API + 저장 + 기본 리포트 UI | 주요 브라우저 8종×OS 5종에서 수집 성공률 95% 이상, t1까지 p95 1.5초 이내, 권한 프롬프트 0회, 블루투스 멀티포인트 회귀 통과 |
| **P2 서버 패시브 계층** | 3주  | TLS(JA3/JA4/원시), HTTP/2(Akamai), 헤더 순서·JA4H, TCP SYN(p0f/JA4T), IP 인텔리전스, DNS 프로브, STUN/TURN·WebRTC(M6), RTT(N7), HTTP/3                                  | 공개 참조 도구와 지문 일치. 세션과 연결 상관 성공률 99% 이상                                                               |
| **P3 분석**             | 2주  | 정규화, 안정성 분류, L1~L4 해시, 고유 비율·Simpson 대시보드, 일관성 규칙 엔진(규칙 50개 이상), 프라이버시 브라우저·자동화 탐지                                          | 실제 브라우저 오탐률 1% 이하(규칙별), 자동화 도구 탐지율 측정                                                              |
| **P4 고급 수집**        | 3주  | 워커·iframe·SW 비교(J7), lie 탐지(J8), CSS 전용 프로브(C6), WASM(J4), 디코더(A3), 행동 생체(K1~K5), T3 동의 모듈(H4~H6, A8, M3), 알리 재현(A5, 연구 모드)               | 각 모듈 단위 테스트, 동의 UI 통과 전에는 T3 미실행 검증                                                                    |
| **P5 연구**             | 4주  | GPU 타이밍(R9) + ML, 퍼지 매칭 모델(L5) 학습, 크로스브라우저 연결(L3) 평가, 종합 평가 보고서                                                                            | 링크 precision/recall 보고, 신호별 누적 고유성 곡선                                                                        |
| 지속                    | —    | 브라우저 릴리스 추적(Chrome 4주 주기), 회귀 테스트, 레지스트리 버전 관리                                                                                                | —                                                                                                                          |

### 9.1 병렬 구현 트랙

위 표는 1~2명이 순서대로 진행할 때의 일정이다. 실제로는 계약을 먼저 고정한 뒤 트랙별로 동시에 진행한다. 각 트랙은 자기 디렉터리만 고치고, 별도 브랜치(worktree)에서 작업한 뒤 정해진 순서로 합친다.

| 트랙                      | 범위 (디렉터리)                                                           | 선행 조건                         | 완료 기준                                                                 |
| ------------------------- | ------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------- |
| **W0 계약·뼈대**          | 레포 골격, `registry/`, `schemas/`, 코드 생성, CI                         | 없음                              | 레지스트리 80개 항목 검증, 3개 언어 빌드·테스트 통과, 첫 커밋             |
| W1 SDK 코어 + 환경 수집기 | `packages/sdk` core, env·css·engine·hardware·storage 수집기               | W0                                | B·C·J·H·S 계열 수집기, 실제 브라우저 테스트                               |
| W2 SDK 렌더·오디오·미디어 | `packages/sdk` render·audio·media·network(클라이언트 측) 수집기           | W0                                | R·A·M 계열 수집기, 부작용 체크리스트(§7.5) 통과                           |
| W3 서버 캡처              | `server/internal/{syncap,tlscap,h2cap,h1cap,rtt,ingest,bundle}`           | W0                                | 공개 참조 도구와 JA4·Akamai·p0f 값 일치, 증거 번들 기록                   |
| W4 서버 프로브            | `server/internal/{stun,dnsauth,cssprobe,quiccap}`, `packages/css-probes`  | W0                                | STUN·DNS·CSS 프로브 결과가 세션과 연결됨                                  |
| W5 분석                   | `analysis/`                                                               | W0 (스키마)                       | 재계산, 해시 계층, Simpson·SMR, 매칭 v0, 규칙 25개                        |
| W6 재현성 도구            | `repro/`                                                                  | W0 (스키마)                       | 재계산 CLI, 리플레이 하네스, 고정 브라우저 이미지 1종, 합성 코호트 생성기 |
| W7 데모·리포트 UI         | `packages/demo`, `packages/report-ui`                                     | W0 (페이로드 스키마, 모의 데이터) | "사이트가 보는 나" 화면과 공유 카드                                       |
| W8 런치 자산              | `packages/extension`, `radar/`, 문서 사이트                               | W0                                | 탐지 확장 MVP, Radar 크롤러 v0                                            |
| W9 서비스별 지문 어댑터   | `analysis/` 어댑터(클라이언트 라이브러리, B·C 등급). 네트워크 어댑터는 W3 | W0, W5(정규화), W6(골든 벡터)     | A등급 어댑터의 골든 벡터 일치, B·C 모델과 근거 문서화(§5.8)               |

- **임계 경로**: W0 → 가장 긴 트랙 → 통합(M1: SDK → 서버 → 번들 → 분석 → UI가 끝까지 동작) → 실기기 매트릭스 검증. 병렬로 진행하면 트랙 일정의 합이 아니라 가장 긴 트랙만큼만 걸린다.
- **통합 순서**: W0 → W3·W5(서버·분석 기반) → W1·W2(SDK) → W4·W6 → W9 → W7·W8. 트랙 사이의 인터페이스는 W0의 스키마로만 맞춘다.
- **병렬화가 안 되는 일**: 실기기·실브라우저 매트릭스 확인, 법률 검토, 상표·도메인·조직 등록은 사람이 직접 해야 한다.
- **중복 수집 방지 분담**(§6.8): W1은 수집 계획 요청·탭 간 단일 실행·`payloadId` 관리, W3은 계획 API·멱등 저장·내용 주소 저장소·빈도 제한, W5는 집계 단위 중복 제거, W6은 여러 segment로 된 번들의 리플레이를 맡는다.

---

## 10. 테스트·검증 계획

### 10.1 테스트 매트릭스

- **브라우저**: Chrome, Edge, Firefox(기본 / Strict ETP / `resistFingerprinting`), Safari(AFP 켬/끔), Brave(표준 / 엄격), Tor Browser, Samsung Internet, 네이버 웨일, Opera, DuckDuckGo
- **OS**: Windows 10/11, macOS(Intel / Apple Silicon), Ubuntu, Android(여러 제조사), iOS/iPadOS
- **자동화**: Puppeteer, Playwright, Selenium, 헤드리스(구형·신형), undetected-chromedriver, nodriver, Camoufox, curl-impersonate, curl_cffi
- **안티디텍트 브라우저**: 주요 상용 제품 체험판
- **환경**: VirtualBox, VMware, Parallels, RDP 원격 세션, Android 에뮬레이터, VPN·프록시·Tor

### 10.2 지표와 정답 데이터

- 신호별 수집 성공률과 시간(p50/p95)
- 안정성: 같은 기기에서 재부팅, 브라우저 업데이트, 시크릿 모드, 7일·30일 경과 후 비교
- 고유성: 수집 데이터셋의 고유 비율·Simpson 지수(OS별)
- 링크 성능: 쿠키로 확인된 재방문을 정답으로 precision/recall
- 크로스브라우저: 같은 기기의 서로 다른 브라우저 쌍으로 L3 정확도 측정
- 규칙 오탐률: 실제 사용자 트래픽 기준
- **속성 변경 실험**(WWW '26 방식): 확장 프로그램으로 속성을 하나씩 위조하고, IP 조건(같은 IP / /24 밖 / VPN)과 사설 모드를 조합해 visitorId 유지 여부를 표로 만든다. 상용 서비스와 같은 조건으로 비교할 수 있다.
- **합성 코호트 실험**: 지문 생성기로 서로 다른 합성 지문 수천 개를 만들어 병합률(같은 ID로 묶이는 비율)을 측정한다.
- **프라이버시 도구 재식별 실험**: Firefox ETP Strict·resistFingerprinting, Brave, Tor, 캔버스·오디오·WebGL 방어 확장, UA 변경 확장을 VPN 유무와 조합해 재식별 여부를 측정한다(§3.3 표와 같은 형식).

### 10.3 기준 도구 비교

FingerprintJS OSS, CreepJS, BrowserLeaks, AmIUnique, Cover Your Tracks, tls.peet.ws.

### 10.4 회귀 테스트

- **블루투스 멀티포인트 테스트**: SDK 실행 후 모든 `AudioContext`가 `closed` 상태인지 확인한다(생성자 래핑 계측, OS 오디오 세션 표시, 실기기 헤드셋).
- **권한 프롬프트 0회**: T1/T2에서 권한 API 호출 래퍼가 한 번도 실행되지 않았는지 확인한다.
- **리소스 누수**: WebGL 컨텍스트 수, 워커 수, 메모리 증가량을 측정한다.
- **브라우저 릴리스 대응**: 새 버전에서 신호 분포가 급변하면 알림을 보낸다.
- **골든 픽스처**: 고정 브라우저 이미지에서 `emulator` 등급 신호를 수집해 저장된 값과 비트 단위로 비교한다(§6.7).
- **번들 리플레이**: 저장된 증거 번들과 pcapng를 파이프라인에 다시 흘려 파생값이 같은지 확인한다.

### 10.5 엔터프라이즈 품질 기준 (공개 전 체크리스트)

- **공급망**: 서명된 릴리스(Sigstore), SBOM(CycloneDX), SLSA 출처 증명, OpenSSF Scorecard, 재현 가능한 빌드
- **API 안정성**: 시맨틱 버저닝, 폐기(deprecation) 정책, 스키마 버전 호환성 테스트
- **운영**: OpenTelemetry 메트릭·트레이스, 헬스체크, 무상태 수집 서버의 수평 확장, ClickHouse 클러스터 가이드, 백업·복구
- **보안**: 위협 모델 문서, TLS·HTTP/2·QUIC 파서 상시 퍼징, 의존성 스캔, 비밀 관리, 취약점 공개 정책(SECURITY.md)
- **데이터 거버넌스**: 보존 기간 설정, 삭제 API, 접근 감사 로그, 테넌트 분리, IP 축약 옵션, 동의 수준별 수집 제어
- **성능 예산**: SDK 번들 크기와 수집 시간 p95, 서버 처리량·지연 SLO를 CI 벤치마크로 감시
- **문서**: 영어·한국어 문서, 아키텍처·운영·컴플라이언스(GDPR·개인정보보호법) 가이드, 마이그레이션 가이드
- **배포**: Docker 이미지, Helm 차트, Terraform 예시, 오프라인 설치
- **지원**: LTS 버전, 보안 패치 SLA(엔터프라이즈 트랙)

---

## 11. 법·윤리·보안

- **EU (GDPR/ePrivacy)**: ePrivacy 지침 5(3)조와 EDPB 가이드라인 2/2023이 지문 수집을 명시적으로 포함한다. "엄격히 필요한" 경우가 아니면 동의가 필요하다. 보안·부정 방지 목적이라도 해당 여부는 법률 검토를 받아야 한다.
- **한국 (개인정보 보호법)**: 다른 정보와 쉽게 결합해 개인을 알아볼 수 있으면 기기 식별 정보도 개인정보에 해당할 수 있다. 수집·이용 고지와 동의, 개인정보 처리방침 기재, 국외 이전(해외 클라우드) 고지를 검토한다. 개인정보보호위원회의 행태정보 관련 가이드라인도 확인한다.
- **미국 (CCPA/CPRA)**: "확률적 식별자"를 포함한 고유 식별자는 개인정보다. GPC 신호를 판매·공유 거부로 처리해야 한다.
- **제품 정책**
  - 동의 수준을 3단계로 운영한다: T0+T1 / +T2 / +T3. T4는 연구 참여 동의를 받은 경우에만 실행한다.
  - 동의 모드에서는 GPC와 DNT를 존중한다.
  - 원시 데이터는 30일 보관, 집계 데이터만 장기 보관한다. 분석용 IP는 접두사로 축약한다.
  - 키 입력 내용과 위치 원문은 저장하지 않는다(위치는 동의한 경우에만 구간화해 저장).
  - 지문 DB는 민감 식별자로 취급한다. 접근 통제, 암호화, 접근 감사 로그를 적용한다.
- **투명성**: 방문자가 자신의 수집 결과를 확인하고 삭제를 요청할 수 있는 리포트 화면을 제공한다.

---

## 12. 리스크와 대응

| 리스크                                                                   | 영향                   | 대응                                                                               |
| ------------------------------------------------------------------------ | ---------------------- | ---------------------------------------------------------------------------------- |
| 브라우저 방어 강화(Firefox 단계적 보호, Safari AFP 기본, Brave farbling) | 상위 신호 식별력 하락  | 레지스트리 버전 관리, 노이즈·정규화 탐지 자체를 신호로 사용, 서버측 신호 비중 확대 |
| 수집 부작용(알리 사례)                                                   | 사용자 불편, 평판 손상 | §7.5 체크리스트와 §10.4 회귀 테스트                                                |
| 성능·UX 저하                                                             | 이탈                   | 시간 예산, 지연 로딩, 무거운 수집기는 연구 모드로                                  |
| 법적 위험                                                                | 제재                   | 동의 계층화, 데이터 최소화, 사전 법률 검토                                         |
| 봇 탐지 오탐                                                             | 정상 사용자 차단       | 규칙별 오탐률 모니터링, 점수 기반 단계적 대응                                      |
| 수집기가 조용히 실패                                                     | 데이터 품질 저하       | 오류 기록, 브라우저별 성공률 대시보드와 알림                                       |
| CDN·LB 도입 시 T0 신호 소실                                              | 네트워크 지문 상실     | 수집 전용 서브도메인 분리 또는 CDN 제공 JA4 사용                                   |
| 오픈소스 라이선스                                                        | 상용화 제약            | §6.5 확인, JA4+·FingerprintJS v4 조건 검토                                         |

---

## 13. 미결 사항 (구현 전에 확인할 것)

1. 알리 `collina.js`의 정확한 그래프(원문은 "유사"라고만 기술)와 해시 함수, 텔레메트리 엔드포인트
2. A3(디코더 지문), A4(블루투스 outputLatency), J4(relaxed-SIMD CPU 판별), live sampleRate 영향 등 **[추론]** 항목의 실측 검증
3. Safari 26 AFP의 실제 적용 범위: 대상 API는 Canvas·WebGL readback·AudioBuffer로 확인했지만, 일반 브라우징에서 실제로 켜지는지는 실기기로 확인 필요
4. Firefox 2단계 보호의 CPU 코어 보고값: Mozilla 논문 부록은 4/8, 일부 보도는 "항상 2"로 기술. 실측 필요
5. LockedApart·AtomicIncrement 원문(수집 시간, 셰이더 구성)
6. Signifyd·Akamai의 OS별 순위(부록에 있으나 이 문서에는 전체 OS 가중 순위만 반영)
7. 대상 서비스의 법적 근거(동의 대 정당한 이익 대 엄격한 필요)
8. 라이선스 확정: Apache-2.0을 제안한다(특허 조항이 있고 기업 법무 승인이 쉬움). 외부 기여를 받기 전에 정해야 나중에 라이선스를 바꾸는 문제가 생기지 않는다.
9. 이름 자산 등록: GitHub 조직 `nunchi-dev`, npm `@nunchi`와 `nunchi`, 도메인(nunchi.sh 등, 미등록 추정), SNS 핸들. 상표 검색(KIPRIS·USPTO·EUIPO)
10. 공개 데모와 Radar 리포트의 법률 검토(실명 기업 언급, 데모 데이터 처리)
11. 어댑터 계층(§5.8): CreepJS·ClientJS·ThumbmarkJS 라이선스와 JA4+ 상업 이용 조건 확인, B·C 등급 결과에 벤더 실명을 표기하는 방식의 법률 검토
12. 어댑터 역참조와 어댑터 명세를 계약(`registry/`·`docs/specs/`)에 넣는 시점: 현재 계약 변경의 커밋 여부를 정한 뒤 결정
13. 환경 에뮬레이터(§6.9): 인구 분포의 출처(공개 통계, 옵트인 데이터의 k-익명 집계, 합성 균등 분포), 일관성 제약의 저작과 유지(브라우저 릴리스마다 재검증, 방어 동향 노트와 연동), 프로파일 스키마의 버전 관리(레지스트리와 함께), 캡처 바이트 고정 집합의 출처(실험실 브라우저 캡처)·보관·버전

---

## 14. 참고 자료

**리서치 노트**: [research/README.md](research/README.md) — 아래 출처별 요약, 수치, 자료 간 충돌, 읽은 방식과 신뢰도

**런치·홍보 계획**: 별도 비공개 문서(포지셔닝, 홍보 장치, 채널, 일정, 리스크)

**선행 사례**: [research/prior-art.md](research/prior-art.md) — 기존 도구의 범위와 한계, 재사용 후보, 차별점

**FingerprintJS 라이선스**: v5.0 MIT 복귀 https://fingerprint.com/blog/fingerprintjs-version-5-0-mit-license/ · 2023년 BSL 전환 https://fingerprint.com/blog/fingerprintjs-license-change/

**알리익스프레스 사례**

- Matt Callaghan, 원 발견 글 (2026-08-20): https://blog.laserphile.com/2026/08/aliexpress-webpage-keeping-multipoint.html
- Tom Ritter, 분석: https://ritter.vg/blog-webaudio_alibaba.html · 재현 페이지: https://ritter.vg/misc/ff/webaudio-alibaba.html
- The Next Web: https://thenextweb.com/news/aliexpress-webaudio-fingerprinting-bluetooth-multipoint-collina-fireyejs
- InfoQ: https://infoq.com/news/2026/08/alibaba-audio-fingerprinting
- Malwarebytes: https://www.malwarebytes.com/blog/privacy/2026/08/aliexpress-caught-using-silent-audio-to-fingerprint-visitors-browsers
- Clubic 재검증 (2026-11): https://clubic.com/actualite-638410-comment-un-bug-bluetooth-a-revele-le-fingerprinting-audio-d-aliexpress.html
- Brave 지문 보호 위키: https://github.com/brave/brave-browser/wiki/Fingerprinting-Protections

**연구**

- Mozilla 외, CCS 2026: https://blog.mozilla.org/security/2026/11/10/open-research-stronger-privacy-making-firefox-users-harder-to-fingerprint/ · 부록: https://fingerprinting.study/
- Luo 외, "Understanding Server-side Commercial Fingerprinting", WWW '26: https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf
- Luo 외, "Canvassing the Fingerprinters", IMC 2025: https://cseweb.ucsd.edu/~savage/papers/IMC25Canvas.pdf
- Trampert 외, "Cascading Spy Sheets", NDSS 2025: https://www.ndss-symposium.org/ndss-paper/cascading-spy-sheets-exploiting-the-complexity-of-modern-css-for-email-and-browser-fingerprinting/ · PoC: https://github.com/cispa/cascading-spy-sheets
- Hohentanner 외, AtomicIncrement, WiSec 2025: https://cris.fau.de/publications/348779971
- LockedApart (포스터, 2025): https://ojs.ub.rub.de/index.php/uASC/article/view/12008
- Laor 외, DrawnApart, NDSS 2022: https://arxiv.org/abs/2201.09956
- WASM Cloak (2025): https://arxiv.org/html/2508.21219v1
- Lin 외, "Fashion Faux Pas", IEEE S&P 2023: https://research.ibm.com/blog/browser-fingerprinting
- Englehardt & Narayanan, "Online Tracking: A 1-million-site Measurement and Analysis", CCS 2016 (오디오 지문 최초 대규모 보고): https://www.cs.princeton.edu/~arvindn/publications/OpenWPM_1_million_site_tracking_measurement.pdf
- "A Study of Feasibility and Diversity of Web Audio Fingerprints" (2021, 오디오 지문 방식별 안정성·다양성): https://arxiv.org/abs/2107.14201
- Vastel 외, FP-STALKER, IEEE S&P 2018 / Cao 외, 크로스브라우저 지문, NDSS 2017 / Zhang 외, SensorID, IEEE S&P 2019

**브라우저 방어**

- Brave 1.93 WebGL/WebGPU 보호: https://brave.com/privacy-updates/38-webgl-webgpu-fingerprinting-protections
- Chrome 로컬 네트워크 접근(LNA) 권한: https://developer.chrome.com/blog/local-network-access
- Firefox 145 지문 보호 2단계: https://blog.mozilla.org/en/firefox/fingerprinting-protections/
- Safari 26 AFP 기본 적용 보도: https://9to5mac.com/2025/07/29/with-ios-26-safari-will-counter-one-of-the-webs-most-invasive-tracking-methods/
- Safari 26 AFP 적용 범위 분석: https://engineered.at/articles/safari-26-advanced-fingerprinting-protection-a-confusing-feature
- Fingerprint, Safari 17 오디오 보호 분석(업체 자료): https://fingerprint.com/blog/bypassing-safari-17-audio-fingerprinting-protection/
