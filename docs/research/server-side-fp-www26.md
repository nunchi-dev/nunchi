# 서버측 상용 지문 — Understanding Server-side Commercial Fingerprinting (WWW '26)

> 조사일: 2026-12-02 · 관련 계획서 절: §0, §3, §5.5, §10

- 저자: Elisa Luo, Tom Ritter, Stefan Savage, Geoffrey M. Voelker
- 학회: ACM Web Conference 2026 (2026-04) · DOI 10.1145/3774904.3792687
- 읽은 방식: pdftotext 전문(그림 제외) [확인]

## 실험 방법 [확인]

- Fingerprint Pro(이하 FP Pro)의 Pro 요금제를 구매하고, 방문마다 Server API로 방문자 ID를 확인했다.
- 속성 위조에는 FP-Spoofer 확장을 개조해 썼다(MathML·이모지 `getBoundingClientRect`, `getShaderPrecisionFormat`, WebGL `getParameter` 추가).
- FP Pro가 일반 WebDriver를 탐지하므로 undetected-chromedriver를 썼다. 패치한 함수의 `toString`도 위장해 변조 탐지를 피했다.
- **다루지 않은 것**: TLS, JA3/JA4, HTTP/2, TCP 지문. 방문 사이의 시간 간격.

## 원시 속성을 서버로 보내는 벤더 (인기 벤더 8곳 중 6곳) [확인: 표 1]

| 벤더            | 전송 방식                                                   |
| --------------- | ----------------------------------------------------------- |
| Akamai          | POST                                                        |
| Fingerprint Pro | POST, 브라우저에서 페이로드 암호화                          |
| Imperva         | POST, 암호화                                                |
| Adscore         | POST + beacon, 암호화                                       |
| Sift Science    | hexagon-analytics.com의 1×1 GIF GET, 속성을 쿼리 파라미터로 |
| Human Security  | `px_fp` 쿠키 + localStorage, 이후 요청에 실어 보냄          |

- mail.ru와 InsurAds는 브라우저에서 해시만 계산한다.

## 페이로드 규모 [확인: 표 2]

| 벤더           | 키  | 속성 | 해시된 필드                                                                                         |
| -------------- | --- | ---- | --------------------------------------------------------------------------------------------------- |
| Akamai         | 24  | 132  | 1개: 캔버스 `toDataURL` 3개(SHA-1)                                                                  |
| FP Pro         | 41  | 122  | 8개: 캔버스 geometry·text, Math, WebGL 컨텍스트 속성·확장 파라미터·확장 목록·파라미터·셰이더 정밀도 |
| Human Security | 65  | —    | 6개: AudioContext `getChannelData`, 캔버스 4개, WebGL 파라미터(키 이름 자체도 암호화)               |
| Sift Science   | 72  | —    | 7개(MD5): MIME 타입, 플러그인, 캔버스 3개 + 캔버스 속성                                             |

- 클라이언트에서 해시해 보내면 프라이버시 도구의 노이즈를 벤더도 탐지할 수 없고, 지문의 내부 일관성도 검사할 수 없다.

## FP Pro 복호화 페이로드 항목 [확인: 그림 7]

- **기기·디스플레이**: applePay, architecture, audio(실수 값), colorDepth, colorGamut, contrast, hdr, screenFrame, screenResolution, deviceMemory, hardwareConcurrency, cpuClass, osCpu, platform, vendor, vendorFlavors, touchSupport
- **캔버스**: geometry 해시, text 해시, winding 불리언
- **텍스트 레이아웃**: 이모지·MathML 바운딩 박스(`getBoundingClientRect`), fontPreferences(apple·default·min·mono·sans·serif·system 폭 7개), 폰트 목록
- **설정·기능**: cookiesEnabled, domBlockers(광고 차단기), forcedColors, invertedColors, monochrome, reducedMotion, indexedDB, localStorage, sessionStorage, openDatabase, pdfViewerEnabled, privateClickMeasurement, plugins, languages, timezone, math(해시)
- **WebGL**: 기본 문자열(unmasked renderer·vendor 포함) + 확장·파라미터·정밀도 해시

