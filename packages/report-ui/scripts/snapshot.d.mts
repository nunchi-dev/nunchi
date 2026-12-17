// Types of snapshot.mjs for the tests.
import type { StatsSnapshot } from '../src/data/source.js';

export const DEFAULT_MAX_ANOMALIES: number;
export function takeSnapshot(options: {
  adminUrl: string;
  token?: string;
  anomalies?: boolean;
  maxAnomalies?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}): Promise<StatsSnapshot>;
export function writeSnapshot(path: string, snapshot: StatsSnapshot): void;
export function summary(snapshot: StatsSnapshot): string;
export function snapshotEnv(mode?: string): Promise<Record<string, string>>;
export function snapshotOptions(
  args: string[],
  env?: Record<string, string | undefined>,
): {
  out: string | undefined;
  options: {
    adminUrl: string;
    token: string | undefined;
    anomalies: boolean;
    maxAnomalies: number;
  };
};
