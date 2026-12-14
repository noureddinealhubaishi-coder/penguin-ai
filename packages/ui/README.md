# @penguin/ui

Shared UI foundation for the desktop and browser shells.

- `tokens.ts` is the source of truth for spacing, colour and typography values.
- `tokens.css` mirrors the colour tokens as CSS custom properties for light and dark themes.
- `primitives/` holds the three primitives used by the shell: `Button`, `Panel` and `AppBar`.
- `app-shell.tsx` is the one screen both apps render. It contains no fake controls.

Only the theme switch in the app bar is interactive. It writes the chosen theme to
`localStorage` and sets `data-theme` on the document root.