## 방문자 ID를 결정하는 요소 [확인]

- **쿠키**: `_vid_t`(SameSite=Lax), `_iidt`(SameSite=None), 둘 다 1년 만료.
  - 쿠키가 있으면 모든 속성 변경을 무시한다. 브라우저·OS·IP를 모두 바꿔도 같은 ID가 나온다(변조 플래그만 표시).
  - 따라서 결정적인 사이트 간 재식별이 가능하다.
  - Safari는 3자 IP에서 설정한 쿠키를 7일로 제한하지만, FP Pro가 제공하는 Cloudflare·서브도메인 프록시로 우회된다.
- **localStorage**: 방문자 ID에 영향이 없다.
- **IP**
  - 같은 /24 안의 변경은 IP를 유지한 것과 똑같이 동작한다.
  - /24 밖(같은 /16, 같은 AS, VPN)으로 나가면 Canvas, JS 폰트, WebGL 셰이더 정밀도 변경도 새 ID를 만든다.
  - VPN 탐지와 IP 평판은 별도로 제공한다.
- **HTTP 헤더**(navigator가 아니라 헤더에서 읽는다)
  - UA 마이너 버전 변경: 같은 ID
  - UA 전체 변경: 새 ID + 변조 플래그(anomalyScore 약 0.99)
  - Accept 헤더만 변경: 새 ID
  - Content-Language 변경: 새 ID + 봇 플래그(언어 불일치)
- **사설 모드**: 탐지되며 더 관대해진다. 변조·봇 경우를 빼면 colorDepth와 hardwareConcurrency 변경만 새 ID를 만든다.
- **그 밖의 신호**: anomalyScore 0~1(기본값 0.5 초과면 변조), 시크릿·가상화·VPN·"privacy settings"(Brave형), IP 평판, 봇 탐지(BotD 기반, webdriver 같은 정적 신호 위주로 보임).

## 단일 속성 변경 실험 (표 3을 결과별로 재구성) [확인]

조건은 세 가지다: 같은 IP / /24 밖의 새 IP / 사설 모드.

| 결과                                        | 속성                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 세 조건 모두 같은 ID 유지                   | UA 버전 업·다운그레이드, 화면 해상도, Do Not Track, 플러그인, WebGL 컨텍스트 파라미터, AudioContext, 이모지·MathML·폰트 선호(`getBoundingClientRect`), deviceMemory |
| 새 IP에서만 새 ID                           | JS 폰트 목록, Canvas(`toDataURL`), WebGL 셰이더 정밀도                                                                                                              |
| 같은 IP·새 IP에서 새 ID, 사설 모드에선 유지 | Accept 헤더, WebGL renderer/vendor, WebGL 확장, WebGL 컨텍스트 속성, unmasked renderer/vendor, Math 연산                                                            |
| 세 조건 모두 새 ID                          | colorDepth, hardwareConcurrency                                                                                                                                     |
| 세 조건 모두 변조 플래그                    | UA 전체 변경, platform, oscpu, vendor                                                                                                                               |
| 세 조건 모두 봇 플래그                      | Content-Language                                                                                                                                                    |

- 속성 26개 중 13개는 오픈소스 FingerprintJS 해시를 바꾸지만 FP Pro ID는 그대로다.
- 기존 엔트로피 연구가 흔히 쓰던 속성 8개 중 단독으로 ID를 바꾸는 것은 colorDepth뿐이다.
- Chrome과 Edge, macOS와 Windows에서 결과가 같았다.
- 논문 내부 불일치
  - 본문은 하드웨어 속성 변경 시 변조 플래그가 뜬다고 했지만, 표는 hardwareConcurrency를 단순 새 ID로 표기했다.
  - 표 3의 세 번째 열 캡션("VPN")과 본문("사설 모드")이 다르다.

## 합성 지문 코호트 (§4.3) [확인]

- Apify로 만든 지문 2,000개(Chrome/macOS 1,000, Chrome/Windows 1,000). 모두 FingerprintJS 해시가 서로 다르다.
- 고유 방문자 ID를 받은 비율은 Mac 66.7%, Windows 76.2%다. **24~33%가 다른 지문과 같은 ID로 합쳐졌다**(주로 2개씩).

