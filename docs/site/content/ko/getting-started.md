# 시작하기

Nunchi는 TypeScript·Go·Python으로 된 하나의 저장소입니다.

## 요구 사항

- Node.js 22.18 이상(24 LTS 권장), Corepack으로 설치한 pnpm
- Go 1.26 이상(수집 서버)
- Python 3.11 이상과 [uv](https://docs.astral.sh/uv/)(분석 패키지)

## 빌드와 테스트

```sh
git clone https://github.com/nunchi-dev/nunchi.git
cd nunchi
pnpm install
pnpm registry:validate   # registry/signals.yaml 검사
pnpm lint && pnpm typecheck && pnpm test
pnpm build
(cd server && go test ./...)
(cd analysis && uv sync && uv run pytest)
```

## 브라우저 확장 써 보기

```sh
pnpm --filter @nunchi/extension build
```

Chrome이나 Edge에서는 `packages/extension/dist/chrome`을 압축 해제된 확장으로 불러오고,
Firefox에서는 `packages/extension/dist/firefox/manifest.json`을 임시 부가 기능으로 불러옵니다.
자세한 내용은 [확장 프로그램](extension.md) 페이지에 있습니다.

## Radar 자체 시험 실행

```sh
pnpm --filter @nunchi/radar exec playwright install chromium
pnpm --filter @nunchi/radar selftest
```

자체 시험은 내 컴퓨터에서 띄운 합성 사이트 100개를 크롤링하고, 결과를 미리 알고 있는 정답과
비교합니다. [Radar](radar.md)를 보세요.

## 기여

먼저 [CONTRIBUTING.md](/CONTRIBUTING.md)를 읽어 주세요. 트렁크 기반 개발, Conventional Commits,
squash 병합, DCO 서명을 씁니다. 공유 계약(신호 레지스트리, 스키마, 명세)은 별도 절차로만
바꿉니다.
