# Nunchi browser extension: privacy policy

> **Draft.** Not yet published at a public address and not yet in effect. Set the date below when
> it is published, and keep it in step with the extension's [Privacy](../README.md#privacy) and
> [Permissions](../README.md#permissions) sections. The Korean text follows the English one.

Last updated: _to be set on publication_

This policy covers the Nunchi browser extension ("the extension") for Chrome, Edge and Firefox,
published by the Nunchi project (https://github.com/nunchi-dev/nunchi). The extension shows when the
web page you are on fingerprints your browser. It only observes: it never blocks, changes or fakes
anything on the page.

## Summary

The extension collects no personal data. What it observes stays on your device, and it never sends
anything to the Nunchi project or to anyone else.

## What the extension reads on your device

To show you which fingerprinting techniques a page used, the extension reads, on the pages you visit:

- the address of the page and of its frames;
- the calls that page scripts make to the browser features used for fingerprinting (canvas, WebGL,
  Web Audio, fonts, WebRTC and network requests), with the values needed to recognise them, such as
  a canvas size or the address a request goes to (of a request, it records the full address,
  including any query string, up to 2,048 characters, the method and the size of what is sent,
  never its content; data a page puts into the address itself is therefore part of what is
  recorded);
- which script made each call (its address, line and column);
- requests from the page to addresses on your computer or local network.

It does not read what you type, your cookies, your passwords, or the text of the pages you visit.

## Where that information is kept

- **Findings for open tabs** are kept in the browser's session storage, which is held in memory.
  They are deleted when you close the tab, and all of them when you close the browser. Up to the
  last six pages of each tab are kept so that a page you return to with the back button shows its
  findings again.
- **Your settings** (when to show notifications) are kept in the browser's local storage on your
  device until you change them or remove the extension.

## What leaves your device

Nothing. The extension makes no network requests: its own pages are not allowed to open network
connections, and its code contains no network calls. It does not use analytics, advertising or
crash reporting. Nothing is sold or shared, and nothing is used for any purpose other than showing
you the findings.

The extension's use of the information it reads complies with the Chrome Web Store User Data
Policy, including the Limited Use requirements: it is used only to show you the findings, which is
the extension's single purpose; it is not transferred to anyone, not used for advertising or to
determine creditworthiness, and not read by any person.

You can copy a page's findings as JSON with the button in the popup. The copy goes to your
clipboard only, and what you do with it is up to you.

The options page shows a planned setting to contribute anonymous findings to Nunchi Radar. It is
switched off and cannot be switched on in this version, which has no way to send anything. If such
a feature is ever added, it will be off unless you turn it on, this policy will say exactly what it
sends before it ships, and the extension will ask for your consent where the store requires it.

## Permissions

The extension needs access to all `http` and `https` sites because any page can fingerprint you.
The extension's [README](../README.md#permissions) explains each permission it asks for and what it
uses it for.

## Children

The extension is not directed at children and collects no data from anyone.

## Changes

Changes to this policy are made in the public repository, where its history can be read, and the
date above is updated.

## Contact

Questions about this policy: open an issue at https://github.com/nunchi-dev/nunchi/issues.

---

# Nunchi 브라우저 확장: 개인정보처리방침

최종 수정일: _게시할 때 정함_

이 방침은 Nunchi 프로젝트(https://github.com/nunchi-dev/nunchi)가 내는 Chrome·Edge·Firefox용
Nunchi 브라우저 확장(이하 "확장")에 적용됩니다. 확장은 지금 보고 있는 웹 페이지가 브라우저 지문을
수집하는지 보여 줍니다. 관찰만 하며, 페이지의 어떤 것도 막거나 바꾸거나 꾸며 내지 않습니다.

## 요약

확장은 개인정보를 수집하지 않습니다. 관찰한 내용은 기기 안에만 남고, Nunchi 프로젝트나 다른
누구에게도 보내지 않습니다.

## 확장이 기기 안에서 읽는 것

페이지가 어떤 지문 수집 기법을 썼는지 보여 주기 위해, 방문한 페이지에서 다음을 읽습니다.

- 페이지와 그 안 프레임의 주소
- 페이지 스크립트가 지문 수집에 쓰이는 브라우저 기능(캔버스, WebGL, Web Audio, 글꼴, WebRTC, 네트워크
  요청)을 부른 기록과, 이를 알아보는 데 필요한 값(캔버스 크기, 요청이 가는 주소 등). 요청은 주소
  전체(쿼리 문자열 포함, 2,048자까지), 방식, 보내는 데이터의 크기만 적고 내용은 적지 않습니다.
  그래서 페이지가 주소 자체에 넣은 데이터는 기록에 들어갑니다.
- 각 호출을 한 스크립트(주소, 줄과 열)
- 페이지가 내 컴퓨터나 로컬 네트워크의 주소로 보내는 요청

입력하는 내용, 쿠키, 비밀번호, 방문한 페이지의 본문은 읽지 않습니다.

## 보관하는 곳

- **열린 탭의 결과**는 브라우저의 세션 저장소(메모리)에 둡니다. 탭을 닫으면 지워지고, 브라우저를
  닫으면 모두 지워집니다. 뒤로 가기로 돌아온 페이지에 결과를 다시 보여 주려고 탭마다 최근 페이지를
  6개까지 둡니다.
- **설정**(알림을 언제 띄울지)은 기기의 브라우저 로컬 저장소에 두며, 설정을 바꾸거나 확장을 지울
  때까지 남습니다.

## 기기 밖으로 나가는 것

없습니다. 확장은 네트워크 요청을 하지 않습니다. 확장의 페이지는 네트워크 연결을 열 수 없게 막혀
있고, 코드에 네트워크 호출이 없습니다. 분석, 광고, 오류 보고 도구를 쓰지 않습니다. 어떤 정보도
팔거나 공유하지 않으며, 결과를 보여 주는 것 말고 다른 목적에 쓰지 않습니다.

확장이 읽은 정보의 사용은 제한적 사용(Limited Use) 요건을 포함한 Chrome 웹 스토어 사용자 데이터
정책을 따릅니다. 정보는 결과를 보여 주는 데만 쓰며(확장의 단일 목적), 누구에게도 넘기지 않고, 광고나
신용 평가에 쓰지 않으며, 어떤 사람도 읽지 않습니다.

팝업의 버튼으로 페이지 결과를 JSON으로 복사할 수 있습니다. 복사본은 클립보드로만 가고, 그 뒤
어떻게 쓸지는 사용자가 정합니다.

옵션 화면에는 익명 결과를 Nunchi Radar에 보태는 예정 기능이 보입니다. 이 버전에서는 꺼져 있고 켤
수 없으며, 무엇을 보낼 방법 자체가 없습니다. 나중에 이런 기능을 더한다면 사용자가 켜기 전까지는
꺼져 있고, 내놓기 전에 무엇을 보내는지 이 방침에 정확히 적으며, 스토어가 요구하는 곳에서는 동의를
묻습니다.

## 권한

어느 페이지든 지문을 수집할 수 있으므로 확장은 모든 `http`·`https` 사이트에 접근해야 합니다.
확장이 요청하는 권한과 각 권한을 어디에 쓰는지는 확장의 [README](../README.md#permissions)에
적혀 있습니다.

## 아동

확장은 아동을 대상으로 하지 않으며, 누구의 데이터도 수집하지 않습니다.

## 변경

이 방침은 공개 저장소에서 고치며, 고친 기록은 누구나 볼 수 있습니다. 고치면 위 날짜를 바꿉니다.

## 문의

이 방침에 대한 문의는 https://github.com/nunchi-dev/nunchi/issues 에 이슈로 남겨 주세요.
