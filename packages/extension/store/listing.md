# Store listing text

> **Draft** for the Chrome Web Store, Microsoft Edge Add-ons and addons.mozilla.org (AMO). Copy each
> field into the store form. Keep it in step with the [README](../README.md): the permissions and
> privacy answers must say what the code does.

## Name and summary

These come from the extension itself (`static/_locales/*/messages.json`); the stores read them from
the manifest.

| Field                           | English                                                                                                                         | Korean                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                            | Nunchi: fingerprinting detector                                                                                                 | Nunchi: 지문 수집 탐지기                                                                                                                      |
| Summary (127 and 88 characters) | Shows when pages fingerprint your browser: hidden audio, canvas and WebGL reads, font probing, WebRTC and local network probes. | 방문한 페이지가 브라우저 지문을 수집하는지 보여 줍니다. 숨은 오디오, 캔버스·WebGL 읽기, 글꼴 탐지, WebRTC·로컬 네트워크 탐색을 관찰만 합니다. |

## Category

- Chrome Web Store: Privacy & Security
- Edge Add-ons: Privacy & security
- AMO: Privacy & Security

Pick the closest one the form offers; the names above are from the stores' current lists as far as
we know and should be checked in the form.

## Description, English

Edge asks for at least 250 characters per language; the Chrome Web Store and AMO take the same text.

```text
Nunchi shows when the page you are on fingerprints your browser, and which script did it.

Fingerprinting identifies your browser from how it draws, plays sound and connects, without
cookies. Nunchi watches the browser features that fingerprinting scripts use and reports what it
saw on each page:

• Hidden audio: a sound the page generated, sent to the speakers at zero volume and read back (a
  pattern reported on a large shopping site in 2026)
• Canvas and WebGL readback: drawings read back as pixels, often off-screen and with text
• Graphics card details: the GPU vendor and model, or bulk capability queries
• Font probing: many fonts measured to learn which ones are installed
• WebRTC probes: connections without audio or video that gather network addresses
• Local network access: requests from a public page to your computer or devices on your network
• Upload after fingerprinting: the same script sending data to a server afterwards

The toolbar badge counts the techniques a page used and turns red for hidden audio and local
network access, which also show a notification (you can turn that off). The popup lists each
finding with its facts and the scripts involved, and can copy the evidence as JSON.

Nunchi only observes. It never blocks, changes or fakes anything on the page, so sites work as
they normally do.

Private by design: nothing Nunchi observes leaves your device. The extension makes no network
requests, keeps a page's findings in memory until you close the tab, and has no analytics.

Open source (Apache License 2.0): https://github.com/nunchi-dev/nunchi
```

## Description, Korean

```text
Nunchi는 지금 보고 있는 페이지가 브라우저 지문을 수집하는지, 어떤 스크립트가 그랬는지 보여 줍니다.

지문 수집은 쿠키 없이 브라우저가 그림을 그리고 소리를 내고 연결하는 방식으로 사용자를 알아보는
기법입니다. Nunchi는 지문 수집 스크립트가 쓰는 브라우저 기능을 지켜보고, 페이지마다 본 것을
알려 줍니다.

• 숨은 오디오: 페이지가 만든 소리를 볼륨 0으로 스피커에 보내고 다시 읽는 것(2026년 큰 쇼핑
  사이트에서 보고된 방식)
• 캔버스·WebGL 읽기: 그린 그림을 픽셀로 다시 읽는 것(주로 화면 밖, 글자 포함)
• 그래픽 카드 정보: GPU 제조사와 모델, 또는 기능을 한꺼번에 묻는 것
• 글꼴 탐지: 글꼴을 많이 재서 어떤 글꼴이 깔려 있는지 알아내는 것
• WebRTC 탐색: 소리나 영상 없이 네트워크 주소만 모으는 연결
• 로컬 네트워크 접근: 공개 페이지가 내 컴퓨터나 집 안 기기로 보내는 요청
• 수집 뒤 전송: 같은 스크립트가 그 뒤 서버로 데이터를 보내는 것

도구 막대 배지는 페이지가 쓴 기법 수를 보여 주고, 숨은 오디오와 로컬 네트워크 접근은 빨간색으로
표시하며 알림도 띄웁니다(끌 수 있습니다). 팝업은 결과마다 사실과 관련 스크립트를 보여 주고, 증거를
JSON으로 복사할 수 있습니다.

Nunchi는 관찰만 합니다. 페이지의 어떤 것도 막거나 바꾸거나 꾸며 내지 않으므로 사이트는 평소처럼
동작합니다.

처음부터 개인정보를 지키도록 만들었습니다. Nunchi가 본 것은 기기 밖으로 나가지 않습니다. 확장은
네트워크 요청을 하지 않고, 페이지 결과는 탭을 닫을 때까지 메모리에만 두며, 분석 도구가 없습니다.

오픈 소스(Apache License 2.0): https://github.com/nunchi-dev/nunchi
```

