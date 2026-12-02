/** Deployment settings for the dashboard; no host is hard-coded. */
export interface DashboardConfig {
  /** Base URL of the statistics API; empty means synthetic sample data. */
  readonly apiBase: string;
  readonly sourceUrl: string;
}

export const DEFAULT_SOURCE_URL = 'https://github.com/nunchi-dev/nunchi';

export function readConfig(env: {
  readonly NUNCHI_REPORT_API_BASE?: string;
  readonly NUNCHI_REPORT_SOURCE_URL?: string;
}): DashboardConfig {
  return {
    apiBase: (env.NUNCHI_REPORT_API_BASE ?? '').trim().replace(/\/+$/, ''),
    sourceUrl: env.NUNCHI_REPORT_SOURCE_URL?.trim() || DEFAULT_SOURCE_URL,
  };
}
