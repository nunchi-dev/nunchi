# CSS 전용 지문 — Cascading Spy Sheets (NDSS 2025)

> 조사일: 2026-12-02 · 관련 계획서 절: §3, §4.3 C6

- 저자: Trampert, Weber, Gerlach, Rossow, Schwarz (CISPA)
- 읽은 방식: pdftotext 전문(그림과 표의 체크 기호는 손실) [확인]
- 공개 PoC 코드: https://github.com/cispa/cascading-spy-sheets

## 위협 모델과 조사 범위 [확인]

- JavaScript를 전혀 쓰지 않는다. 공격자는 페이지 마크업, 스타일시트, 서버를 통제한다.
- CSS at-rule 17개 전부와 MDN이 나열한 CSS 값 함수 103개(12개 범주)를 조사했다. 지문에 쓸모 있는 범주는 수학, 이미지(`image-set`), 참조(`env`)뿐이다.

## 프로빙 기법 [확인]

### 1. `@container` 크기 쿼리

- 컨테이너 크기를 상대 단위로 정하고 px 임계값과 비교한다. 불리언, 다중, 중첩 쿼리로 정확한 값까지 좁힌다.
- **폰트 탐지**: 글리프 기준 단위 `ch`, `ex`, `ic`(水, U+6C34), `cap`을 쓴다. 예: Leelawadee 11px에서 `width: 1cap`을 7.5px와 비교하면 MS Office 설치 여부가 드러난다.
- **`lh`**: 기본 line-height가 드러난다(Chrome 18, Firefox 19). 기본 폰트 크기(16)는 사용자가 바꿀 수 있어 사용자 식별 단서가 된다.
- **`vw`·`vh`·`vmin`·`vmax`**: 미디어 쿼리를 대신한다(뷰포트 크기, 비율).
- **요소 폭**: `fit-content` 래퍼로 잰다. OS 스타일이 적용되는 `<button>`, 언어에 따라 달라지는 `<input type=file>`이 좋은 대상이다.
- **번역 탐지**: Chrome 내장 Google 번역의 131개 언어 중 127개를 구분한다.
- 스타일 쿼리는 커스텀 속성에만 동작한다.

### 2. `calc()` 산술

- 문법 기반 차등 퍼징으로 식 1만 개를 시험했다(+, −, ×, ÷, 중첩 `calc`, 삼각함수; `sin`·`asin`을 명시).
- 소수 픽셀 특성: Chromium과 WebKit은 1/64px 단위, Firefox는 [0, 1] 구간에 61개 값만 표현한다. 최대값은 Chromium 33,554,428, Firefox 8,947,841이다.

### 3. `env()`

- 가로 모드의 `safe-area-inset-*`로 iPhone X~15를 Safari에서는 3그룹, iOS Chrome에서는 2그룹으로 나눈다.
- 폴더블용 `viewport-segment-*`는 평가하지 않았다.

### 4. `@supports`

- MDN 호환성 데이터 기준으로 12개 브라우저의 주요 릴리스 922개 중 702개(76.1%)가 고유한 기능 집합을 가진다.
- 최근 Chrome·Firefox·Safari 릴리스 30개 중 16개가 고유하다.
- 플래그 뒤에 있는 기능 39개로 플래그 변경도 탐지할 수 있다.

### 5. CSS 속성 기본값

- 200×200 프레임 안에서 모든 HTML5 요소의 계산 스타일을 오프라인으로 수집(`getComputedStyle`)해 템플릿을 만들고 비교한다.
- 현재 CSS만으로 유출할 수 있는 것은 크기, line-height, 폰트 속성뿐이다.

### 6. 선택자와 확장 프로그램

- 시험한 Chrome 확장 10개를 모두 탐지했다(예: NoScript가 넣는 placeholder 클래스).
- `display:none` 요소의 배경 이미지는 로드되지 않는다는 점도 유출 경로가 된다.

### 7. 기타

- `@import`(유출, 새니타이저 우회), `@page`·`@media print`(인쇄 탐지), `image-set()`

## JS 없이 결과를 보내는 방법 [확인]

CSS는 URL을 동적으로 만들 수 없으므로 모든 유출은 조건부 요청이다.

- 조건부 규칙(`@media`, `@supports`, `@import`, `@container`) 안의 `url()` — 조건이 맞을 때만 로드된다
- `image-set()`이 고르는 이미지
- `@font-face src` 폴백 체인
- DOM 변화에 반응하는 선택자
- NoScript의 CSS 제한 모드는 DNS 프리페치를 이용한 유출을 따로 막는다.

## 추론할 수 있는 속성 [확인]

