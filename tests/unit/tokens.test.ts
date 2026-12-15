import { readFileSync } from 'node:fs';
import {
  THEME_NAMES,
  colorThemes,
  cssVariableName,
  darkColors,
  lightColors,
  spacing,
  typography,
} from '@penguin/ui';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../packages/ui/src/tokens.css', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../packages/ui/src/tokens.ts', import.meta.url), 'utf8');

describe('design tokens', () => {
  it('exports the expected spacing and typography keys', () => {
    expect(Object.keys(spacing)).toEqual(['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl']);
    expect(spacing.lg).toBe('1rem');
    expect(typography.fontSans).toContain('Segoe UI');
    expect(typography.fontMono).toContain('Cascadia');
    expect(typography.sizeBase).toBe('1rem');
  });

  it('defines the same colour keys for both themes', () => {
    expect(THEME_NAMES).toEqual(['light', 'dark']);
    expect(Object.keys(colorThemes)).toEqual(['light', 'dark']);
    expect(Object.keys(darkColors).sort()).toEqual(Object.keys(lightColors).sort());
    expect(darkColors.background).not.toBe(lightColors.background);
  });

  it('uses the black and white palette, not the old blue accent', () => {
    expect(lightColors.accent).toBe('#111111');
    expect(lightColors.accentText).toBe('#ffffff');
    expect(darkColors.accent).toBe('#f7f7f5');
    expect(darkColors.accentText).toBe('#0b0b0b');
    expect(source.toLowerCase()).not.toContain('#0b6bcb');
    expect(css.toLowerCase()).not.toContain('#0b6bcb');
    expect(css).toContain('--pg-accent: #111111;');
    expect(css).toContain('--pg-accent: #f7f7f5;');
  });

  it('maps colour tokens to CSS custom property names', () => {
    expect(cssVariableName('surfaceMuted')).toBe('--pg-surface-muted');
    expect(cssVariableName('text')).toBe('--pg-text');
  });

  it('mirrors every colour value in tokens.css', () => {
    for (const [token, value] of Object.entries(lightColors)) {
      expect(css).toContain(`${cssVariableName(token as keyof typeof lightColors)}: ${value};`);
    }
    for (const [token, value] of Object.entries(darkColors)) {
      expect(css).toContain(`${cssVariableName(token as keyof typeof darkColors)}: ${value};`);
    }
    expect(css).toContain("[data-theme='dark']");
  });

  it('mirrors spacing and typography values in tokens.css', () => {
    for (const [key, value] of Object.entries(spacing)) {
      expect(css).toContain(`--pg-space-${key}: ${value};`);
    }
    expect(css).toContain(`--pg-font-sans:`);
    expect(css).toContain(`--pg-font-mono:`);
    expect(css).toContain(`--pg-font-size-xs: ${typography.sizeXs};`);
    expect(css).toContain(`--pg-font-size-base: ${typography.sizeBase};`);
    expect(css).toContain(`--pg-font-weight-semibold: ${typography.weightSemibold};`);
    expect(css).toContain(`--pg-line-height-normal: ${typography.leadingNormal};`);
    expect(css).toContain('font-family: var(--pg-font-sans);');
  });
});