같은 ID 안에서 자주 달랐던 속성 (Mac / Windows, 표 5)

| 속성                      | Mac   | Windows |
| ------------------------- | ----- | ------- |
| screen.outerHeight        | 94.9% | 89.1%   |
| screen.availHeight        | 91.5% | 83.6%   |
| navigator.fullVersionList | 66.1% | 85.4%   |
| navigator.userAgent       | 54.2% | 61.8%   |
| screen.outerWidth         | 52.5% | 40.0%   |
| window.screenX            | 50.8% | 40.0%   |
| screen.availTop           | 50.8% | 32.7%   |
| navigator.appVersion      | 42.4% | 61.8%   |

같은 ID 안에서 같았던 속성 (표 6)

| 속성                                        | Mac                | Windows |
| ------------------------------------------- | ------------------ | ------- |
| colorDepth, hardwareConcurrency, pixelDepth | 100%               | 100%    |
| deviceMemory                                | 100%               | 94.5%   |
| maxTouchPoints                              | 100%(Mac은 항상 0) | 100%    |
| screen.height                               | 98.3%              | 89.1%   |
| WebGL renderer                              | 99.6%              | 85.5%   |
| screen.width                                | 99.6%              | 89.1%   |
| screen.availWidth                           | 93.2%              | 87.2%   |

## 프라이버시 도구의 효과 (표 4) [확인]

Y = 재식별을 막음, N = 막지 못함

| 도구                                         | 클라이언트 FingerprintJS | FP Pro | FP Pro + VPN |
| -------------------------------------------- | ------------------------ | ------ | ------------ |
| Firefox ETP Strict                           | Y                        | N      | Y            |
| Firefox resistFingerprinting                 | Y                        | Y      | Y            |
| Brave                                        | Y                        | N      | Y            |
| Tor Browser                                  | Y                        | Y      | Y            |
| Canvas Blocker / Canvas Defender             | Y                        | N      | Y            |
| UA 변경 확장                                 | Y                        | Y*     | Y*           |
| Font·AudioContext·WebGL Fingerprint Defender | Y                        | N      | N            |

\* 다른 OS나 브라우저로 바꿀 때만 막으며, 이때 변조 플래그가 뜬다.

- FP Pro는 Firefox의 캔버스 노이즈를 퍼지 매칭으로 통과한다.
- Brave는 FP Pro의 "privacy settings" 신호를 띄우며, FP Pro는 Brave의 무작위화에 적응한 것으로 보인다.

## 저자 결론 [확인]

- 서버측 서비스는 원시 속성과 기기별·코호트별 장기 상태를 결합하고, 쿠키와 안정적인 IP를 암묵적인 학습 라벨로 쓴다.
- 그래서 브라우저 업데이트 같은 자연스러운 변화를 흡수하고 저엔트로피 속성에 기댈 수 있다. 속성의 엔트로피는 실제 연결 가능성의 지표로 부적합하다.
- 벤더의 속성 데이터베이스는 연구자가 볼 수 없다.

## 툴킷 시사점 (계획서 §5.5, §10)

- 매칭은 쿠키, IP 접두사, 속성 유사도를 결합한 **상태 기반 퍼지 매칭**으로 설계한다.
- 하드 매칭 후보: colorDepth, pixelDepth, hardwareConcurrency, deviceMemory, maxTouchPoints, screen.width/height, WebGL renderer
- 휘발 속성: outer·avail 크기, screenX, UA·fullVersionList·appVersion의 버전
- 고엔트로피지만 깨지기 쉬운 신호(Canvas, 폰트, 플러그인)는 식별력이 높아도 매칭 가중치는 낮게 두고, IP 맥락에 따라 조정한다.
- 원시값을 서버로 보내고 해시는 서버에서 계산한다.
- 표 3과 표 4를 매칭 엔진의 회귀 테스트 명세로 쓴다.

## 출처

- 논문 PDF: https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf
