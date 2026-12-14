# 0004 — Tailwind CSS 4 with Radix primitives

**Status:** accepted (S1)

## Decision

Style the shell with Tailwind CSS 4 and a small set of design tokens. Use Radix Separator in
`Panel`. Colour, spacing and typography tokens are CSS custom properties; `tokens.ts` is the
source of truth and `tokens.css` mirrors it for both themes.

## Why

- Tailwind removes a CSS file per component and keeps the shell small.
- Radix primitives provide accessible behaviour and keyboard handling for free.
- CSS variables make light and dark themes a single `data-theme` switch with no rebuild.
- All three are MIT licensed.

## Alternatives rejected

- **Radix Slot in `Button`:** the `asChild` path had no caller in S1, so it was removed with its
  dependency. Add it back when a real link or router control needs it.
- **CSS Modules or plain CSS:** workable, but more files and no consistent spacing scale.
- **A full component library (MUI, Chakra):** large surface, strong visual identity and extra
  dependencies for three primitives.
- **Radix Themes:** duplicates the token system the owner asked for.
