# Mozilla 외, CCS 2026 — 지문의 대규모 측정과 실제 완화

> 조사일: 2026-12-02 · 관련 계획서 절: §0, §3, §4, §5.6

- 제목: Large-Scale Measurement and Real-World Mitigation of Web Browser Fingerprinting in the Wild
- 저자: Tom Ritter, Fatih Kilic, Frederik Braun, Elisa Luo, Geoffrey M. Voelker, Stefan Savage, Christoph Kerschbaumer
- 판본: 확장판 2026-11-13. 본문은 pdftotext로 확인했고, 순위표는 부록 사이트 원문으로 확인했다. [확인]

## 데이터 [확인]

- Firefox 릴리스 사용자 약 2,500만 명(블로그 기준 24,871,013 브라우저): Windows 1,210만, macOS 200만, Android 890만, Linux 180만.
- 수집 기간 2026-03-25 ~ 04-16(1차 수집은 2025-06). 특성 133개를 사용자당 측정값 708개로 분해.
- OHTTP로 전송, 최대 90일 보관. 약 7%는 텔레메트리를 끔. 확장 프로그램은 범위 밖.
- **표본 크기 효과**: 고유 비율은 약 300만 명까지 급하게 떨어지고 약 400만 명 이상에서 안정된다. 작은 데이터셋의 고유 비율은 과대평가된다.

## 모델링한 상용 스크립트 [확인]

- Akamai Bot Manager, Fingerprint Pro(MathML·이모지 측정 포함), Signifyd(CreepJS에서 상당 부분 파생된 것으로 보임).
- 모델 지문은 각 벤더 측정값 전체의 **정확 해시**다. 실제 벤더는 퍼지 매칭을 하므로 이 값은 상한이다. → [server-side-fp-www26.md](server-side-fp-www26.md)
- 창의 inner·outer 크기는 제외했다. 바꿔도 FP Pro 방문자 ID가 변하지 않았기 때문이다.

## 기준 고유 비율 (표 1) [확인]

| 벤더            | Windows | macOS | Android | Linux | 가중 평균 |
| --------------- | ------- | ----- | ------- | ----- | --------- |
| Fingerprint Pro | 82.9%   | 82.6% | 62.0%   | 86.7% | 75.7%     |
| Signifyd        | 55.1%   | 79.1% | 59.8%   | 83.9% | 60.9%     |
| Akamai          | 13.1%   | 35.7% | 17.0%   | 37.1% | 18.2%     |

Simpson 지수(×10⁻⁷, Windows / macOS / Android / Linux)

- FP Pro: 3.16 / 11.94 / 46.24 / 76.05
- Signifyd: 31.80 / 13.40 / 51.12 / 80.70
- Akamai: 1653.90 / 135.48 / 581.77 / 478.27

모든 벤더가 OS 간에 최소 23%p 차이가 난다.

## 방법론 [확인]

- **Simpson 지수**: 무작위로 고른 두 사용자의 지문이 같을 확률. OS별로 따로 계산한다. 값이 클수록 큰 코호트에 모여 있다는 뜻이라 프라이버시에 유리하다. 역수는 "N명 중 1명" 확률이다.
  - 예: Akamai는 macOS 약 1/73,809, Linux 약 1/20,909로 3.5배 차이지만 고유 비율은 35.7%와 37.1%로 비슷하다.
- **단일 측정값 평가**: Shannon 엔트로피, 1 − Simpson(0~100 스케일), **SMR**(그 측정값을 빼면 고유 사용자 중 몇 %가 고유하지 않게 되는가).
  - SMR 최대값은 11.7%이고, 2%를 넘는 측정값은 8개뿐이다.
  - 엔트로피와 Simpson 지수는 SMR을 예측하지 못한다. 예: 화면 해상도는 엔트로피가 높지만 SMR은 작다.
  - Simpson 지수의 정확한 식(Σp²인지 불편 추정량인지)은 논문에 없다.
