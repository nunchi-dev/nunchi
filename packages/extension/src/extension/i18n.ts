import { ext } from './api.ts';

export type Translate = (key: string, substitutions?: (string | number)[]) => string;

/** Localized message from `_locales`, or the key itself when it is missing. */
export const t: Translate = (key, substitutions) => {
  const message = ext.i18n.getMessage(key, substitutions?.map(String));
  return message === '' ? key : message;
};

/** Fills `data-i18n` (text) and `data-i18n-title` (tooltip) attributes in a page. */
export function localizeDocument(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n ?? '');
  }
  for (const element of root.querySelectorAll<HTMLElement>('[data-i18n-title]')) {
    element.title = t(element.dataset.i18nTitle ?? '');
  }
  document.documentElement.lang = ext.i18n.getUILanguage();
}
