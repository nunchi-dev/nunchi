import { attempt, encodeJs, invoke, type JsValue, settle } from '../../core/probe.js';
import { asBoolean, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { crossOriginAncestor } from './frames.js';

/** Apple Pay as FingerprintJS reads it (W9 contract §2). */
export interface ApplePayRaw {
  readonly constructorIsFunction: boolean;
  readonly canMakePaymentsIsFunction: boolean;
  /** `!!ApplePaySession.canMakePayments()`, called only without a cross-origin ancestor. */
  readonly canMakePayments: boolean | null;
  readonly canMakePaymentsError: SignalError | null;
  /**
   * Highest v in 15..1 with `supportsVersion(v)`, 0 when none; evaluated on https: pages without
   * a cross-origin ancestor only.
   */
  readonly supportsVersionMax: number | null;
  readonly supportsVersionError: SignalError | null;
}

export interface WebauthnRaw {
  readonly publicKeyCredential: boolean;
  /** `isUserVerifyingPlatformAuthenticatorAvailable()`; `null` when missing or rejected. */
  readonly uvpaa: boolean | null;
  /** `getClientCapabilities()` as jsvalue; `null` when missing or rejected. */
  readonly clientCapabilities: JsValue;
}

/**
 * Raw WebAuthn and payment capabilities (registry: env.auth-payment, catalog B12). None of these
 * calls shows UI. URL-based payment methods are not probed: Chromium fetches their manifests from
 * third parties, which would be a foreign request.
 */
export interface AuthPaymentRaw {
  readonly applePay: ApplePayRaw;
  readonly webauthn: WebauthnRaw;
  /** `PublicKeyCredential.isConditionalMediationAvailable()`. */
  readonly conditionalMediation: boolean | null;
  readonly paymentRequest: boolean;
  /** Errors of the WebAuthn calls, by API. */
  readonly errors: Record<string, SignalError>;
}

function applePay(scope: object): ApplePayRaw {
  const session = readProp(scope, 'ApplePaySession');
  const out: {
    -readonly [K in keyof ApplePayRaw]: ApplePayRaw[K];
  } = {
    constructorIsFunction: typeof session === 'function',
    canMakePaymentsIsFunction: typeof readProp(session, 'canMakePayments') === 'function',
    canMakePayments: null,
    canMakePaymentsError: null,
    supportsVersionMax: null,
    supportsVersionError: null,
  };
  const protocol = readProp(readProp(scope, 'location'), 'protocol');
  const checksVersions = protocol === 'https:' && out.constructorIsFunction;
  if (!out.canMakePaymentsIsFunction && !checksVersions) return out;
  // WebKit checks the Payment permissions policy in canMakePayments() and supportsVersion() alike
  // and logs a console error when that check fails, as it does in a frame under a cross-origin
  // ancestor without allow="payment". FingerprintJS skips canMakePayments() there too.
  if (crossOriginAncestor(scope)) return out;
  if (out.canMakePaymentsIsFunction) {
    const result = attempt(() => !!invoke(session, 'canMakePayments'));
    if (result.ok) out.canMakePayments = result.value;
    else out.canMakePaymentsError = result.error;
  }
  if (checksVersions) {
    const result = attempt(() => {
      for (let version = 15; version > 0; version--) {
        if (invoke(session, 'supportsVersion', version)) return version;
      }
      return 0;
    });
    if (result.ok) out.supportsVersionMax = result.value;
    else out.supportsVersionError = result.error;
  }
  return out;
}

export const authPaymentCollector: Collector<AuthPaymentRaw> = {
  id: 'env.auth-payment',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true },
  timeoutMs: 1500,
  async collect({ env }) {
    const scope = env.global;
    const credential = readProp(scope, 'PublicKeyCredential');
    const errors: Record<string, SignalError> = {};
    const call = async (method: string): Promise<{ value: unknown } | null> => {
      if (typeof readProp(credential, method) !== 'function') return null;
      const result = await settle(
        Promise.resolve().then(() => invoke(credential, method)),
        1000,
        method,
      );
      if (result.ok) return { value: result.value };
      errors[method] = result.error;
      return null;
    };
    const [uvpaa, conditional, capabilities] = await Promise.all([
      call('isUserVerifyingPlatformAuthenticatorAvailable'),
      call('isConditionalMediationAvailable'),
      call('getClientCapabilities'),
    ]);
    return {
      applePay: applePay(scope),
      webauthn: {
        publicKeyCredential: typeof credential === 'function',
        uvpaa: uvpaa ? asBoolean(uvpaa.value) : null,
        clientCapabilities: capabilities ? encodeJs(capabilities.value) : null,
      },
      conditionalMediation: conditional ? asBoolean(conditional.value) : null,
      paymentRequest: typeof readProp(scope, 'PaymentRequest') === 'function',
      errors,
    };
  },
};
