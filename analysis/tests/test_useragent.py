import pytest

from nunchi_analysis.normalize import UA_PARSE_CHARS, gpu_backend, gpu_vendor, parse_user_agent

UA_CASES = [
    (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/143.0.0.0 Safari/537.36",
        ("chrome", 143, "blink", "windows", False),
    ),
    (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/143.0.0.0 Safari/537.36 Edg/143.0.3650.66",
        ("edge", 143, "blink", "windows", False),
    ),
    (
        "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0",
        ("firefox", 145, "gecko", "linux", False),
    ),
    (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like "
        "Gecko) Version/26.1 Safari/605.1.15",
        ("safari", 26, "webkit", "macos", False),
    ),
    (
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, "
        "like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
        ("safari", 18, "webkit", "ios", True),
    ),
    (
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, "
        "like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1",
        ("chrome", 143, "webkit", "ios", True),
    ),
    (
        "Mozilla/5.0 (iPad; CPU OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
        "Version/18.6 Mobile/15E148 Safari/604.1",
        ("safari", 18, "webkit", "ipados", True),
    ),
    (
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/143.0.0.0 Mobile Safari/537.36",
        ("chrome", 143, "blink", "android", True),
    ),
    (
        "Mozilla/5.0 (Linux; Android 15; SM-S928N) AppleWebKit/537.36 (KHTML, like Gecko) "
        "SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
        ("samsung", 29, "blink", "android", True),
    ),
    (
        "Mozilla/5.0 (Android 15; Mobile; rv:145.0) Gecko/145.0 Firefox/145.0",
        ("firefox", 145, "gecko", "android", True),
    ),
    (
        "Mozilla/5.0 (X11; CrOS x86_64 16328.65.0) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/143.0.0.0 Safari/537.36",
        ("chrome", 143, "blink", "chromeos", False),
    ),
    (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
        "HeadlessChrome/143.0.0.0 Safari/537.36",
        ("chrome", 143, "blink", "windows", False),
    ),
]


@pytest.mark.parametrize(("ua", "expected"), UA_CASES)
def test_user_agents_parse(ua: str, expected: tuple) -> None:
    parsed = parse_user_agent(ua)
    assert (
        parsed.browser,
        parsed.browser_major,
        parsed.engine,
        parsed.os,
        parsed.mobile,
    ) == expected


def test_headless_and_chromium_flags() -> None:
    headless = parse_user_agent(UA_CASES[-1][0])
    assert headless.headless and headless.chromium
    assert not parse_user_agent(UA_CASES[5][0]).chromium  # Chrome on iOS is WebKit
    assert not parse_user_agent(UA_CASES[2][0]).chromium


MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"
IPHONE = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like "
    "Gecko)"
)


@pytest.mark.parametrize(
    ("ua", "browser", "major", "os"),
    [
        # Chromium docs/ios/user_agent.md: Desktop Safari's string with CriOS/<major> added
        (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_13_5) AppleWebKit/605.1.15 (KHTML, like "
            "Gecko) CriOS/85 Version/11.1.1 Safari/605.1.15",
            "chrome",
            85,
            "macos",
        ),
        (f"{MAC} CriOS/143 Version/11.1.1 Safari/605.1.15", "chrome", 143, "macos"),
        (f"{MAC} EdgiOS/143.0.3650.66 Version/18.0 Safari/605.1.15", "edge", 143, "macos"),
        (f"{MAC} FxiOS/145.0 Safari/605.1.15", "firefox", 145, "macos"),
        (f"{MAC} OPiOS/16.0.14 Safari/605.1.15", "opera", 16, "macos"),
        (f"{IPHONE} OPiOS/16.0.14 Mobile/15E148 Safari/9537.53", "opera", 16, "ios"),
        (f"{IPHONE} FxiOS/145.0 Mobile/15E148 Safari/605.1.15", "firefox", 145, "ios"),
    ],
)
def test_ios_only_product_tokens_are_webkit_whatever_the_platform_token(
    ua: str, browser: str, major: int, os: str
) -> None:
    """Review round 4, analysis-rules-verdicts-r4-1: an iOS browser asked for the desktop site
    sends a Macintosh string, but still runs on WebKit and Apple's network stack."""
    parsed = parse_user_agent(ua)
    assert (parsed.browser, parsed.browser_major, parsed.os) == (browser, major, os)
    assert parsed.engine == "webkit"
    assert not parsed.chromium


def test_desktop_browsers_on_a_mac_keep_their_engines() -> None:
    chrome = parse_user_agent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/143.0.0.0 Safari/537.36"
    )
    assert (chrome.engine, chrome.chromium) == ("blink", True)
    firefox = parse_user_agent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0"
    )
    assert firefox.engine == "gecko"


def test_empty_user_agents_parse_to_unknown() -> None:
    parsed = parse_user_agent(None)
    assert parsed.browser is None and parsed.os is None and parsed.browser_major is None
    assert parse_user_agent("curl/8.11.1").browser is None


@pytest.mark.parametrize(
    ("texts", "vendor"),
    [
        (("ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)",), "nvidia"),
        (("NVIDIA GeForce GTX 980, or similar", "NVIDIA Corporation"), "nvidia"),
        (("ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)",), "apple"),
        (("Apple GPU", "Apple Inc."), "apple"),
        (("ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11)",), "intel"),
        (("Mesa Intel(R) Xe Graphics (TGL GT2)",), "intel"),
        (("AMD Radeon Pro 5500M OpenGL Engine",), "amd"),
        (("Adreno (TM) 740", "Qualcomm"), "qualcomm"),
        (("Mali-G78 MC24", "ARM"), "arm"),
        (("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",), "software"),
        (("llvmpipe (LLVM 15.0.7, 256 bits)",), "software"),
        (("Microsoft Basic Render Driver",), "software"),
        (("ANGLE (VMware, Inc., VMware SVGA 3D Direct3D11 vs_5_0 ps_5_0, D3D11)",), "vmware"),
        ((None, "Google Inc. (NVIDIA)"), "nvidia"),
        (("google",), "software"),
        (("Generic Renderer",), None),
        ((None, None), None),
    ],
)  # fmt: skip
def test_gpu_vendor_families(texts: tuple, vendor: str | None) -> None:
    assert gpu_vendor(*texts) == vendor


@pytest.mark.parametrize(
    ("renderer", "backend"),
    [
        ("ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)", "d3d"),
        ("ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)", "metal"),
        ("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)", "vulkan"),
        ("ANGLE (Intel, Mesa Intel(R) UHD Graphics 620, OpenGL 4.6)", "opengl"),
        ("Apple GPU", None),
    ],
)
def test_gpu_backends(renderer: str, backend: str | None) -> None:
    assert gpu_backend(renderer) == backend


def test_only_the_first_characters_of_a_user_agent_are_read() -> None:
    """A client that writes its own payload may send a user agent of 16 MiB. The parser reads its
    first UA_PARSE_CHARS characters, as if it ended there, so a rule that parses it pays for
    those alone."""
    plain = UA_CASES[1][0]  # Edge, whose last token holds the browser version
    expected = parse_user_agent(plain)
    assert parse_user_agent(plain + " " + "," * (16 * 2**20)) == expected
    fits = "," * (UA_PARSE_CHARS - len(plain)) + plain
    assert parse_user_agent(fits) == expected
    assert parse_user_agent("," + fits).browser_version == "143.0.3650.6"
    hidden = parse_user_agent("," * UA_PARSE_CHARS + " " + plain)
    assert (hidden.browser, hidden.engine, hidden.os) == (None, None, None)
