# 선행 사례: 기존 지문 도구의 범위와 한계

- 조사일: 2026-12-02 (리서치 분기 세션의 웹 검색, 메인 세션이 노트로 정리)
- 계획서 연결: §5.8(어댑터 계층), §6.5(재사용 후보와 라이선스), 런치 계획 §1.4(차별점)
- 한계: 몇 차례의 검색 결과 기준이다. 비공개 도구는 확인할 수 없다.

## 요지

지문 도구는 10년 넘게 있었지만 대부분 한 계층만 다룬다. 클라이언트 신호와 네트워크 신호를 한 세션으로 묶고, 평가와 방문자 매칭까지 하는 **오픈소스 셀프호스팅 툴킷은 찾지 못했다**. [요약]

## 범주별 정리

| 범주                | 사례                                                                                                                                                            | 다루는 것               | 빠진 것                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------- |
| 지문 확인 사이트    | Cover Your Tracks(EFF, Panopticlick 후속), AmIUnique, CreepJS, BrowserLeaks, Pixelscan, BrowserScan                                                             | 방문자 본인의 지문 표시 | 셀프호스팅 불가, 수집 데이터 분석 불가               |
| 네트워크 계층       | BrowserLeaks(TLS JA3/JA4, HTTP/2, TCP/IP JA4T, DNS), tls.peet.ws(오픈소스 TrackMe, Go), Scrapfly 도구(HTTP/2, QUIC/HTTP3, TCP/UDP), ELLIO fingerprints2         | 계층별 지문 계산        | 클라이언트 신호와 결합하지 않고, 계층 간 판정도 없음 |
| 오픈소스 라이브러리 | FingerprintJS(v5부터 MIT), ThumbmarkJS(MIT, 1.12.0), GuardianJS                                                                                                 | 클라이언트 지문         | 서버측 신호(TLS, 헤더, 연결)는 유료 API에만 있음     |
| 셀프호스팅 봇 탐지  | FPScanner(Castle 후원: 실행 컨텍스트 간 검증, Node.js 서버 검증, 페이로드 암호화·난독화), BotD                                                                  | 봇 판정                 | 네트워크 계층, 평가 지표, 방문자 매칭 없음           |
| 상용                | Fingerprint Pro, Akamai, HUMAN, Imperva, Sift, Signifyd                                                                                                         | 계층 결합과 퍼지 매칭   | 비공개                                               |
| 연구                | OpenWPM, FP-Inspector, FP-Inconsistent(arXiv 2406.07647, 2024: 봇 트래픽의 지문 불일치 측정), Mozilla fingerprinting.study, DrawnApart·Cascading Spy Sheets PoC | 측정·방법론             | 운영 도구가 아님                                     |

## FingerprintJS 라이선스 [확인]

- 2023년 v4.0에서 BSL 1.1로 바뀌었다.
- 2025-10-22 출시된 v5.0부터 다시 MIT다. 현재 버전은 5.3.0(2026-10)이다.
- v4.x 코드는 여전히 BSL 1.1이므로, Nunchi는 v5 이상만 참조한다.
- 출처: [v5.0 MIT 발표](https://fingerprint.com/blog/fingerprintjs-version-5-0-mit-license/), [2023년 BSL 전환](https://fingerprint.com/blog/fingerprintjs-license-change/)

## 재사용 후보 [요약]

| 후보                                    | 쓸 곳                                                  | 비고                                                                                                                                                   |
| --------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TrackMe (tls.peet.ws)                   | W3 네트워크 지문 구현 참고                             | Go, 오픈소스                                                                                                                                           |
| Go 패키지 `malivvan/server/fingerprint` | JA3·JA4·PeetPrint·Akamai H2·HTTP/1 헤더 순서 계산 참고 | 검색 결과로만 확인, 라이선스 미확인                                                                                                                    |
| FPScanner와 Castle 연재                 | 실행 컨텍스트 간 검증, 서버 검증 설계 참고             | [연재 1편](https://blog.castle.io/roll-your-own-bot-detection-fingerprinting-javascript-part-1/), [저장소](https://github.com/antoinevastel/fpscanner) |
| FingerprintJS v5                        | A등급 어댑터 대상, 수집기 변형 참고                    | MIT                                                                                                                                                    |
| ThumbmarkJS                             | A등급 어댑터 대상                                      | MIT                                                                                                                                                    |

## Nunchi의 차별점 [추론]

1. 계층 간 원시값 결합: TCP·TLS·HTTP/2·HTTP/3·DNS·WebRTC·JS·CSS·행동을 한 세션 번들로 묶는다.
2. 계층 간 일관성 판정(계획서 §5.7)
3. OS별 Simpson 지수·SMR 평가
4. 상태 기반 퍼지 매칭(계획서 §5.5)
5. 재현성: 원시 증거, 리플레이, 골든 픽스처
6. 서비스별 지문 어댑터(계획서 §5.8): 한 번의 수집으로 FingerprintJS·ThumbmarkJS·JA4·Akamai H2 값과 상용 측정 집합 모델을 함께 낸다.
