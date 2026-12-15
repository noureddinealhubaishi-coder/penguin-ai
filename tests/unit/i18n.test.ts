// @vitest-environment jsdom
import {
  DEFAULT_LANGUAGE,
  LANGUAGES,
  LANGUAGE_STORAGE_KEY,
  applyLanguage,
  getDirection,
  isLanguage,
  readInitialLanguage,
  storeLanguage,
  translate,
  translations,
} from '@penguin/ui';
import { describe, expect, it } from 'vitest';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key) {
      return values.get(key) ?? null;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    removeItem(key) {
      values.delete(key);
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

describe('language and direction', () => {
  it('defaults to Arabic RTL and supports Arabic and English', () => {
    expect(LANGUAGES).toEqual(['ar', 'en']);
    expect(DEFAULT_LANGUAGE).toBe('ar');
    expect(getDirection('ar')).toBe('rtl');
    expect(getDirection('en')).toBe('ltr');
    expect(isLanguage('ar')).toBe(true);
    expect(isLanguage('en')).toBe(true);
    expect(isLanguage('fr')).toBe(false);
  });

  it('has the same translation keys in both languages', () => {
    expect(Object.keys(translations.ar).sort()).toEqual(Object.keys(translations.en).sort());
    for (const key of Object.keys(translations.en) as Array<keyof typeof translations.en>) {
      expect(translations.ar[key].length).toBeGreaterThan(0);
      expect(translations.en[key].length).toBeGreaterThan(0);
    }
    expect(translate('ar', 'send')).toBe('إرسال');
    expect(translate('en', 'send')).toBe('Send');
  });

  it('reads, stores and applies the language and direction', () => {
    const storage = memoryStorage();
    expect(readInitialLanguage(storage)).toBe('ar');
    storeLanguage('en', storage);
    expect(storage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en');
    expect(readInitialLanguage(storage)).toBe('en');

    const root = document.createElement('html');
    applyLanguage('en', root);
    expect(root.getAttribute('lang')).toBe('en');
    expect(root.getAttribute('dir')).toBe('ltr');
    applyLanguage('ar', root);
    expect(root.getAttribute('lang')).toBe('ar');
    expect(root.getAttribute('dir')).toBe('rtl');
  });
});
