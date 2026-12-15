# @penguin/ui

Shared UI for the desktop and browser shells.

- `tokens.ts` and `tokens.css` define the black and white light/dark design tokens.
- `primitives/` holds `Button`, `Panel` and `AppBar`.
- `host-client.ts` is the typed client for `http://127.0.0.1:8787`. It sends the local auth token
  only in the `Authorization` header, parses SSE events, supports cancel and never retries.
- `i18n.ts` holds Arabic and English messages, RTL/LTR direction and the default Arabic choice.
- `screens/chat-screen.tsx` has the session list, messages, explicit send, loading, error and
  cancel states. It does not stream word by word.
- `screens/provider-settings.tsx` chooses the provider and model and saves or deletes the API key
  through the local host. The key is stored only in the OS keychain, is cleared from the input
  after save and never triggers a provider validation call.
- `app-shell.tsx` holds language, theme and screen navigation and asks for the local token in
  memory when no host client is injected. It never stores the token in browser storage.

Only `localStorage` is used for the chosen theme and language. Provider keys and the local auth
token are not stored in browser storage.
