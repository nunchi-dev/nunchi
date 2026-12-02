import { isPersonaId, type PersonaId } from './mock/personas.js';

/** Deployment settings. The public domain is not decided yet, so nothing here is hard-coded to one. */
export interface DemoConfig {
  /** Origin for share links and Open Graph URLs; empty means the page's own origin. */
  readonly publicOrigin: string;
  /** Base URL of the Nunchi server API; empty means the sample data source. */
  readonly apiBase: string;
  /** Where the server code can be read. */
  readonly sourceUrl: string;
  /** Sample browser shown when no API is configured. */
  readonly samplePersona: PersonaId;
}

export interface ConfigEnv {
  readonly NUNCHI_DEMO_PUBLIC_ORIGIN?: string;
  readonly NUNCHI_DEMO_API_BASE?: string;
  readonly NUNCHI_DEMO_SOURCE_URL?: string;
  readonly NUNCHI_DEMO_SAMPLE_PERSONA?: string;
}

export const DEFAULT_SOURCE_URL = 'https://github.com/nunchi-dev/nunchi/tree/main/server';

function trimOrigin(value: string | undefined): string {
  const trimmed = (value ?? '').trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  const url = new URL(trimmed);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`NUNCHI_DEMO_PUBLIC_ORIGIN must be an http(s) origin, got ${trimmed}`);
  }
  return url.origin;
}

export function readConfig(env: ConfigEnv): DemoConfig {
  const persona = env.NUNCHI_DEMO_SAMPLE_PERSONA?.trim() ?? '';
  return {
    publicOrigin: trimOrigin(env.NUNCHI_DEMO_PUBLIC_ORIGIN),
    apiBase: (env.NUNCHI_DEMO_API_BASE ?? '').trim().replace(/\/+$/, ''),
    sourceUrl: env.NUNCHI_DEMO_SOURCE_URL?.trim() || DEFAULT_SOURCE_URL,
    samplePersona: isPersonaId(persona) ? persona : 'windows-chrome',
  };
}

/** The origin to put in share links: the configured one, else the page's. */
export function shareOrigin(config: DemoConfig, pageOrigin: string): string {
  return config.publicOrigin || pageOrigin;
}