브라우저 엔진, 브라우저, 메이저 버전, OS(Windows 10과 11은 일부만), CPU 아키텍처(ARM 대 x86-64), 32/64비트 빌드, 설치 폰트와 폰트 설정, 뷰포트·화면 크기와 iPhone 모델 그룹, 언어와 번역 사용, 사용자 설정과 색 지원, 확장 프로그램과 광고 차단기.

## 브라우저·OS 평가 [확인]

- 2024-02-03 기준 신규 설치 구성 49개
  - OS: Windows 10, Windows 11, macOS 14, Ubuntu 22.04, ChromeOS 120, Android 14, iOS 17.3
  - 브라우저: Chrome 121, Edge 121, Opera 106, Firefox 122, Safari 17.2.1, Brave 1.62, Ghostery, Tor 13.0.9
- **"1,176 중 97.95%"는 구성 쌍의 수다.** C(49, 2) = 1,176쌍 중 1,152쌍을 구분했다.

| 기법                           | 구분한 쌍                             |
| ------------------------------ | ------------------------------------- |
| 컨테이너 쿼리 폰트(Brave 제외) | 861쌍 중 831쌍(96.5%)                 |
| `calc()`                       | 1,116쌍(94.9%)                        |
| CSS 속성 기본값                | 97%(모든 속성을 유출할 수 있다면 98%) |

- `calc()`로 Windows 10과 11을 구분한 것은 브라우저 49쌍 중 36쌍(73.4%)이다. Firefox 115 ESR·121·122를 서로 구분하고, Chromium 120 기반인 Opera도 식별한다.
- Tor + NoScript 최고 보안 수준에서도 동작한다. Tor 폰트 허용 목록의 "Gill Sans"가 MS Office 설치를 드러낸다.
- 구분하지 못한 쌍: Windows 11 Brave와 Windows 10 Chrome, iOS 브라우저끼리(모두 WebKit. 자체 스타일을 주입하는 Opera만 예외).
- 뷰포트 크기는 안정성 때문에 평가에서 뺐다.
- 아티팩트 부록의 수치(1,196 중 1,141)는 본문과 맞지 않는다.

## 이메일 클라이언트 [확인]

- 21개 중 17개(81%)가 사용자 동작 없이 원격 콘텐츠를 로드한다.
- 최종적으로 지문이 가능한 클라이언트는 8개다(본문은 20개 중 40%, 초록은 21개 중 8개로 표기). 그중 사용자 동작이 전혀 필요 없는 것은 iCloud 웹, iOS Apple Mail, GMX Android, GMX iOS다.
- 시연: iCloud Mail에서 Leelawadee 폰트로 MS Office 탐지. Thunderbird의 OS를 `calc()` 식 하나로 판별.
- SOGo의 `@import` 격리 결함으로 다른 메일의 제목이 유출됐다(CVE-2024-24510, 5.9.1.20240124-1에서 수정).

## 제안된 방어 [확인]

- **브라우저**: 무조건 프리로드. 스타일시트, 인라인 스타일, style 속성의 모든 `url()`·`image()`·`image-set()` 대상을 쓰이든 말든 미리 요청한다. Tranco 상위 200개 기준 중앙값 요청 57 → 74(30% 미만 증가), +225kB. JS로 주입한 CSS는 다루지 못한다.
- **이메일**: 프라이버시 프록시. 최상위 CSS를 style 속성으로 바꿔 at-rule을 없애고, 원격 이미지를 `data:` URL로 넣는다. 뉴스레터 200개 기준 13MB → 159MB, 약 11분 소요.
- 그 밖에: 메일 서버 프리로드(ProtonMail), 원격 콘텐츠 차단, CSS 제한. 프록시만 쓰면(예: Gmail) 요청이 여전히 조건부라 불충분하다.

## 툴킷 시사점 (계획서 §4.3 C6)

- No-JS 프로브 카탈로그: 컨테이너 쿼리 폰트(`ch`·`ex`·`ic`·`cap`), `lh`, 폼 컨트롤 폭, `calc()` 정밀도, `env()`, `@supports` 기능 집합
- 조건부 `url()` 엔드포인트 경로에 세션 nonce를 넣고 서버 로그로 비트를 복원한다.
- JS가 보고한 값과 교차검증한다. 스푸퍼가 CSS 엔진 동작까지 바꾸기는 어렵다.
- 선택자 기반 확장 탐지는 T4(연구 모드)로 둔다.

## 출처

- 논문 페이지: https://www.ndss-symposium.org/ndss-paper/cascading-spy-sheets-exploiting-the-complexity-of-modern-css-for-email-and-browser-fingerprinting/
- PDF: https://ndss-symposium.org/wp-content/uploads/2025-s238-paper.pdf