- **탐욕적 누적**: 1위는 단독으로 가장 많은 사용자를 식별하는 측정값이고, 이후 순위는 새로 고유해지는 사용자를 가장 많이 늘리는 측정값이다.
  - 측정값 10개 이하로 고유 사용자의 80%에 도달하고, 99%에는 OS별로 7~21개가 필요하다.
  - 가장 좋은 단일 측정값도 단독으로는 사용자 1.2% 미만을 식별한다.
  - OS마다 측정값의 절반 이상은 기여가 1% 미만이다.

## 순위

### Fingerprint Pro 전체(가중) 상위 15 [확인: 부록 원문]

| 순위 | 측정값                        | 누적 고유 비율 |
| ---- | ----------------------------- | -------------- |
| 1    | FPJS Probed Fonts             | 0.49%          |
| 2    | WebGL Renderer                | 4.86%          |
| 3    | FPJS Canvas Image 1           | 12.48%         |
| 4    | Timezone Name                 | 25.61%         |
| 5    | CSS System Colors             | 39.97%         |
| 6    | Available Res.                | 50.81%         |
| 7    | Accept-Language               | 56.42%         |
| 8    | User Agent                    | 61.15%         |
| 9    | SpeechSynthesis Voices        | 65.02%         |
| 10   | CPU Count                     | 67.29%         |
| 11   | MathML                        | 68.64%         |
| 12   | Allowlisted FPJS Probed Fonts | 69.70%         |
| 13   | Storage Quota                 | 70.70%         |
| 14   | Pixel Ratio                   | 71.62%         |
| 15   | Prefers Reduced Motion        | 72.26%         |

52위에서 75.65%에 도달한다.

### Fingerprint Pro OS별 상위 10 [확인: 표 10]

| #   | Windows                       | macOS                  | Android                | Linux               |
| --- | ----------------------------- | ---------------------- | ---------------------- | ------------------- |
| 1   | FPJS Probed Fonts             | FPJS Probed Fonts      | Accept-Language        | Available Res.      |
| 2   | WebGL Renderer                | Available Res.         | CSS System Colors      | WebGL Renderer      |
| 3   | FPJS Canvas Image 1           | Timezone Name          | FPJS Canvas Image 1    | Timezone Name       |
| 4   | Timezone Name                 | WebGL Renderer         | User Agent             | CSS System Colors   |
| 5   | Available Res.                | CSS System Colors      | Timezone Name          | MathML              |
| 6   | SpeechSynthesis Voices        | FPJS Canvas Image 1    | WebGL Renderer         | FPJS Canvas Image 1 |
| 7   | CSS System Colors             | SpeechSynthesis Voices | Screen Res.            | User Agent          |
| 8   | CPU Count                     | User Agent             | MathML                 | CPU Count           |
| 9   | Allowlisted FPJS Probed Fonts | Intl.locale            | SpeechSynthesis Voices | EME Enabled         |
| 10  | Intl.locale                   | Available Res. Top     | Pixel Ratio            | Accept-Language     |

- 오디오 지문은 Windows 14위, Android 17위, macOS 20위이고 Linux는 20위 밖이다.
- Windows에서 4위 타임존을 추가하면 255만 명이 새로 고유해진다.

### Signifyd 전체 상위 10 [확인: 부록 원문]

| 순위 | 측정값                | 누적   |
| ---- | --------------------- | ------ |
| 1    | Accept-Language       | 0.37%  |
| 2    | CSS System Colors     | 2.55%  |
| 3    | Canvas Image 8        | 8.64%  |
| 4    | WebGL Renderer        | 16.66% |
| 5    | Available Res.        | 27.68% |
| 6    | Timezone Name         | 39.24% |
| 7    | User Agent            | 44.36% |
| 8    | CPU Count             | 47.70% |
| 9    | ClientRects Range GCR | 50.28% |
| 10   | Pixel Ratio           | 52.02% |

82위에서 60.88%에 도달한다.

### Akamai 전체 16개 [확인: 부록 원문]

Accept-Language → FPJS Canvas Image 1 → Available Res. → Timezone Offset → CPU Count → User Agent → Max Touch Points → Do Not Track → FPJS Canvas Image 2 → Screen Res. → Cookies Enabled → navigator.languages → Color Depth → Platform → OS/CPU String → Pixel Depth

