import { ext } from '../api.ts';
import { localizeDocument, t } from '../i18n.ts';
import { normalizeSettings, SETTINGS_KEY, type Settings } from '../settings.ts';

async function main(): Promise<void> {
  localizeDocument(document);
  const stored = await ext.storage.local.get(SETTINGS_KEY);
  const settings = normalizeSettings(stored[SETTINGS_KEY]);
  const status = document.getElementById('status');

  for (const input of document.querySelectorAll<HTMLInputElement>('input[name="notifications"]')) {
    input.checked = input.value === settings.notifications;
    input.addEventListener('change', async () => {
      if (!input.checked) return;
      const next: Settings = normalizeSettings({ ...settings, notifications: input.value });
      settings.notifications = next.notifications;
      await ext.storage.local.set({ [SETTINGS_KEY]: next });
      if (status) status.textContent = t('options_saved');
    });
  }

  // Interface only: contribution has no transport in this version, so the switch stays off.
  const contribute = document.getElementById('contribute') as HTMLInputElement | null;
  if (contribute) {
    contribute.checked = false;
    contribute.disabled = true;
  }
}

void main();
