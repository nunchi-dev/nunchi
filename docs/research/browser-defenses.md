# 브라우저 지문 방어 동향 (2026-12 기준)

> 조사일: 2026-12-02 · 관련 계획서 절: §3, §5.7, §12

## Firefox

| 단계 | 버전                                | 내용                                                                                                                  | 기본 적용                                                                            | 신뢰도          |
| ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------- |
| 0    | 16, 51, 87                          | CPU 코어 128 상한, WebGL renderer 정리, 패치 버전을 .0으로                                                            | 전체                                                                                 | [확인: CCS '26] |
| 1    | 118 (2023-09)                       | 폰트 허용 목록, Math 표준화(fdlibm), 캔버스 무작위화, Web Audio 출력 상수화(bug 1358149)                              | Web Audio 상수화는 전체 사용자 측정에서 확인. 나머지는 사설 브라우징·Strict ETP 우선 | [확인]          |
| 2    | 143(논문) / 145(블로그, 2025-11-11) | CPU 수를 4 또는 8로 보고, 가용 화면 오프셋 고정(작업표시줄·Dock 크기 숨김), 로캘별 폰트, 터치 능력·하드웨어 정보 제한 | 사설 브라우징·Strict ETP. 작업표시줄·Dock 숨김만 전체 모드                           | [확인]/[보도]   |
| 3    | 157 (실험)                          | WebGL vendor·renderer 상수, 저장소 quota 10GB 고정                                                                    | 실험                                                                                 | [확인]          |
| 4    | 제안                                | 소프트웨어 렌더 캔버스, Accept-Language 주 로캘만, 타임존 축약                                                        | —                                                                                    | [확인]          |

- 효과: FP Pro 모델 고유 비율 75.7% → 2단계 후 46.8%. → [mozilla-ccs2026.md](mozilla-ccs2026.md)
- CPU 수 보고의 경계값은 자료마다 다르다(8 이상이면 8 / 4 초과면 8). 일부 보도는 "항상 2"라고 썼다. 실측이 필요하다.
- 캔버스 노이즈: 도메인·세션별로 결정적이다. 단색 캔버스는 예외다.
- resistFingerprinting(RFP)은 더 강한 별도 모드다(UTC 타임존, 레터박싱 등). [배경지식]
- 실효성: Firefox ETP Strict만으로는 Fingerprint Pro의 재식별을 막지 못했다(VPN을 함께 쓰면 막음). RFP는 막았다. → [server-side-fp-www26.md](server-side-fp-www26.md)

## Safari

| 버전         | 내용                                                                                                | 신뢰도 |
| ------------ | --------------------------------------------------------------------------------------------------- | ------ |
| 17 (2023)    | 사설 브라우징에 고급 지문 보호(AFP) 도입. 2D Canvas·WebGL readback과 AudioBuffer 샘플에 노이즈 주입 | [보도] |
| 17.2, 17.5   | 보호 확장                                                                                           | [보도] |
| 26 (2025-09) | AFP를 전체 브라우징 기본값으로 확대                                                                 | [보도] |

- 실제 적용 범위가 발표보다 좁다는 분석이 있다(engineered.at, 재현이 일부 안 됨). [보도]
- Fingerprint(업체)는 샘플마다 독립적인 노이즈라서 일부 무력화된다고 주장한다. [업체]
- iOS의 모든 브라우저는 WebKit이라 CSS 지문으로도 iOS 브라우저끼리는 구분하기 어렵다(Opera만 예외). → [css-fingerprinting-ndss25.md](css-fingerprinting-ndss25.md)

## Brave

- farbling: 시드가 세션·사이트(eTLD+1)·저장소 단위로 바뀐다. 3자 프레임과 스크립트는 최상위 eTLD+1의 시드를 공유한다. [확인: 위키]
- 1.93 (2026-08-13): WebGL UNMASKED 값을 일반 문자열로, WebGPU adapter 정보 비움, WebGL 확장 farbling, WebGPU 확장 무작위화 예정. [확인] → [gpu-webgpu-timing.md](gpu-webgpu-timing.md)
- 알리 스크립트를 기본 차단했고, 오디오 보호를 6년 넘게 해 왔다고 밝혔다. [보도]
- localhost 접근에 별도 권한을 둔다. [보도]
- 실효성: Brave만으로는 Fingerprint Pro의 재식별을 막지 못했다(VPN을 함께 쓰면 막음). FP Pro는 Brave의 "privacy settings" 신호를 감지한다. [확인: WWW '26]

## Chrome

| 항목                         | 내용                                                                                             | 신뢰도                |
| ---------------------------- | ------------------------------------------------------------------------------------------------ | --------------------- |
| 로컬 네트워크 접근(LNA) 권한 | Chrome 138에서 플래그, 142에서 출시 예정(2025-06 블로그). 서비스 워커·공유 워커는 사전 권한 필요 | [확인: Chrome 블로그] |
| UA 축소                      | 고엔트로피 정보는 Client Hints로 이동                                                            | [배경지식]            |
| TLS 확장 순서 무작위화       | Chrome 110 → JA3 불안정, JA4 사용                                                                | [배경지식]            |
| PQ 하이브리드 키 교환        | X25519MLKEM768 (Chrome 131)                                                                      | [배경지식]            |
| `:visited` 분할              | Chrome 136                                                                                       | [배경지식]            |
| Web Audio                    | Ritter는 "대략 상수화, CPU 아키텍처는 드러날 것"으로 추정                                        | [추정]                |

- 강한 지문 방어는 없다. 한 프라이버시 컨설턴트는 Chrome에서 30가지 넘는 기법이 동작한다고 주장했다. [보도]

## Tor Browser

- RFP 기반에 레터박싱과 폰트 허용 목록을 더한다. [배경지식]
- CSS 지문에서는 허용 목록의 "Gill Sans"가 MS Office 설치를 드러냈다. [확인: NDSS '25]
- Fingerprint Pro의 재식별을 막았다. [확인: WWW '26]

## 방어 우회·탐지 관련 관찰

- WASM 변환(WASM Cloak, arXiv 2508.21219): 지문 스크립트를 WASM으로 바꾸면 ML 기반 탐지기의 재현율이 떨어지지만, 브라우저·확장 방어는 영향을 받지 않았다(API 호출은 그대로이므로). WASM 네이티브 타이밍 기법은 스크립트나 WASM 실행 자체를 막는 설정 외에는 모든 방어를 통과했다. [요약]
- 광고 차단기는 캔버스 지문 사이트를 약 5%만 줄였다. → [canvas-imc25.md](canvas-imc25.md)

## 툴킷 시사점 (계획서 §5.7, §12)

- 방어 상태 자체를 신호로 쓴다: 노이즈 유무, 버킷값(CPU 4/8, quota 10GB, 고정된 가용 화면 오프셋), 빈 adapter 정보.
- 브라우저 릴리스마다 신호 레지스트리를 다시 검증한다.

## 출처

- Mozilla 블로그(2025-11, Firefox 145): https://blog.mozilla.org/en/firefox/fingerprinting-protections/
- Mozilla 블로그(2026-11): https://blog.mozilla.org/security/2026/11/10/open-research-stronger-privacy-making-firefox-users-harder-to-fingerprint/
- Safari 26 보도: https://9to5mac.com/2025/07/29/with-ios-26-safari-will-counter-one-of-the-webs-most-invasive-tracking-methods/
- Safari 26 분석: https://engineered.at/articles/safari-26-advanced-fingerprinting-protection-a-confusing-feature
- Fingerprint(업체): https://fingerprint.com/blog/bypassing-safari-17-audio-fingerprinting-protection/
- Brave 위키: https://github.com/brave/brave-browser/wiki/Fingerprinting-Protections
- Brave 1.93: https://brave.com/privacy-updates/38-webgl-webgpu-fingerprinting-protections
- Chrome LNA: https://developer.chrome.com/blog/local-network-access
- WASM Cloak: https://arxiv.org/html/2508.21219v1