## Single purpose (Chrome Web Store)

```text
Show the user which browser fingerprinting techniques the page they are visiting uses, and which
scripts use them. The extension only observes and reports; it does not block or modify pages.
```

## Permission justifications (Chrome Web Store, Edge)

One block per permission, to paste into its field.

- **Host access (`http://*/*`, `https://*/*`):** Any page can fingerprint the user, so the observer
  content script runs in every page and frame from document start to see the calls as they happen.
  It only observes and never changes or blocks the page.
- **`storage`:** Keeps each tab's findings in session storage (memory only, cleared when the tab or
  browser closes) so they survive restarts of the service worker, and keeps the user's notification
  setting in local storage.
- **`notifications`:** Shows a system notification for high-impact findings (hidden audio, local
  network access). The user can turn notifications off, or on for every finding, in the options.
- **`webRequest`:** Observes requests to local-network addresses that come from page markup rather
  than scripts, which content scripts cannot see. It does not block or modify any request.
- **`webNavigation` (Chromium only):** Calls `webNavigation.getFrame` to learn which top-level
  document contains a frame, so findings from frames (including those of prerendered pages) are
  shown for the right page. It reads the parent frame id, the parent document id and the frame
  type; it stores none of them and listens to no navigation events.

## Remote code (Chrome Web Store)

No. All scripts are bundled in the package, extension pages run under
`script-src 'self'; connect-src 'none'`, and the code contains no `eval`, `new Function` or network
calls.

## Data usage (Chrome Web Store, Edge)

The Chrome Web Store asks extensions to disclose the user data they handle even when it is
processed or stored only on the device and never sent anywhere (its user data FAQ). So tick what
the extension reads, and say in the form that it stays on the device:

- **Web history** (the form's name for web browsing activity): the addresses of the pages and
  frames the user visits, and of the requests and scripts on them.
- **Website content:** the facts the extension records from the page, such as which scripts call
  which browser features and with what values (a canvas size, a font name, a request's address).

Leave the other types unticked: the extension reads no personal details, authentication data,
personal communications, location, health, financial data or user activity such as keystrokes.
Check the names against the form, which may word them differently.

The certifications at the end of the form (no sale, no use unrelated to the single purpose, no
creditworthiness use) are the publisher's to make; the code allows all three. The privacy policy
URL is the published copy of [PRIVACY.md](PRIVACY.md), which carries the Limited Use statement the
Chrome Web Store asks for.

Edge's Partner Center form was not read for this draft: check its privacy questions when submitting
and answer them with the same facts.

## Data collection (AMO)

The Firefox build declares `data_collection_permissions: { required: ["none"] }` in its manifest,
so AMO and Firefox 140+ show that the add-on collects no data. No privacy policy is required on AMO
when no data is collected; one can still be linked.

## Notes for reviewers

```text
Nunchi is an open-source fingerprinting detector (https://github.com/nunchi-dev/nunchi). It wraps
the page APIs used for fingerprinting in the page's MAIN world to observe calls, relays them
through an isolated content script to the background, and shows findings in the toolbar badge,
notifications and popup. It never blocks or modifies pages and makes no network requests.

To see it work, open a page that runs a browser fingerprinting test (canvas, WebGL, audio or font
tests) and click the toolbar icon: the popup lists the techniques used and the scripts that used
them.

The scripts are bundled with rolldown from TypeScript and are not minified. (AMO) The source
package with build steps (BUILD.md) is attached; the build is deterministic and the Firefox archive
it produces is byte-identical to the upload.
```

## Not ready yet

- Screenshots: at least one 1280x800 image (Chrome needs 1280x800 or 640x400; Edge takes 1280x800
  or 640x480; AMO takes any size). They need a real browser with the extension loaded.
- Chrome small promotional tile (440x280), optional but it helps the listing.
- A public URL for the privacy policy.
- A test page to name in the reviewer notes, if a reliable public one is chosen.