- 최종 18.16%이고, 11위 이후는 기여가 거의 0이다.
- WWW '26에 따르면 Akamai 실제 페이로드는 키 24개, 속성 132개다. Mozilla 모델은 그 일부만 반영한다.

## OS별 원인 [확인]

| OS      | 원인                                                                                                                                                                                                                       |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android | Accept-Language 값이 약 10만 종(68% 고유, 데스크톱은 5천~9천 종). 시스템 로캘에서 유래. CSS accentcolor 17,479종(49% 고유, Windows는 1,324종)은 Material You 테마 때문. 패치 버전을 지우면 고유 비율 −7.5%p(주간 업데이트) |
| macOS   | 강조 색(highlight) 13,910종(89% 고유). 가용 화면 크기를 표준화하면 −25.2%p(Dock 크기 슬라이더 + Retina 배율)                                                                                                               |
| Linux   | accentcolor·highlight·selecteditem 각각 14,000~17,000종(78~79% 고유). GTK/Qt와 데스크톱 환경 테마                                                                                                                          |
| Windows | 폰트 허용 목록을 적용하면 −18.1%p(Office·Adobe 등이 설치한 폰트). FingerprintJS가 탐지하는 폰트 52개는 기본 Android·Linux에 하나도 없음                                                                                    |

기타 값

- hardwareConcurrency 99종(1~768)
- 가용 화면 오프셋: Windows는 48px가 51%, Linux는 0px가 58%. macOS는 76px가 4위(4.7%)에 불과
- 저장소 quota: 91.82%가 10GB

## Firefox 완화의 단계별 효과 (FP Pro 가중 고유 비율, 누적) [확인: 표 2]

| 단계    | 보호                       | 적용 후 |
| ------- | -------------------------- | ------- |
| 기준    | 없음                       | 75.7%   |
| 0       | WebGL renderer 문자열 정리 | 67.6%   |
| 0       | 패치 버전 제거             | 63.9%   |
| 1       | 폰트 허용 목록             | 54.8%   |
| 1       | Math 표준화(fdlibm)        | 54.7%   |
| 2       | CPU 수를 4 또는 8로 보고   | 51.4%   |
| 2       | 가용 화면 오프셋 고정      | 47.9%   |
| 2       | 로캘별 폰트                | 46.8%   |
| 3       | WebGL vendor·renderer 상수 | 45.7%   |
| 3       | 저장소 quota 10GB 고정     | 44.0%   |
| 4(제안) | 소프트웨어 렌더 캔버스     | 40.4%   |
| 4       | Accept-Language 주 로캘만  | 38.2%   |
| 4       | 타임존 축약                | 34.9%   |

- Simpson 지수는 24.73에서 633.32로 오른다. Signifyd는 3단계까지 60.9% → 35.4%.
- 보호끼리 상호작용한다. WebGL vendor 보호는 단독 8.8%p지만 누적으로는 1.1%p다. Windows 소프트웨어 캔버스는 단독 1.3%p지만 누적으로는 5.8%p다.
- Firefox 캔버스 무작위화는 도메인·세션별로 결정적인 노이즈다. 단색 캔버스는 예외다(Google Meet 문제 이후).
- 버전 표기 충돌: 논문은 2단계를 Firefox 143, Mozilla 블로그(2025-11)는 145로 기술한다. CPU 수 보고의 경계값도 자료마다 다르다. → [browser-defenses.md](browser-defenses.md)

## 측정 계열과 사용 주체 (부록 G) [확인]

F = Fingerprint Pro, S = Signifyd, A = Akamai

