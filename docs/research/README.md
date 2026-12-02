# 리서치 노트

[계획서](../plan.md)의 근거 자료다. 계획서는 결론을 담고, 이 폴더는 출처별 세부 내용과 수치, 자료 간 충돌, 읽은 방식을 담는다.

- 조사일: 2026-12-02
- 원칙: 논문 PDF와 기사 본문은 저장하지 않는다(저작권). 링크, 우리 말로 쓴 요약, 수치만 남긴다.
- 갱신: 브라우저 방어는 몇 주 단위로 바뀐다. 재확인할 때는 노트 상단에 날짜를 추가한다.

## 신뢰도 표기

| 표기       | 의미                                         |
| ---------- | -------------------------------------------- |
| [확인]     | 1차 자료(원문, 논문 본문)로 확인             |
| [요약]     | 요약형 페치나 초록만 읽음. 원문 대조 필요    |
| [보도]     | 2차 보도 기준                                |
| [업체]     | 이해관계가 있는 업체 자료                    |
| [배경지식] | 이번 조사에서 출처를 확인하지 않은 일반 지식 |
| [추론]     | 우리의 분석이나 가설                         |

## 노트 목록

| 파일                                                         | 내용                                                                     | 계획서 연결                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------ | ----------------------------- |
| [aliexpress-webaudio-2026.md](aliexpress-webaudio-2026.md)   | 알리 무음 오디오 지문: 그래프, 스크립트, 실효성, 보도 간 불일치          | §2, §4.5                      |
| [audio-fp-diversity-2021.md](audio-fp-diversity-2021.md)     | 2016년 원조 기법과 2021년 오디오 지문 안정성·다양성 연구                 | §2.3, §4.5                    |
| [mozilla-ccs2026.md](mozilla-ccs2026.md)                     | 2,500만 Firefox 측정: 상용 스크립트별 순위, OS별 원인, Firefox 완화 효과 | §0, §3, §3.1, §3.2, §4, §5.6  |
| [server-side-fp-www26.md](server-side-fp-www26.md)           | Fingerprint Pro 서버측 매칭 실험: 쿠키·IP·헤더, 단일 속성 변경 결과      | §0, §3, §3.2, §3.3, §5.5, §10 |
| [canvas-imc25.md](canvas-imc25.md)                           | 캔버스 지문 사용 실태와 벤더, 무작위화 탐지 방식                         | §3, §4.4 R1                   |
| [css-fingerprinting-ndss25.md](css-fingerprinting-ndss25.md) | JS 없는 CSS 지문: 프로빙 기법, 유출 경로, 방어                           | §3, §4.3 C6                   |
| [gpu-webgpu-timing.md](gpu-webgpu-timing.md)                 | DrawnApart, AtomicIncrement, LockedApart, WebGPU adapter 정보            | §3, §4.4 R8·R9                |
| [browser-defenses.md](browser-defenses.md)                   | Firefox·Safari·Brave·Chrome·Tor 방어 타임라인                            | §3, §5.7, §12                 |
| [prior-art.md](prior-art.md)                                 | 선행 사례: 기존 도구의 범위·한계, 재사용 후보, FingerprintJS 라이선스    | §5.8, §6.5, 런치 §1.4         |

## 출처와 읽은 방식

| 출처                                          | 유형      | 읽은 방식                             |
| --------------------------------------------- | --------- | ------------------------------------- |
| Matt Callaghan 블로그 (2026-08-20)            | 1차       | 요약형 페치(짧은 원문 인용 포함)      |
| Tom Ritter 블로그 + 재현 페이지               | 1차       | 요약형 페치(코드 단편 포함)           |
| TNW, InfoQ, Malwarebytes, Clubic              | 2차       | 요약형 페치                           |
| Cybernews                                     | 2차       | 접근 불가(403)                        |
| Englehardt & Narayanan, CCS 2016              | 논문      | 로컬 pdftotext로 해당 절과 부록 확인  |
| 2021 Web Audio 다양성 연구 (arXiv 2107.14201) | 논문      | 앞부분 원문 + 요약                    |
| Luo 외, WWW '26                               | 논문      | pdftotext 전문(그림 제외)             |
| Luo 외, IMC '25                               | 논문      | pdftotext 전문(그림 제외)             |
| Ritter 외, CCS '26 확장판 (2026-11-13판)      | 논문      | pdftotext 전문(그림 제외)             |
| fingerprinting.study 부록                     | 논문 부록 | 원문 텍스트                           |
| Trampert 외, NDSS 2025                        | 논문      | pdftotext 전문(그림·체크 기호 손실)   |
| DrawnApart (arXiv 2201.09956)                 | 논문      | 초록 + HTML 일부 원문 + 요약          |
| AtomicIncrement (WiSec 2025)                  | 논문      | 초록만(ACM 본문 403)                  |
| LockedApart (2025 포스터)                     | 포스터    | 접근 차단, 미확인                     |
| WASM Cloak (arXiv 2508.21219)                 | 논문      | HTML 일부 원문 + 요약                 |
| Brave 1.93 블로그, GitHub 이슈 55677·55858    | 1차(벤더) | 원문                                  |
| Brave 지문 보호 위키                          | 1차(벤더) | 요약형 페치                           |
| Mozilla 블로그 (2026-11)                      | 1차(벤더) | 원문                                  |
| Mozilla 블로그 (2025-11, Firefox 145)         | 1차(벤더) | 검색 요약                             |
| Safari 26 관련 보도·분석, Fingerprint 블로그  | 2차·업체  | 검색 요약                             |
| Chrome LNA 블로그                             | 1차(벤더) | 검색 요약                             |
| 선행 사례 웹 검색(도구·라이브러리·연구)       | 2차·업체  | 검색 요약                             |
| FingerprintJS 라이선스 발표(2023, 2025)       | 1차(벤더) | 검색 요약(공식 발표·패키지 정보 일치) |

## 접근하지 못한 자료 (재시도 대상)

- Cybernews 기사(403), LockedApart(접근 차단), AtomicIncrement 본문(ACM 403), Brave의 X 게시물, The Register 기사
- 논문의 래스터 그림: CCS '26의 전체 OS SMR 순위와 Akamai·Signifyd 누적 곡선, IMC '25의 실제 캔버스 이미지
