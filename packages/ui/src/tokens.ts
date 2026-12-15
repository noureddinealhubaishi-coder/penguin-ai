export const spacing = {
  '2xs': '0.125rem',
  xs: '0.25rem',
  sm: '0.5rem',
  md: '0.75rem',
  lg: '1rem',
  xl: '1.5rem',
  '2xl': '2rem',
  '3xl': '3rem',
} as const;

export const typography = {
  fontSans:
    '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
  fontMono: '"Cascadia Mono", "Cascadia Code", Consolas, "SFMono-Regular", Menlo, monospace',
  sizeXs: '0.75rem',
  sizeSm: '0.875rem',
  sizeBase: '1rem',
  sizeLg: '1.125rem',
  sizeXl: '1.375rem',
  size2xl: '1.75rem',
  weightRegular: '400',
  weightMedium: '500',
  weightSemibold: '600',
  leadingTight: '1.25',
  leadingNormal: '1.5',
} as const;

/** Light theme: near-white surfaces with black ink and a black accent. */
export const lightColors = {
  background: '#f7f7f5',
  surface: '#ffffff',
  surfaceMuted: '#f0f0ee',
  border: '#d8d8d4',
  text: '#0c0c0c',
  textMuted: '#5d5d5a',
  accent: '#111111',
  accentText: '#ffffff',
  danger: '#b42318',
  focus: '#111111',
} as const;

export type ColorToken = keyof typeof lightColors;

/** Dark theme: near-black surfaces with white ink and a white accent. */
export const darkColors: Record<ColorToken, string> = {
  background: '#0b0b0b',
  surface: '#151515',
  surfaceMuted: '#202020',
  border: '#333333',
  text: '#f7f7f5',
  textMuted: '#b3b3ae',
  accent: '#f7f7f5',
  accentText: '#0b0b0b',
  danger: '#ff7b72',
  focus: '#f7f7f5',
};

export const colorThemes = {
  light: lightColors,
  dark: darkColors,
} as const;

export type ThemeName = keyof typeof colorThemes;

export const THEME_NAMES = ['light', 'dark'] as const satisfies readonly ThemeName[];

export const CSS_VAR_PREFIX = '--pg';

/** Maps a camelCase colour token to its CSS custom property name, e.g. surfaceMuted -> --pg-surface-muted. */
export function cssVariableName(token: ColorToken): string {
  const kebab = token.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  return `${CSS_VAR_PREFIX}-${kebab}`;
}
