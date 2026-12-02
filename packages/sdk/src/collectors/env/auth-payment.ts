import { invoke, settle } from '../../core/probe.js';
import { asBoolean, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/**
 * Raw WebAuthn and payment capabilities (registry: env.auth-payment, catalog B12). None of these
 * calls shows UI. URL-based payment methods are not probed: Chromium fetches their manifests from
 * third parties, which would be a foreign request.
 */
export interface AuthPaymentRaw {
  readonly publicKeyCredential: boolean;
  /** `isUserVerifyingPlatformAuthenticatorAvailable()`. */
  readonly platformAuthenticator: boolean | null;
  readonly conditionalMediation: boolean | null;
  /** `PublicKeyCredential.getClientCapabilities()` as returned. */
  readonly clientCapabilities: Record<string, unknown> | null;
  readonly paymentRequest: boolean;
  /** `ApplePaySession.canMakePayments()` (Safari). */
  readonly applePayCanMakePayments: boolean | null;
  readonly errors: Record<string, SignalError>;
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
    const applePay = readProp(scope, 'ApplePaySession');
    const errors: Record<string, SignalError> = {};
    const call = async (api: string, target: unknown, method: string): Promise<unknown> => {
      if (typeof readProp(target, method) !== 'function') return null;
      const result = await settle(
        Promise.resolve().then(() => invoke(target, method)),
        1000,
        api,
      );
      if (result.ok) return result.value;
      errors[api] = result.error;
      return null;
    };
    const [platform, conditional, capabilities, applePayResult] = await Promise.all([
      call(
        'isUserVerifyingPlatformAuthenticatorAvailable',
        credential,
        'isUserVerifyingPlatformAuthenticatorAvailable',
      ),
      call('isConditionalMediationAvailable', credential, 'isConditionalMediationAvailable'),
      call('getClientCapabilities', credential, 'getClientCapabilities'),
      call('ApplePaySession.canMakePayments', applePay, 'canMakePayments'),
    ]);
    return {
      publicKeyCredential: typeof credential === 'function',
      platformAuthenticator: asBoolean(platform),
      conditionalMediation: asBoolean(conditional),
      clientCapabilities:
        capabilities && typeof capabilities === 'object'
          ? { ...(capabilities as Record<string, unknown>) }
          : null,
      paymentRequest: typeof readProp(scope, 'PaymentRequest') === 'function',
      applePayCanMakePayments: asBoolean(applePayResult),
      errors,
    };
  },
};
