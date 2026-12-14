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

export const lightColors = {
  background: '#f4f6f8',
  surface: '#ffffff',
  surfaceMuted: '#eef1f4',
  border: '#d5dbe1',
  text: '#101820',
  textMuted: '#5a6773',
  accent: '#0b6bcb',
  accentText: '#ffffff',
  danger: '#b3261e',
  focus: '#0b6bcb',
} as const;

export type ColorToken = keyof typeof lightColors;

export const darkColors: Record<ColorToken, string> = {
  background: '#0b1218',
  surface: '#121c25',
  surfaceMuted: '#182430',
  border: '#26323d',
  text: '#e6edf3',
  textMuted: '#93a1ad',
  accent: '#4aa3ff',
  accentText: '#06121c',
  danger: '#ff6b6b',
  focus: '#4aa3ff',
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
