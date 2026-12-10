/*
 * Reference raw collector for the W9 adapter golden vectors.
 *
 * It collects exactly the raw fields that the fidelity-A adapters read, in the shapes proposed in
 * docs/proposals/W9-contract.md, and returns them as collect-payload signal results. It is test
 * tooling: the SDK collectors (tracks W1 and W2) own the production implementation. Where a target
 * library's measurement procedure matters (canvas scenes, audio graphs, font probes), the code
 * below follows that library line by line; comments name the function it mirrors.
 *
 * Mirrored procedures come from FingerprintJS 5.3.0 (MIT, Copyright (c) 2025 FingerprintJS, Inc),
 * ThumbmarkJS 1.13.0 (MIT, Copyright (c) 2024 Ilkka) and ClientJS 0.2.1 (Apache-2.0).
 *
 * Usage (in a page): `const result = await window.__nunchiCollect(options)`, where options carries
 * `fpjsFilters` (the selector lists of FingerprintJS's getFilters()).
 */
(() => {
  'use strict';

  // ── encoding helpers ──────────────────────────────────────────────────────────────────────────

  /** Encode a JavaScript value losslessly for JSON (docs/proposals/W9-contract.md, "jsvalue"). */
  function js(value) {
    if (value === undefined) return { $js: 'undefined' };
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return { $js: 'number', v: 'NaN' };
      if (value === Infinity) return { $js: 'number', v: 'Infinity' };
      if (value === -Infinity) return { $js: 'number', v: '-Infinity' };
      if (Object.is(value, -0)) return { $js: 'number', v: '-0' };
      return value;
    }
    if (typeof value === 'string') {
      // A lone surrogate is not I-JSON: such a string travels as its UTF-16 code units.
      if (value.isWellFormed()) return value;
      return { $js: 'string', v: Array.from({ length: value.length }, (_, i) => value.charCodeAt(i)) };
    }
    if (value === null || typeof value === 'boolean') return value;
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      // Special values inside a typed array are written as strings ("NaN", "-0"...).
      const special = (x) => {
        const tagged = js(x);
        return tagged !== null && typeof tagged === 'object' ? tagged.v : tagged;
      };
      return { $js: value.constructor.name, v: Array.from(value, special) };
    }
    if (Array.isArray(value)) return value.map(js);
    if (typeof value === 'object') {
      const name = value.constructor && value.constructor.name;
      if (name && name !== 'Object') return { $js: 'object', v: name };
      const out = {};
      for (const key of Object.keys(value)) out[key] = js(value[key]);
      return out;
    }
    return { $js: 'object', v: typeof value };
  }

  /** Absent (undefined) becomes null, as the collect payload specification requires. */
  function opt(value) {
    return value === undefined ? null : value;
  }

  function errorOf(error) {
    return { name: String(error && error.name), message: String(error && error.message) };
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  function dataUrlToBytes(url) {
    const comma = url.indexOf(',');
    const binary = atob(url.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  const blobs = [];
  async function addBlob(bytes, mediaType) {
    const sha256 = await sha256Hex(bytes);
    if (!blobs.some((b) => b.sha256 === sha256)) {
      // A blob ref is its SHA-256 content address (collect-payload.md).
      blobs.push({ ref: sha256, mediaType, sha256, bytes: bytes.length, encoding: 'base64', data: bytesToBase64(bytes) });
    }
    return sha256;
  }

  function refsFor(hashes) {
    return blobs.filter((b) => hashes.includes(b.sha256)).map((b) => b.ref);
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ── engine probes (env.api-surface) ────────────────────────────────────────────────────────────

  const WINDOW_KEYS = [
    'MSCSSMatrix', 'msSetImmediate', 'msIndexedDB', 'msWriteProfilerMark', 'MSStream',
    'webkitResolveLocalFileSystemURL', 'BatteryManager', 'webkitMediaStream', 'webkitSpeechGrammar',
    'ApplePayError', 'CSSPrimitiveValue', 'Counter', 'RGBColor', 'WebKitMediaKeys', 'safari',
    'ongestureend', 'TouchEvent', 'orientation', 'onmozfullscreenchange', 'mozInnerScreenX',
    'CSSMozDocumentRule', 'CanvasCaptureMediaStream', 'MediaSettingsRange', 'RTCEncodedAudioFrame',
    'Iterator', 'DOMRectList', 'RTCPeerConnectionIceEvent', 'SVGGeometryElement', 'ontransitioncancel',
    'CSSCounterStyleRule', 'MediaSource', 'HTMLInputElement', 'NetworkInformation',
    'onorientationchange', 'ontouchstart',
  ];
  const NAVIGATOR_KEYS = [
    'msMaxTouchPoints', 'msPointerEnabled', 'msLaunchUri', 'msSaveBlob', 'webkitPersistentStorage',
    'webkitTemporaryStorage', 'buildID', 'userActivation', 'globalPrivacyControl', 'getStorageUpdates',
    'devicePosture',
  ];
  const DOCUMENT_KEYS = ['caretPositionFromPoint'];
  const PROTOTYPE_KEYS = [
    ['HTMLElement', 'autocapitalize'], ['Document', 'pointerLockElement'], ['Set', 'union'],
    ['URLPattern', 'hasRegExpGroups'], ['WebGLRenderingContext', 'RGB8'], ['AudioContext', 'onerror'],
    ['HTMLButtonElement', 'popover'], ['CompositionEvent', 'locale'], ['HTMLInputElement', 'capture'],
    ['NetworkInformation', 'ontypechange'], ['Audio', 'srLatency'], ['Audio', 'srChannelCount'],
    ['Image', 'getTextInformation'],
  ];
  const STATIC_KEYS = [['Promise', 'try']];
  const CSS_CONDITIONS = [
    ['color', 'light-dark(#000, #fff)'], ['height', '1lh'], ['selector(::details-content)'],
    ['selector(::before::marker)'], ['selector(::after::marker)'], ['ruby-align', 'space-around'],
    ['font-size-adjust: ex-height 0.5'], ['text-transform: full-width'],
  ];
  const OBJECT_KEYS = [
    'chrome', 'safari', '__crWeb', '__gCrWeb', 'yandex', '__yb', '__ybro', '__firefox__',
    '__edgeTrackingPreventionStatistics', 'webkit', 'oprt', 'samsungAr', 'ucweb', 'UCShellJava',
    'puffinDevice',
  ];

  function probe(fn) {
    try {
      return fn();
    } catch (error) {
      return null;
    }
  }

  function collectProbes() {
    const w = window;
    const n = navigator;
    const p = {};
    for (const key of WINDOW_KEYS) p[`in:window.${key}`] = probe(() => key in w);
    for (const key of NAVIGATOR_KEYS) p[`in:navigator.${key}`] = probe(() => key in n);
    for (const key of DOCUMENT_KEYS) p[`in:document.${key}`] = probe(() => key in document);
    for (const [iface, key] of PROTOTYPE_KEYS) {
      p[`in:${iface}.prototype.${key}`] = probe(() => (w[iface] ? key in w[iface].prototype : null));
    }
    for (const [iface, key] of STATIC_KEYS) {
      p[`in:${iface}.${key}`] = probe(() => (w[iface] ? key in w[iface] : null));
    }
    p['in:visualViewport.segments'] = probe(() => (w.visualViewport ? 'segments' in w.visualViewport : null));
    p['in:document.documentElement.style.MozAppearance'] = probe(() => {
      const style = document.documentElement && document.documentElement.style;
      return style ? 'MozAppearance' in style : null;
    });
    p['in:newAudio.sinkId'] = probe(() => 'sinkId' in new Audio());
    for (const args of CSS_CONDITIONS) p[`css:${args.join('|')}`] = probe(() => CSS.supports(...args));
    p['str:window.Intl'] = probe(() => `${w.Intl}`);
    p['str:window.Reflect'] = probe(() => `${w.Reflect}`);
    p['str:window.browser'] = probe(() => String(w.browser));
    p['native:window.print'] = probe(() => /^function\s.*?\{\s*\[native code]\s*}$/.test(String(w.print)));
    p['truthy:Element.prototype.webkitRequestFullscreen'] = probe(() => !!Element.prototype.webkitRequestFullscreen);
    p['truthy:navigator.brave'] = probe(() => !!n.brave);
    for (const key of OBJECT_KEYS) p[`obj:window.${key}`] = probe(() => !!(w[key] && typeof w[key] === 'object'));
    p['call:document.createEvent(TouchEvent)'] = (() => {
      try {
        document.createEvent('TouchEvent');
        return true;
      } catch (error) {
        return false;
      }
    })();
    p['intl:collation:dict'] = (() => {
      try {
        return !!(w.Intl && w.Intl.supportedValuesOf && w.Intl.supportedValuesOf('collation').includes('dict'));
      } catch (error) {
        return false;
      }
    })();
    return p;
  }

  // The engine classification FingerprintJS uses to pick its own measurement procedure (zoom in
  // getFontPreferences, skipped WebGL extensions). Mirrors isChromium / isWebKit / isGecko.
  function fpjsEngine(p) {
    const count = (values) => values.filter(Boolean).length;
    const vendor = navigator.vendor || '';
    const chromium = count([
      p['in:navigator.webkitPersistentStorage'], p['in:navigator.webkitTemporaryStorage'],
      vendor.indexOf('Google') === 0, p['in:window.webkitResolveLocalFileSystemURL'],
      p['in:window.BatteryManager'], p['in:window.webkitMediaStream'], p['in:window.webkitSpeechGrammar'],
    ]) >= 5;
    const webkit = count([
      p['in:window.ApplePayError'], p['in:window.CSSPrimitiveValue'], p['in:window.Counter'],
      navigator.vendor.indexOf('Apple') === 0, p['in:window.RGBColor'], p['in:window.WebKitMediaKeys'],
    ]) >= 4;
    const gecko = count([
      p['in:navigator.buildID'], p['in:document.documentElement.style.MozAppearance'],
      p['in:window.onmozfullscreenchange'], p['in:window.mozInnerScreenX'],
      p['in:window.CSSMozDocumentRule'], p['in:window.CanvasCaptureMediaStream'],
    ]) >= 4;
    return { chromium, webkit, gecko };
  }

  // ── env.* ──────────────────────────────────────────────────────────────────────────────────────

  /** The string fields exactly as read, as W1's collector writes them: js(undefined) is a tag. */
  function collectNavigator() {
    const n = navigator;
    const plugins = n.plugins
      ? Array.from({ length: n.plugins.length }, (_, i) => {
          const plugin = n.plugins[i];
          if (!plugin) return null;
          return {
            name: plugin.name,
            filename: plugin.filename,
            description: plugin.description,
            mimeTypes: Array.from({ length: plugin.length }, (_, j) => {
              const mime = plugin[j];
              return { type: mime.type, suffixes: mime.suffixes, description: mime.description };
            }),
          };
        })
      : null;
    return {
      userAgent: js(n.userAgent),
      appVersion: js(n.appVersion),
      platform: js(n.platform),
      vendor: js(n.vendor),
      product: js(n.product),
      productSub: js(n.productSub),
      vendorSub: js(n.vendorSub),
      javaEnabled: typeof n.javaEnabled === 'function' ? n.javaEnabled() : null,
      language: js(n.language),
      languages: opt(n.languages ? (Array.isArray(n.languages) ? [...n.languages] : n.languages) : n.languages),
      userLanguage: js(n.userLanguage),
      browserLanguage: js(n.browserLanguage),
      systemLanguage: js(n.systemLanguage),
      oscpu: js(n.oscpu),
      cpuClass: js(n.cpuClass),
      cookieEnabled: n.cookieEnabled,
      pdfViewerEnabled: opt(n.pdfViewerEnabled),
      doNotTrack: js(n.doNotTrack),
      globalPrivacyControl: opt(n.globalPrivacyControl),
      webdriver: opt(n.webdriver),
      plugins,
    };
  }

  async function collectUach() {
    const ua = navigator.userAgentData;
    if (!ua) return { brands: null, mobile: null, platform: null, highEntropy: null, highEntropyError: null };
    const out = {
      brands: ua.brands.map(({ brand, version }) => ({ brand, version })),
      mobile: ua.mobile,
      platform: ua.platform,
      highEntropy: null,
      highEntropyError: null,
    };
    if (ua.getHighEntropyValues) {
      try {
        // The FingerprintJS hint set, requested in one call (getUserAgentData).
        out.highEntropy = js(await ua.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion']));
      } catch (error) {
        out.highEntropyError = errorOf(error);
      }
    }
    return out;
  }

  function collectHardware() {
    const memory = window.performance && window.performance.memory;
    return {
      hardwareConcurrency: opt(navigator.hardwareConcurrency),
      deviceMemory: opt(navigator.deviceMemory),
      maxTouchPoints: opt(navigator.maxTouchPoints),
      msMaxTouchPoints: opt(navigator.msMaxTouchPoints),
      jsHeapSizeLimit: memory ? opt(memory.jsHeapSizeLimit) : null,
    };
  }

  function collectScreen() {
    const s = screen;
    const scroller = document.createElement('div');
    scroller.style.cssText = 'position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll';
    document.body.appendChild(scroller);
    const scrollbarWidth = scroller.offsetWidth - scroller.clientWidth;
    scroller.remove();
    return {
      width: s.width,
      height: s.height,
      availWidth: s.availWidth,
      availHeight: s.availHeight,
      availLeft: opt(s.availLeft),
      availTop: opt(s.availTop),
      colorDepth: s.colorDepth,
      pixelDepth: s.pixelDepth,
      orientationType: s.orientation ? s.orientation.type : null,
      orientationAngle: s.orientation ? s.orientation.angle : null,
      isExtended: opt(s.isExtended),
      devicePixelRatio: window.devicePixelRatio,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      screenX: window.screenX,
      screenY: window.screenY,
      visualViewportScale: window.visualViewport ? window.visualViewport.scale : null,
      scrollbarWidth,
      refreshRateHz: null,
      deviceXDPI: opt(s.deviceXDPI),
      deviceYDPI: opt(s.deviceYDPI),
    };
  }

  function collectIntl() {
    const year = new Date().getFullYear();
    const hasIntl = !!window.Intl;
    const hasDtf = hasIntl && !!window.Intl.DateTimeFormat;
    const options = hasDtf ? new Intl.DateTimeFormat().resolvedOptions() : null;
    return {
      intl: hasIntl,
      dateTimeFormat: hasDtf,
      timeZone: options ? opt(options.timeZone) : null,
      locale: options ? opt(options.locale) : null,
      year,
      timezoneOffsetJanuary: new Date(year, 0, 1).getTimezoneOffset(),
      timezoneOffsetJuly: new Date(year, 6, 1).getTimezoneOffset(),
      timezoneOffsetNow: new Date().getTimezoneOffset(),
    };
  }

  function apiState(getter) {
    try {
      return getter() ? 'present' : 'absent';
    } catch (error) {
      return String(error && error.name);
    }
  }

  async function collectStorage() {
    let quota = null;
    let quotaError = null;
    if (navigator.storage && navigator.storage.estimate) {
      try {
        quota = (await navigator.storage.estimate()).quota;
      } catch (error) {
        quotaError = errorOf(error);
      }
    }
    return {
      apis: {
        localStorage: apiState(() => window.localStorage),
        sessionStorage: apiState(() => window.sessionStorage),
        indexedDB: apiState(() => window.indexedDB),
        openDatabase: apiState(() => window.openDatabase),
      },
      quota: opt(quota),
      quotaError,
    };
  }

  function crossOriginAncestor() {
    let current = window;
    for (;;) {
      const parent = current.parent;
      if (!parent || parent === current) return false;
      try {
        if (parent.location.origin !== current.location.origin) return true;
      } catch (error) {
        if (error instanceof Error && error.name === 'SecurityError') return true;
        throw error;
      }
      current = parent;
    }
  }

  function collectPrivacyTraces() {
    let cookieWriteTest = false;
    try {
      // FingerprintJS areCookiesEnabled: write, read back, delete.
      document.cookie = 'cookietest=1; SameSite=Strict;';
      cookieWriteTest = document.cookie.indexOf('cookietest=') !== -1;
      document.cookie = 'cookietest=1; SameSite=Strict; expires=Thu, 01-Jan-1970 00:00:01 GMT';
    } catch (error) {
      cookieWriteTest = false;
    }
    const link = document.createElement('a');
    const sourceId = link.attributionSourceId !== undefined && link.attributionSourceId !== null
      ? link.attributionSourceId
      : link.attributionsourceid;
    return {
      cookieWriteTest,
      attributionSourceId: opt(sourceId),
      framed: window.top !== window,
      crossOriginAncestor: crossOriginAncestor(),
    };
  }

  async function collectWebauthn() {
    const PKC = window.PublicKeyCredential;
    const out = { publicKeyCredential: typeof PKC === 'function', uvpaa: null, clientCapabilities: null };
    if (!out.publicKeyCredential) return out;
    try {
      if (PKC.isUserVerifyingPlatformAuthenticatorAvailable) out.uvpaa = await PKC.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch (error) {
      out.uvpaa = null;
    }
    try {
      if (PKC.getClientCapabilities) out.clientCapabilities = js(await PKC.getClientCapabilities());
    } catch (error) {
      out.clientCapabilities = null;
    }
    return out;
  }

  async function collectAuthPayment(framedCrossOrigin) {
    const session = window.ApplePaySession;
    const applePay = {
      constructorIsFunction: typeof session === 'function',
      canMakePaymentsIsFunction: typeof (session && session.canMakePayments) === 'function',
      canMakePayments: null,
      canMakePaymentsError: null,
      supportsVersionMax: null,
      supportsVersionError: null,
    };
    if (applePay.canMakePaymentsIsFunction && !framedCrossOrigin) {
      try {
        applePay.canMakePayments = !!session.canMakePayments();
      } catch (error) {
        applePay.canMakePaymentsError = errorOf(error);
      }
    }
    if (location.protocol === 'https:' && applePay.constructorIsFunction) {
      try {
        applePay.supportsVersionMax = 0;
        for (let i = 15; i > 0; i--) {
          if (session.supportsVersion(i)) {
            applePay.supportsVersionMax = i;
            break;
          }
        }
      } catch (error) {
        applePay.supportsVersionMax = null;
        applePay.supportsVersionError = errorOf(error);
      }
    }
    return { applePay, webauthn: await collectWebauthn() };
  }

  // ── css.media-queries ──────────────────────────────────────────────────────────────────────────

  const MEDIA_FEATURES = {
    'color-gamut': ['rec2020', 'p3', 'srgb'],
    'prefers-contrast': ['no-preference', 'high', 'more', 'low', 'less', 'forced'],
    'forced-colors': ['active', 'none'],
    'inverted-colors': ['inverted', 'none'],
    'prefers-reduced-motion': ['reduce', 'no-preference'],
    'prefers-reduced-transparency': ['reduce', 'no-preference'],
    'dynamic-range': ['high', 'standard'],
    'video-dynamic-range': ['standard', 'high'],
    'prefers-color-scheme': ['light', 'dark'],
    'any-hover': ['hover', 'none'],
    'any-pointer': ['none', 'coarse', 'fine'],
    pointer: ['none', 'coarse', 'fine'],
    hover: ['hover', 'none'],
    update: ['fast', 'slow'],
    scripting: ['none', 'initial-only', 'enabled'],
  };

  function collectMediaQueries() {
    const matches = {};
    for (const feature of Object.keys(MEDIA_FEATURES)) {
      for (const value of MEDIA_FEATURES[feature]) {
        const query = `(${feature}: ${value})`;
        matches[query] = matchMedia(query).matches;
      }
    }
    matches['(min-monochrome: 0)'] = matchMedia('(min-monochrome: 0)').matches;
    let monochrome = null;
    if (matches['(min-monochrome: 0)']) {
      monochrome = 101;
      for (let i = 0; i <= 100; ++i) {
        if (matchMedia(`(max-monochrome: ${i})`).matches) {
          monochrome = i;
          break;
        }
      }
    }
    return { matches, monochrome };
  }

  // ── render.canvas2d ────────────────────────────────────────────────────────────────────────────

  async function collectCanvas2d() {
    const variants = [];
    const hashes = [];
    // FingerprintJS getUnstableCanvasFingerprint: one canvas, winding test, text image (encoded
    // twice), then the geometry image on the same canvas.
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!(context && canvas.toDataURL)) return null;
    context.rect(0, 0, 10, 10);
    context.rect(2, 2, 6, 6);
    const winding = !context.isPointInPath(5, 5, 'evenodd');
    canvas.width = 240;
    canvas.height = 60;
    context.textBaseline = 'alphabetic';
    context.fillStyle = '#f60';
    context.fillRect(100, 1, 62, 20);
    context.fillStyle = '#069';
    context.font = '11pt "Times New Roman"';
    const printedText = `Cwm fjordbank gly ${String.fromCharCode(55357, 56835)}`;
    context.fillText(printedText, 2, 15);
    context.fillStyle = 'rgba(102, 204, 0, 0.2)';
    context.font = '18pt Arial';
    context.fillText(printedText, 4, 45);
    const text1 = canvas.toDataURL();
    const text2 = canvas.toDataURL();
    const textPng = await addBlob(dataUrlToBytes(text1), 'image/png');
    hashes.push(textPng);
    variants.push({ name: 'fpjs-text', width: 240, height: 60, pngSha256: textPng, winding, reencodeStable: text1 === text2 });
    canvas.width = 122;
    canvas.height = 110;
    context.globalCompositeOperation = 'multiply';
    for (const [color, x, y] of [['#f2f', 40, 40], ['#2ff', 80, 40], ['#ff2', 60, 80]]) {
      context.fillStyle = color;
      context.beginPath();
      context.arc(x, y, 40, 0, Math.PI * 2, true);
      context.closePath();
      context.fill();
    }
    context.fillStyle = '#f9c';
    context.arc(60, 60, 60, 0, Math.PI * 2, true);
    context.arc(60, 60, 20, 0, Math.PI * 2, true);
    context.fill('evenodd');
    const geometryPng = await addBlob(dataUrlToBytes(canvas.toDataURL()), 'image/png');
    hashes.push(geometryPng);
    variants.push({ name: 'fpjs-geometry', width: 122, height: 110, pngSha256: geometryPng, winding });

    // ThumbmarkJS generateCanvasImageData, three runs.
    for (let run = 0; run < 3; run++) {
      const c = document.createElement('canvas');
      const ctx = c.getContext('2d');
      c.width = 280;
      c.height = 20;
      const gradient = ctx.createLinearGradient(0, 0, c.width, c.height);
      gradient.addColorStop(0, 'red');
      gradient.addColorStop(1 / 6, 'orange');
      gradient.addColorStop(2 / 6, 'yellow');
      gradient.addColorStop(3 / 6, 'green');
      gradient.addColorStop(4 / 6, 'blue');
      gradient.addColorStop(5 / 6, 'indigo');
      gradient.addColorStop(1, 'violet');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, c.width, c.height);
      const randomText = 'Random Text WMwmil10Oo';
      ctx.font = '23.123px Arial';
      ctx.fillStyle = 'black';
      ctx.fillText(randomText, -5, 15);
      ctx.fillStyle = 'rgba(0, 0, 255, 0.5)';
      ctx.fillText(randomText, -3.3, 17.7);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo((c.width * 2) / 7, c.height);
      ctx.strokeStyle = 'white';
      ctx.lineWidth = 2;
      ctx.stroke();
      const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
      const hash = await addBlob(new Uint8Array(rgba.buffer.slice(0)), 'application/vnd.nunchi.rgba8');
      hashes.push(hash);
      variants.push({ name: 'thumbmark', run, width: 280, height: 20, rgbaSha256: hash });
    }

    // ClientJS getCanvasPrint.
    const cc = document.createElement('canvas');
    const cctx = cc.getContext('2d');
    const txt = 'ClientJS,org <canvas> 1.0';
    cctx.textBaseline = 'top';
    cctx.font = "14px 'Arial'";
    cctx.textBaseline = 'alphabetic';
    cctx.fillStyle = '#f60';
    cctx.fillRect(125, 1, 62, 20);
    cctx.fillStyle = '#069';
    cctx.fillText(txt, 2, 15);
    cctx.fillStyle = 'rgba(102, 204, 0, 0.7)';
    cctx.fillText(txt, 4, 17);
    const clientPng = await addBlob(dataUrlToBytes(cc.toDataURL()), 'image/png');
    hashes.push(clientPng);
    variants.push({ name: 'clientjs', width: cc.width, height: cc.height, pngSha256: clientPng });
    return { raw: { variants }, hashes };
  }

  // ── render.fonts ───────────────────────────────────────────────────────────────────────────────

  // FingerprintJS withIframe: an invisible iframe that exists while `action` runs.
  async function withIframe(action, initialHtml) {
    while (!document.body) await wait(50);
    const iframe = document.createElement('iframe');
    try {
      await new Promise((resolve, reject) => {
        let complete = false;
        iframe.onload = () => {
          complete = true;
          resolve();
        };
        iframe.onerror = (error) => {
          complete = true;
          reject(error);
        };
        const { style } = iframe;
        style.setProperty('display', 'block', 'important');
        style.position = 'absolute';
        style.top = '0';
        style.left = '0';
        style.visibility = 'hidden';
        if (initialHtml && 'srcdoc' in iframe) iframe.srcdoc = initialHtml;
        else iframe.src = 'about:blank';
        document.body.appendChild(iframe);
        const check = () => {
          if (complete) return;
          if (iframe.contentWindow && iframe.contentWindow.document && iframe.contentWindow.document.readyState === 'complete') {
            complete = true;
            resolve();
          } else setTimeout(check, 10);
        };
        check();
      });
      while (!(iframe.contentWindow && iframe.contentWindow.document && iframe.contentWindow.document.body)) await wait(50);
      return await action(iframe, iframe.contentWindow);
    } finally {
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
    }
  }

  const FPJS_FONTS = [
    'sans-serif-thin', 'ARNO PRO', 'Agency FB', 'Arabic Typesetting', 'Arial Unicode MS', 'AvantGarde Bk BT',
    'BankGothic Md BT', 'Batang', 'Bitstream Vera Sans Mono', 'Calibri', 'Century', 'Century Gothic', 'Clarendon',
    'EUROSTILE', 'Franklin Gothic', 'Futura Bk BT', 'Futura Md BT', 'GOTHAM', 'Gill Sans', 'HELV', 'Haettenschweiler',
    'Helvetica Neue', 'Humanst521 BT', 'Leelawadee', 'Letter Gothic', 'Levenim MT', 'Lucida Bright', 'Lucida Sans',
    'Menlo', 'MS Mincho', 'MS Outlook', 'MS Reference Specialty', 'MS UI Gothic', 'MT Extra', 'MYRIAD PRO', 'Marlett',
    'Meiryo UI', 'Microsoft Uighur', 'Minion Pro', 'Monotype Corsiva', 'PMingLiU', 'Pristina', 'SCRIPTINA',
    'Segoe UI Light', 'Serifa', 'SimHei', 'Small Fonts', 'Staccato222 BT', 'TRAJAN PRO', 'Univers CE 55 Medium',
    'Vrinda', 'ZWAdobeF',
  ];
  const BASE_FONTS = ['monospace', 'sans-serif', 'serif'];

  // FingerprintJS getFonts, recording the measurements instead of the verdict.
  function fpjsFontProbes() {
    return withIframe((_, { document: doc }) => {
      const holder = doc.body;
      holder.style.fontSize = '48px';
      const container = doc.createElement('div');
      container.style.setProperty('visibility', 'hidden', 'important');
      const createSpan = (fontFamily) => {
        const span = doc.createElement('span');
        const { style } = span;
        style.position = 'absolute';
        style.top = '0';
        style.left = '0';
        style.fontFamily = fontFamily;
        span.textContent = 'mmMwWLliI0O&1';
        container.appendChild(span);
        return span;
      };
      const baseSpans = BASE_FONTS.map(createSpan);
      const fontSpans = {};
      for (const font of FPJS_FONTS) fontSpans[font] = BASE_FONTS.map((base) => createSpan(`'${font}',${base}`));
      holder.appendChild(container);
      const baseline = {};
      BASE_FONTS.forEach((base, i) => {
        baseline[base] = [baseSpans[i].offsetWidth, baseSpans[i].offsetHeight];
      });
      const fonts = {};
      for (const font of FPJS_FONTS) fonts[font] = fontSpans[font].map((span) => [span.offsetWidth, span.offsetHeight]);
      return { method: 'fpjs-iframe-offset', baseline, fonts };
    });
  }

  // FingerprintJS getFontPreferences / withNaturalFonts, recording raw widths and the frame's DPR.
  function fpjsFontPreferences(engine) {
    const presets = {
      default: [],
      apple: [{ font: '-apple-system-body' }],
      serif: [{ fontFamily: 'serif' }],
      sans: [{ fontFamily: 'sans-serif' }],
      mono: [{ fontFamily: 'monospace' }],
      min: [{ fontSize: '1px' }],
      system: [{ fontFamily: 'system-ui' }],
    };
    return withIframe((_, iframeWindow) => {
      const iframeDocument = iframeWindow.document;
      const body = iframeDocument.body;
      const bodyStyle = body.style;
      bodyStyle.width = '4000px';
      bodyStyle.webkitTextSizeAdjust = bodyStyle.textSizeAdjust = 'none';
      let zoom = null;
      if (engine.chromium) zoom = `${1 / iframeWindow.devicePixelRatio}`;
      else if (engine.webkit) zoom = 'reset';
      if (zoom !== null) body.style.zoom = zoom;
      const lines = iframeDocument.createElement('div');
      lines.textContent = [...Array((4000 / 20) << 0)].map(() => 'word').join(' ');
      body.appendChild(lines);
      const elements = {};
      for (const key of Object.keys(presets)) {
        const [style = {}, text = 'mmMwWLliI0fiflO&1'] = presets[key];
        const element = iframeDocument.createElement('span');
        element.textContent = text;
        element.style.whiteSpace = 'nowrap';
        for (const name of Object.keys(style)) if (style[name] !== undefined) element.style[name] = style[name];
        elements[key] = element;
        body.append(iframeDocument.createElement('br'), element);
      }
      const widths = {};
      for (const key of Object.keys(presets)) widths[key] = js(elements[key].getBoundingClientRect().width);
      return { method: 'fpjs-natural-fonts', zoom, devicePixelRatio: iframeWindow.devicePixelRatio, widths };
    }, '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">');
  }

  const THUMBMARK_FONTS = [
    'Arial', 'Arial Black', 'Arial Narrow', 'Arial Rounded MT', 'Arimo', 'Archivo', 'Barlow', 'Bebas Neue', 'Bitter',
    'Bookman', 'Calibri', 'Cabin', 'Candara', 'Century', 'Century Gothic', 'Comic Sans MS', 'Constantia', 'Courier',
    'Courier New', 'Crimson Text', 'DM Mono', 'DM Sans', 'DM Serif Display', 'DM Serif Text', 'Dosis', 'Droid Sans',
    'Exo', 'Fira Code', 'Fira Sans', 'Franklin Gothic Medium', 'Garamond', 'Geneva', 'Georgia', 'Gill Sans', 'Helvetica',
    'Impact', 'Inconsolata', 'Indie Flower', 'Inter', 'Josefin Sans', 'Karla', 'Lato', 'Lexend', 'Lucida Bright',
    'Lucida Console', 'Lucida Sans Unicode', 'Manrope', 'Merriweather', 'Merriweather Sans', 'Montserrat', 'Myriad',
    'Noto Sans', 'Nunito', 'Nunito Sans', 'Open Sans', 'Optima', 'Orbitron', 'Oswald', 'Pacifico', 'Palatino',
    'Perpetua', 'PT Sans', 'PT Serif', 'Poppins', 'Prompt', 'Public Sans', 'Quicksand', 'Rajdhani', 'Recursive',
    'Roboto', 'Roboto Condensed', 'Rockwell', 'Rubik', 'Segoe Print', 'Segoe Script', 'Segoe UI', 'Sora',
    'Source Sans Pro', 'Space Mono', 'Tahoma', 'Taviraj', 'Times', 'Times New Roman', 'Titillium Web', 'Trebuchet MS',
    'Ubuntu', 'Varela Round', 'Verdana', 'Work Sans',
  ];

  // ThumbmarkJS getFontMetrics: canvas measureText in an ephemeral, not-awaited iframe.
  function thumbmarkFontProbes() {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('frameBorder', '0');
    const style = iframe.style;
    style.setProperty('position', 'fixed');
    style.setProperty('display', 'block', 'important');
    style.setProperty('visibility', 'visible');
    style.setProperty('border', '0');
    style.setProperty('opacity', '0');
    iframe.src = 'about:blank';
    document.body.appendChild(iframe);
    try {
      const doc = iframe.contentDocument || iframe.contentWindow.document;
      const ctx = doc.createElement('canvas').getContext('2d');
      if (!ctx) return null;
      const measure = (font) => {
        ctx.font = `72px ${font}`;
        return js(ctx.measureText('WwMmLli0Oo').width);
      };
      const baseline = {};
      for (const base of BASE_FONTS) baseline[base] = measure(base);
      const fonts = {};
      for (const font of THUMBMARK_FONTS) fonts[font] = measure(font);
      return { method: 'thumbmark-canvas-measure', baseline, fonts };
    } finally {
      setTimeout(() => document.body.removeChild(iframe), 0);
    }
  }

  const CLIENTJS_FONTS = [
    'Abadi MT Condensed Light', 'Adobe Fangsong Std', 'Adobe Hebrew', 'Adobe Ming Std', 'Agency FB', 'Aharoni', 'Andalus',
    'Angsana New', 'AngsanaUPC', 'Aparajita', 'Arab', 'Arabic Transparent', 'Arabic Typesetting', 'Arial Baltic',
    'Arial Black', 'Arial CE', 'Arial CYR', 'Arial Greek', 'Arial TUR', 'Arial', 'Batang', 'BatangChe', 'Bauhaus 93',
    'Bell MT', 'Bitstream Vera Serif', 'Bodoni MT', 'Bookman Old Style', 'Braggadocio', 'Broadway', 'Browallia New',
    'BrowalliaUPC', 'Calibri Light', 'Calibri', 'Californian FB', 'Cambria Math', 'Cambria', 'Candara', 'Castellar',
    'Casual', 'Centaur', 'Century Gothic', 'Chalkduster', 'Colonna MT', 'Comic Sans MS', 'Consolas', 'Constantia',
    'Copperplate Gothic Light', 'Corbel', 'Cordia New', 'CordiaUPC', 'Courier New Baltic', 'Courier New CE',
    'Courier New CYR', 'Courier New Greek', 'Courier New TUR', 'Courier New', 'DFKai-SB', 'DaunPenh', 'David',
    'DejaVu LGC Sans Mono', 'Desdemona', 'DilleniaUPC', 'DokChampa', 'Dotum', 'DotumChe', 'Ebrima', 'Engravers MT',
    'Eras Bold ITC', 'Estrangelo Edessa', 'EucrosiaUPC', 'Euphemia', 'Eurostile', 'FangSong', 'Forte', 'FrankRuehl',
    'Franklin Gothic Heavy', 'Franklin Gothic Medium', 'FreesiaUPC', 'French Script MT', 'Gabriola', 'Gautami', 'Georgia',
    'Gigi', 'Gisha', 'Goudy Old Style', 'Gulim', 'GulimChe', 'GungSeo', 'Gungsuh', 'GungsuhChe', 'Haettenschweiler',
    'Harrington', 'Hei S', 'HeiT', 'Heisei Kaku Gothic', 'Hiragino Sans GB', 'Impact', 'Informal Roman', 'IrisUPC',
    'Iskoola Pota', 'JasmineUPC', 'KacstOne', 'KaiTi', 'Kalinga', 'Kartika', 'Khmer UI', 'Kino MT', 'KodchiangUPC',
    'Kokila', 'Kozuka Gothic Pr6N', 'Lao UI', 'Latha', 'Leelawadee', 'Levenim MT', 'LilyUPC', 'Lohit Gujarati', 'Loma',
    'Lucida Bright', 'Lucida Console', 'Lucida Fax', 'Lucida Sans Unicode', 'MS Gothic', 'MS Mincho', 'MS PGothic',
    'MS PMincho', 'MS Reference Sans Serif', 'MS UI Gothic', 'MV Boli', 'Magneto', 'Malgun Gothic', 'Mangal', 'Marlett',
    'Matura MT Script Capitals', 'Meiryo UI', 'Meiryo', 'Menlo', 'Microsoft Himalaya', 'Microsoft JhengHei',
    'Microsoft New Tai Lue', 'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le', 'Microsoft Uighur',
    'Microsoft YaHei', 'Microsoft Yi Baiti', 'MingLiU', 'MingLiU-ExtB', 'MingLiU_HKSCS', 'MingLiU_HKSCS-ExtB',
    'Miriam Fixed', 'Miriam', 'Mongolian Baiti', 'MoolBoran', 'NSimSun', 'Narkisim', 'News Gothic MT', 'Niagara Solid',
    'Nyala', 'PMingLiU', 'PMingLiU-ExtB', 'Palace Script MT', 'Palatino Linotype', 'Papyrus', 'Perpetua',
    'Plantagenet Cherokee', 'Playbill', 'Prelude Bold', 'Prelude Condensed Bold', 'Prelude Condensed Medium',
    'Prelude Medium', 'PreludeCompressedWGL Black', 'PreludeCompressedWGL Bold', 'PreludeCompressedWGL Light',
    'PreludeCompressedWGL Medium', 'PreludeCondensedWGL Black', 'PreludeCondensedWGL Bold', 'PreludeCondensedWGL Light',
    'PreludeCondensedWGL Medium', 'PreludeWGL Black', 'PreludeWGL Bold', 'PreludeWGL Light', 'PreludeWGL Medium', 'Raavi',
    'Rachana', 'Rockwell', 'Rod', 'Sakkal Majalla', 'Sawasdee', 'Script MT Bold', 'Segoe Print', 'Segoe Script',
    'Segoe UI Light', 'Segoe UI Semibold', 'Segoe UI Symbol', 'Segoe UI', 'Shonar Bangla', 'Showcard Gothic', 'Shruti',
    'SimHei', 'SimSun', 'SimSun-ExtB', 'Simplified Arabic Fixed', 'Simplified Arabic', 'Snap ITC', 'Sylfaen', 'Symbol',
    'Tahoma', 'Times New Roman Baltic', 'Times New Roman CE', 'Times New Roman CYR', 'Times New Roman Greek',
    'Times New Roman TUR', 'Times New Roman', 'TlwgMono', 'Traditional Arabic', 'Trebuchet MS', 'Tunga',
    'Tw Cen MT Condensed Extra Bold', 'Ubuntu', 'Umpush', 'Univers', 'Utopia', 'Utsaah', 'Vani', 'Verdana', 'Vijaya',
    'Vladimir Script', 'Vrinda', 'Webdings', 'Wide Latin', 'Wingdings',
  ];

  // ClientJS fontdetect.js Detector: a span in the page's own body.
  function clientjsFontProbes() {
    const h = document.getElementsByTagName('body')[0];
    const s = document.createElement('span');
    s.style.fontSize = '72px';
    s.innerHTML = 'mmmmmmmmmmlli';
    const measure = (family) => {
      s.style.fontFamily = family;
      h.appendChild(s);
      const size = [s.offsetWidth, s.offsetHeight];
      h.removeChild(s);
      return size;
    };
    const baseline = {};
    for (const base of BASE_FONTS) baseline[base] = measure(base);
    const fonts = {};
    for (const font of CLIENTJS_FONTS) fonts[font] = BASE_FONTS.map((base) => measure(`${font},${base}`));
    return { method: 'clientjs-document-offset', baseline, fonts };
  }

  async function collectFonts(engine) {
    return {
      probeSets: {
        'fpjs-52': await fpjsFontProbes(),
        'thumbmark-90': thumbmarkFontProbes(),
        clientjs: clientjsFontProbes(),
      },
      preferences: { fpjs: await fpjsFontPreferences(engine) },
    };
  }

  // ── render.webgl-params ────────────────────────────────────────────────────────────────────────

  const FPJS_PARAMETER_CODES = [
    10752, 2849, 2884, 2885, 2886, 2928, 2929, 2930, 2931, 2932, 2960, 2961, 2962, 2963, 2964, 2965, 2966, 2967, 2968,
    2978, 3024, 3042, 3088, 3089, 3106, 3107, 32773, 32777, 32823, 32824, 32936, 32937, 32938, 32939, 32968, 32969,
    32970, 32971, 3317, 33170, 3333, 3379, 3386, 33901, 33902, 34016, 34024, 34076, 3408, 3410, 3411, 3412, 3413, 3414,
    3415, 34467, 34816, 34817, 34818, 34819, 34877, 34921, 34930, 35660, 35661, 35724, 35738, 35739, 36003, 36004, 36005,
    36347, 36348, 36349, 37440, 37441, 37443, 7936, 7937, 7938,
  ];
  const FPJS_EXTENSION_PARAMETER_CODES = [34047, 35723, 36063, 34852, 34853, 34854, 34229, 36392, 36795, 38449];
  const SHADER_TYPES = ['FRAGMENT_SHADER', 'VERTEX_SHADER'];
  const PRECISION_TYPES = ['LOW_FLOAT', 'MEDIUM_FLOAT', 'HIGH_FLOAT', 'LOW_INT', 'MEDIUM_INT', 'HIGH_INT'];
  const isConstantLike = (key) => typeof key === 'string' && !key.match(/[^A-Z0-9_x]/);

  function collectWebglParams(engine) {
    const canvas = document.createElement('canvas');
    let gl;
    let contextType = null;
    canvas.addEventListener('webglCreateContextError', () => (gl = undefined));
    for (const type of ['webgl', 'experimental-webgl']) {
      try {
        gl = canvas.getContext(type);
      } catch (error) {
        // continue
      }
      if (gl) {
        contextType = type;
        break;
      }
    }
    if (!gl) return { contextType: null };
    const raw = { contextType, getParameterIsFunction: typeof gl.getParameter === 'function' };
    if (!raw.getParameterIsFunction) return raw;
    // getWebGlBasics (FingerprintJS avoids the debug extension on Gecko).
    let debug = null;
    if (engine.gecko) raw.debugRendererInfo = 'skipped';
    else {
      debug = gl.getExtension('WEBGL_debug_renderer_info');
      raw.debugRendererInfo = debug ? 'available' : 'unavailable';
    }
    raw.version = js(gl.getParameter(gl.VERSION));
    raw.vendor = js(gl.getParameter(gl.VENDOR));
    raw.renderer = js(gl.getParameter(gl.RENDERER));
    raw.shadingLanguageVersion = js(gl.getParameter(gl.SHADING_LANGUAGE_VERSION));
    raw.unmaskedVendor = debug ? js(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : null;
    raw.unmaskedRenderer = debug ? js(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : null;
    // getWebGlExtensions.
    const extensions = gl.getSupportedExtensions();
    const attributes = gl.getContextAttributes();
    raw.contextAttributes = attributes ? Object.keys(attributes).map((k) => [k, js(attributes[k])]) : null;
    raw.constants = Object.keys(gl.__proto__).filter(isConstantLike).map((k) => [k, gl[k]]);
    raw.parameters = {};
    const valid = new Set(FPJS_PARAMETER_CODES);
    for (const [, code] of raw.constants) {
      if (valid.has(code) && !(String(code) in raw.parameters)) raw.parameters[String(code)] = js(gl.getParameter(code));
    }
    raw.extensions = extensions ? [...extensions] : null;
    raw.extensionConstants = {};
    const validExt = new Set(FPJS_EXTENSION_PARAMETER_CODES);
    for (const name of extensions || []) {
      if ((name === 'WEBGL_debug_renderer_info' && engine.gecko) || (name === 'WEBGL_polygon_mode' && (engine.chromium || engine.webkit))) {
        raw.extensionConstants[name] = 'skipped';
        continue;
      }
      const extension = gl.getExtension(name);
      if (!extension) {
        raw.extensionConstants[name] = null;
        continue;
      }
      raw.extensionConstants[name] = Object.keys(extension.__proto__).filter(isConstantLike).map((k) => {
        const code = extension[k];
        return validExt.has(code) ? [k, code, js(gl.getParameter(code))] : [k, code];
      });
    }
    raw.shaderPrecisions = {};
    for (const shaderType of SHADER_TYPES) {
      for (const precisionType of PRECISION_TYPES) {
        const format = gl.getShaderPrecisionFormat(gl[shaderType], gl[precisionType]);
        raw.shaderPrecisions[`${shaderType}.${precisionType}`] = format ? [format.rangeMin, format.rangeMax, format.precision] : null;
      }
    }
    return raw;
  }

  // ── render.webgl-image (ThumbmarkJS getWebGL scene) ────────────────────────────────────────────

  // As W2's SDK: skipped as unsupported without the WebGL interface; with it but no context,
  // contextType null and every run with the error and no image (review sdk-render-r3-1).
  async function collectWebglImage() {
    const W = 200;
    const H = 100;
    const SPOKES = 137;
    if (typeof WebGLRenderingContext !== 'function') return null;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const gl = canvas.getContext('webgl');
    if (!gl) {
      const error = { name: 'Error', message: 'WebGL is not available' };
      const runs = [0, 1, 2].map((run) => ({ name: 'thumbmark', run, width: W, height: H, rgbaSha256: null, error }));
      return { contextType: null, variants: runs };
    }
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(vs, `
    attribute vec2 position;
    void main() {
        gl_Position = vec4(position, 0.0, 1.0);
    }
`);
    gl.compileShader(vs);
    gl.shaderSource(fs, `
    precision mediump float;
    void main() {
        gl_FragColor = vec4(0.812, 0.195, 0.553, 0.921); // Set line color
    }
`);
    gl.compileShader(fs);
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    const vertices = new Float32Array(SPOKES * 4);
    const step = (2 * Math.PI) / SPOKES;
    for (let i = 0; i < SPOKES; i++) {
      const angle = i * step;
      vertices[i * 4] = 0;
      vertices[i * 4 + 1] = 0;
      vertices[i * 4 + 2] = Math.cos(angle) * (W / 2);
      vertices[i * 4 + 3] = Math.sin(angle) * (H / 2);
    }
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    const variants = [];
    const hashes = [];
    for (let run = 0; run < 3; run++) {
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const position = gl.getAttribLocation(program, 'position');
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.viewport(0, 0, W, H);
      gl.clearColor(0.0, 0.0, 0.0, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.LINES, 0, SPOKES * 2);
      const pixels = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.useProgram(null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.clearColor(0.0, 0.0, 0.0, 0.0);
      const hash = await addBlob(pixels, 'application/vnd.nunchi.rgba8');
      hashes.push(hash);
      variants.push({ name: 'thumbmark', run, width: W, height: H, rgbaSha256: hash });
    }
    return { raw: { contextType: 'webgl', variants }, hashes };
  }

  // ── audio ──────────────────────────────────────────────────────────────────────────────────────

  async function renderOffline(build) {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const context = new Ctx(1, 5000, 44100);
    const extra = build(context);
    const buffer = await new Promise((resolve, reject) => {
      context.oncomplete = (event) => resolve(event.renderedBuffer);
      try {
        const p = context.startRendering();
        if (p && p.catch) p.catch(reject);
      } catch (error) {
        reject(error);
      }
    });
    const samples = buffer.getChannelData(0);
    return { samples: new Float32Array(samples), sampleRate: buffer.sampleRate, length: buffer.length, extra };
  }

  async function collectAudioCompressor() {
    if (!(window.OfflineAudioContext || window.webkitOfflineAudioContext)) return null;
    // FingerprintJS getUnstableAudioFingerprint graph (= registry A1 params).
    let compressorNode;
    const { samples, sampleRate, length } = await renderOffline((context) => {
      const oscillator = context.createOscillator();
      oscillator.type = 'triangle';
      oscillator.frequency.value = 10000;
      const compressor = context.createDynamicsCompressor();
      compressor.threshold.value = -50;
      compressor.knee.value = 40;
      compressor.ratio.value = 12;
      compressor.attack.value = 0;
      compressor.release.value = 0.25;
      oscillator.connect(compressor);
      compressor.connect(context.destination);
      oscillator.start(0);
      compressorNode = compressor;
    });
    let sumAbs = 0;
    for (let i = 4500; i < samples.length; ++i) sumAbs += Math.abs(samples[i]);
    const pcmSha256 = await addBlob(new Uint8Array(samples.buffer), 'application/vnd.nunchi.pcm-f32le');
    const reduction = compressorNode.reduction;
    return {
      raw: { sumAbs, sampleRate, length, compressorReduction: typeof reduction === 'number' ? reduction : null, pcmSha256 },
      hashes: [pcmSha256],
    };
  }

  async function collectAudioVariants() {
    if (!(window.OfflineAudioContext || window.webkitOfflineAudioContext)) return null;
    // ThumbmarkJS createAudioFingerprint graph.
    let maxChannelCount;
    let channelCountMode;
    const { samples, sampleRate, length } = await renderOffline((context) => {
      const bufferSource = context.createBufferSource();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = 1000;
      const compressor = context.createDynamicsCompressor();
      compressor.threshold.value = -50;
      compressor.knee.value = 40;
      compressor.ratio.value = 12;
      compressor.attack.value = 0;
      compressor.release.value = 0.2;
      oscillator.connect(compressor);
      compressor.connect(context.destination);
      oscillator.start();
      maxChannelCount = context.destination.maxChannelCount;
      channelCountMode = bufferSource.channelCountMode;
    });
    let sumAbs = 0;
    for (let i = 0; i < samples.length; ++i) sumAbs += Math.abs(samples[i]);
    const pcmSha256 = await addBlob(new Uint8Array(samples.buffer), 'application/vnd.nunchi.pcm-f32le');
    return {
      raw: {
        variants: [{ name: 'thumbmark', sampleRate, length, sumAbs, pcmSha256, destinationMaxChannelCount: maxChannelCount, bufferSourceChannelCountMode: channelCountMode }],
      },
      hashes: [pcmSha256],
    };
  }

  async function collectAudioLive() {
    if (!window.AudioContext) return null;
    const context = new AudioContext();
    try {
      return {
        sampleRate: context.sampleRate,
        baseLatency: js(context.baseLatency),
        outputLatency: js(context.outputLatency),
        maxChannelCount: context.destination.maxChannelCount,
        initialState: context.state,
        sinkIdSupported: 'sinkId' in context,
      };
    } finally {
      await context.close();
    }
  }

  async function collectVoices() {
    const synth = window.speechSynthesis;
    if (!synth || typeof synth.getVoices !== 'function') return null;
    let voices = synth.getVoices();
    if (voices.length === 0) {
      // ThumbmarkJS getSpeech: wait for voiceschanged or 800 ms.
      voices = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(synth.getVoices()), 800);
        const onChange = () => {
          synth.removeEventListener('voiceschanged', onChange);
          clearTimeout(timer);
          resolve(synth.getVoices());
        };
        synth.addEventListener('voiceschanged', onChange);
      });
    }
    // No wait timing in the raw: A6 is repro emulator, and W2's SDK records {voices} only.
    return {
      voices: voices.map((v) => ({ voiceURI: v.voiceURI, name: v.name, lang: v.lang, localService: v.localService, default: v.default })),
    };
  }

  // ── media.sdp ──────────────────────────────────────────────────────────────────────────────────

  async function collectSdp() {
    const PC = window.RTCPeerConnection || window.webkitRTCPeerConnection || window.mozRTCPeerConnection;
    if (!PC) return null;
    // W2's SDK procedure: no iceCandidatePoolSize and the offer is never applied, so no ICE
    // gathering starts (no host ports, no mDNS announcements); the offer SDP is the same.
    const connection = new PC({ iceServers: [] });
    try {
      connection.createDataChannel('');
      const offer = await connection.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
      return { offers: [{ name: 'datachannel-av', sdp: offer.sdp || '' }] };
    } finally {
      connection.close();
    }
  }

  // ── engine.math ────────────────────────────────────────────────────────────────────────────────

  function collectMath() {
    const M = Math;
    const integrate = (f, a, b, n) => {
      const h = (b - a) / n;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const x = a + (i + 0.5) * h;
        sum += f(x);
      }
      return sum * h;
    };
    const fb = () => 0;
    const r = {
      // FingerprintJS getMathFingerprint (native, falling back to 0 when absent)
      'fpjs.acos': (M.acos || fb)(0.123124234234234242),
      'fpjs.acosh': (M.acosh || fb)(1e308),
      'fpjs.acoshPf': M.log(1e154 + M.sqrt(1e154 * 1e154 - 1)),
      'fpjs.asin': (M.asin || fb)(0.123124234234234242),
      'fpjs.asinh': (M.asinh || fb)(1),
      'fpjs.asinhPf': M.log(1 + M.sqrt(1 * 1 + 1)),
      'fpjs.atanh': (M.atanh || fb)(0.5),
      'fpjs.atanhPf': M.log((1 + 0.5) / (1 - 0.5)) / 2,
      'fpjs.atan': (M.atan || fb)(0.5),
      'fpjs.sin': (M.sin || fb)(-1e300),
      'fpjs.sinh': (M.sinh || fb)(1),
      'fpjs.sinhPf': M.exp(1) - 1 / M.exp(1) / 2,
      'fpjs.cos': (M.cos || fb)(10.000000000123),
      'fpjs.cosh': (M.cosh || fb)(1),
      'fpjs.coshPf': (M.exp(1) + 1 / M.exp(1)) / 2,
      'fpjs.tan': (M.tan || fb)(-1e300),
      'fpjs.tanh': (M.tanh || fb)(1),
      'fpjs.tanhPf': (M.exp(2 * 1) - 1) / (M.exp(2 * 1) + 1),
      'fpjs.exp': (M.exp || fb)(1),
      'fpjs.expm1': (M.expm1 || fb)(1),
      'fpjs.expm1Pf': M.exp(1) - 1,
      'fpjs.log1p': (M.log1p || fb)(10),
      'fpjs.log1pPf': M.log(1 + 10),
      'fpjs.powPI': M.pow(M.PI, -100),
      // ThumbmarkJS getMath
      'thumbmark.acos': M.acos(0.5),
      'thumbmark.asin': integrate(M.asin, -1, 1, 97),
      'thumbmark.cos': integrate(M.cos, 0, M.PI, 97),
      'thumbmark.largeCos': M.cos(1e20),
      'thumbmark.largeSin': M.sin(1e20),
      'thumbmark.largeTan': M.tan(1e20),
      'thumbmark.sin': integrate(M.sin, -M.PI, M.PI, 97),
      'thumbmark.tan': integrate(M.tan, 0, 2 * M.PI, 97),
    };
    const results = {};
    for (const key of Object.keys(r)) results[key] = js(r[key]);
    const f = new Float32Array(1);
    const u8 = new Uint8Array(f.buffer);
    f[0] = Infinity;
    f[0] = f[0] - f[0];
    return { results, nanSignByte: u8[3] };
  }

  // ── ext.adblock (FingerprintJS getBlockedSelectors) ───────────────────────────────────────────

  function parseSimpleCssSelector(selector) {
    const errorMessage = `Unexpected syntax '${selector}'`;
    const tagMatch = /^\s*([a-z-]*)(.*)$/i.exec(selector);
    const tag = tagMatch[1] || undefined;
    const attributes = {};
    const partsRegex = /([.:#][\w-]+|\[.+?\])/gi;
    const addAttribute = (name, value) => {
      attributes[name] = attributes[name] || [];
      attributes[name].push(value);
    };
    for (;;) {
      const match = partsRegex.exec(tagMatch[2]);
      if (!match) break;
      const part = match[0];
      switch (part[0]) {
        case '.':
          addAttribute('class', part.slice(1));
          break;
        case '#':
          addAttribute('id', part.slice(1));
          break;
        case '[': {
          const attributeMatch = /^\[([\w-]+)([~|^$*]?=("(.*?)"|([\w-]+)))?(\s+[is])?\]$/.exec(part);
          if (attributeMatch) addAttribute(attributeMatch[1], attributeMatch[4] ?? attributeMatch[5] ?? '');
          else throw new Error(errorMessage);
          break;
        }
        default:
          throw new Error(errorMessage);
      }
    }
    return [tag, attributes];
  }

  function addStyleString(style, source) {
    for (const property of source.split(';')) {
      const match = /^\s*([\w-]+)\s*:\s*(.+?)(\s*!([\w-]+))?\s*$/.exec(property);
      if (match) {
        const [, name, value, , priority] = match;
        style.setProperty(name, value, priority || '');
      }
    }
  }

  function selectorToElement(selector) {
    const [tag, attributes] = parseSimpleCssSelector(selector);
    const element = document.createElement(tag ?? 'div');
    for (const name of Object.keys(attributes)) {
      const value = attributes[name].join(' ');
      if (name === 'style') addStyleString(element.style, value);
      else element.setAttribute(name, value);
    }
    return element;
  }

  async function collectAdblock(fpjsFilters) {
    const selectors = [];
    for (const name of Object.keys(fpjsFilters)) {
      for (const entry of fpjsFilters[name]) selectors.push(typeof entry === 'string' ? entry : atob(entry.b64));
    }
    const forceShow = (element) => {
      element.style.setProperty('visibility', 'hidden', 'important');
      element.style.setProperty('display', 'block', 'important');
    };
    const root = document.createElement('div');
    const elements = new Array(selectors.length);
    forceShow(root);
    for (let i = 0; i < selectors.length; ++i) {
      const element = selectorToElement(selectors[i]);
      if (element.tagName === 'DIALOG') element.show();
      const holder = document.createElement('div');
      forceShow(holder);
      holder.appendChild(element);
      root.appendChild(holder);
      elements[i] = element;
    }
    while (!document.body) await wait(50);
    document.body.appendChild(root);
    const blocked = [];
    try {
      for (let i = 0; i < selectors.length; ++i) if (!elements[i].offsetParent) blocked.push(selectors[i]);
    } finally {
      root.parentNode.removeChild(root);
    }
    return { probeSet: 'fpjs-5.3.0-filters', blockedSelectors: blocked };
  }

  // ── driver ─────────────────────────────────────────────────────────────────────────────────────

  async function run(id, version, fn) {
    const started = performance.now();
    try {
      const value = await fn();
      if (value === null) return { skipped: { id, reason: 'unsupported' } };
      const raw = value && value.hashes ? value.raw : value;
      const hashes = value && value.hashes ? value.hashes : [];
      const result = { id, v: version, ctx: 'window', ok: true, err: null, ms: performance.now() - started, raw, runs: 1 };
      const refs = refsFor(hashes);
      if (refs.length) result.blobRefs = refs;
      return { result };
    } catch (error) {
      return { result: { id, v: 1, ctx: 'window', ok: false, err: errorOf(error), ms: performance.now() - started } };
    }
  }

  window.__nunchiCollect = async function collect(options) {
    const probes = collectProbes();
    const engine = fpjsEngine(probes);
    const privacy = collectPrivacyTraces();
    const tasks = [
      ['env.navigator', () => collectNavigator()],
      ['env.uach', () => collectUach()],
      ['env.hardware', () => collectHardware()],
      ['env.screen', () => collectScreen()],
      ['env.intl', () => collectIntl()],
      ['env.storage', () => collectStorage()],
      ['env.api-surface', () => ({ probes })],
      ['env.privacy-traces', () => privacy],
      ['env.auth-payment', () => collectAuthPayment(privacy.crossOriginAncestor)],
      ['css.media-queries', () => collectMediaQueries()],
      ['render.canvas2d', () => collectCanvas2d()],
      ['render.fonts', () => collectFonts(engine)],
      ['render.webgl-params', () => collectWebglParams(engine)],
      ['render.webgl-image', () => collectWebglImage()],
      ['audio.offline.compressor', () => collectAudioCompressor()],
      ['audio.offline.variants', () => collectAudioVariants()],
      ['audio.live.props', () => collectAudioLive()],
      ['audio.speech-voices', () => collectVoices()],
      ['media.sdp', () => collectSdp()],
      ['engine.math', () => collectMath()],
      ['ext.adblock', () => collectAdblock(options.fpjsFilters)],
    ];
    // Registry versions of the W9-contract §2 shapes (the adapters' RAW_VERSIONS); others are 1.
    const versions = {
      'env.navigator': 2,
      'env.uach': 2,
      'env.screen': 2,
      'render.canvas2d': 2,
      'render.fonts': 2,
      'audio.offline.compressor': 2,
      // 2: panner-equalpower replaced panner-hrtf; this harness renders only the thumbmark graph.
      'audio.offline.variants': 2,
    };
    const signals = [];
    const skipped = [];
    for (const [id, fn] of tasks) {
      const outcome = await run(id, versions[id] ?? 1, fn);
      if (outcome.result) signals.push(outcome.result);
      if (outcome.skipped) skipped.push(outcome.skipped);
    }
    return { signals, skipped, blobs, page: { origin: location.origin, path: location.pathname } };
  };
})();
