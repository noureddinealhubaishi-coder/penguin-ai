import { THEME_NAMES, type ThemeName } from './tokens.js';

export const THEME_STORAGE_KEY = 'penguin.theme';

function isThemeName(value: unknown): value is ThemeName {
  return typeof value === 'string' && (THEME_NAMES as readonly string[]).includes(value);
}

function resolveInitialTheme(storedValue: string | null, prefersDark: boolean): ThemeName {
  if (isThemeName(storedValue)) {
    return storedValue;
  }
  return prefersDark ? 'dark' : 'light';
}

export function readInitialTheme(storage: Storage | undefined): ThemeName {
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  let storedValue: string | null;
  try {
    storedValue = storage?.getItem(THEME_STORAGE_KEY) ?? null;
  } catch {
    storedValue = null;
  }
  return resolveInitialTheme(storedValue, prefersDark);
}

export function applyTheme(theme: ThemeName, root: HTMLElement): void {
  root.setAttribute('data-theme', theme);
}

export function storeTheme(theme: ThemeName, storage: Storage | undefined): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage can be blocked. The in-memory theme still applies for this window.
  }
}