| 계열                                            | 사용                                                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 오디오                                          | F(오실레이터 지문), S(OfflineAudioContext, 고유 샘플 수, 주파수·시간 영역 합, 컴프레서 gain reduction, 채널·프레임·레이트) |
| UA, oscpu, platform                             | F, S, A                                                                                                                    |
| 내장 PDF 뷰어                                   | F                                                                                                                          |
| CSS 시스템 색상(키워드 42개)                    | F, S                                                                                                                       |
| CSS 시스템 폰트(18종)                           | F, S                                                                                                                       |
| 캔버스 비트맵 01~13(하드웨어·소프트웨어 렌더)   | S: 01–02, 07–08 등 / F: WebGL 캔버스 / F·A: FPJS 이미지 1 / F·S·A: FPJS 이미지 2                                           |
| ClientRects(요소, Range, 이모지, 기타)          | S                                                                                                                          |
| 폰트 탐지                                       | F(FingerprintJS 52개), S(변형 F–I)                                                                                         |
| 문서 색상 설정                                  | F, S                                                                                                                       |
| 논리 프로세서 수                                | F, S, A                                                                                                                    |
| Intl locale, 타임존 이름                        | F, S                                                                                                                       |
| 타임존 오프셋, Accept-Language                  | F, S, A                                                                                                                    |
| navigator.languages                             | A                                                                                                                          |
| Math 연산(24종)                                 | F                                                                                                                          |
| MathML 폭                                       | F                                                                                                                          |
| WebRTC SDP 코덱 목록, Media Capabilities, H.264 | F                                                                                                                          |
| 미디어 쿼리: color scheme, reduced motion       | F, S                                                                                                                       |
| 미디어 쿼리: contrast, reduced transparency     | F                                                                                                                          |
| 개인정보 설정: 쿠키 동작 / DNT / GPC / EME      | F·S·A / S·A / S / F                                                                                                        |
| 화면: 해상도, 가용 해상도, 색심도               | F, S, A                                                                                                                    |
| 화면: 픽셀 심도                                 | S, A                                                                                                                       |
| 화면: DPR, inverted colors, monochrome          | F, S                                                                                                                       |
| 화면: 가용 left/top, video dynamic range        | F                                                                                                                          |
| 화면: orientation                               | S                                                                                                                          |
| 음성 합성 목록                                  | F                                                                                                                          |
| 저장소 quota                                    | F, S                                                                                                                       |
| SVG 메트릭                                      | S                                                                                                                          |
| 포인터 유형                                     | S                                                                                                                          |
| Max touch points                                | F, S, A                                                                                                                    |
| WebAuthn 기능                                   | F                                                                                                                          |
| WebGL renderer, vendor                          | F, S                                                                                                                       |
| WebGL 정밀도, 파라미터, 확장, 확장 파라미터     | F                                                                                                                          |
| WebGPU limits, features                         | F, S (F가 더 많이)                                                                                                         |

**Firefox는 수집하지만 세 모델 모두 쓰지 않는 것**: CPU 아키텍처·모델, 기기 모델, OS 버전·배포판, 모션 센서, 장치 수, FPU 제어 워드, ICE 후보, 폰트 선호, 스크롤·줌 선호, 포인터 압력·기울기, 화면 수, 안티앨리어싱.

## 계획서 정정 기록

- 초안은 "Akamai가 WebGPU limits 약 60개 필드를 수집"이라고 썼다. 부록 G 기준으로는 FP Pro와 Signifyd이며, Akamai 모델은 16개 항목뿐이다. 2026-12-02 수정.

## 툴킷 시사점

- P1 구현 순서: 폰트 탐지 → WebGL renderer → Canvas(FPJS 이미지 호환 포함) → 타임존 → CSS 시스템 색상 → 가용 해상도 → Accept-Language → UA → 음성 → CPU 수 → MathML → quota → DPR
- 평가는 OS별로 나누고, Simpson 지수와 SMR을 함께 보고한다. 표본 크기의 한계를 명시한다.
- 상용이 아직 쓰지 않는 신호(위 목록)는 연구 후보로 둔다.

## 출처

- Mozilla 블로그(2026-11-10): https://blog.mozilla.org/security/2026/11/10/open-research-stronger-privacy-making-firefox-users-harder-to-fingerprint/
- 부록: https://fingerprinting.study/appendix.html · 개요: https://fingerprinting.study/
