/** User settings, stored in `storage.local` under `settings`. */

export type NotifyLevel = 'off' | 'high' | 'all';

export interface Settings {
  /** System notifications: none, only high-severity findings, or every finding. */
  notifications: NotifyLevel;
  /**
   * Opt-in anonymous contribution to Radar. Always false in this version: there is no transport,
   * and the options page shows the switch as unavailable.
   */
  contribute: false;
}

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS: Settings = { notifications: 'high', contribute: false };

export function normalizeSettings(raw: unknown): Settings {
  const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const notifications =
    value.notifications === 'off' || value.notifications === 'all' || value.notifications === 'high'
      ? value.notifications
      : DEFAULT_SETTINGS.notifications;
  return { notifications, contribute: false };
}
