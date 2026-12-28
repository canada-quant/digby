# @digby/api

Typed Digby API client — pure TypeScript, zero React, injectable `fetch`, shared by mobile (`apps/mobile`) and headless clients.

## Design

- **Injectable transport** — the constructor takes a `fetch` (or defaults to the global). Mobile injects `expo/fetch`; tests inject a stub.
- **Bearer auth, 15-min access token** — set at construction (`accessToken`) or via `setAccessToken`; every call sends `Authorization: Bearer <token>`.
- **401 → single-flight refresh → one retry** — concurrent 401s share a single refresh round-trip (the promise itself is the guard). A 401 that survives the retry fires `onSessionExpired`.
- **Refresh token transport is host-owned** — the backend accepts `req.cookies.refreshToken || req.body?.refreshToken` (`auth.controller.ts`), so mobile persists the refresh token in `expo-secure-store` and supplies `getRefreshToken`; web hosts rely on `credentials: 'include'`.
- **Full SSE streaming included (`streaming.ts`)** — supports Bearer-authenticated SSE streaming, reconnect/re-attach, stop, and escalation (`Dig deeper`).

## Modules (`src/`)

| Module | Coverage |
|---|---|
| `client.ts` · `types.ts` · `index.ts` | Core `DigbyApiClient` transport, single-flight token refresh, error classes, shared types, barrel exports |
| `endpoints.ts` | Auth (`login`, `register`, `refresh`, `me`, `logout`), chat CRUD, messages, attachments, uploads |
| `streaming.ts` | SSE stream parsing, live chat turn streaming, re-attach, stop, and Dig deeper escalation |
| `chat-actions.ts` | Chat rename, archive, pin, share links, message actions, feedback |
| `home.ts` · `home-panels.ts` | Personalized Home feed, starter prompts, daily briefing news, Today calendar card, weather |
| `voice.ts` | Speech-to-text transcription, Read aloud TTS, hands-free voice session helpers |
| `workspace.ts` | Workspace drawer data, files, canvas artifacts, fleet-hidden session filters (`getFleetHidden`) |
| `projects.ts` | Project folders, instructions, knowledge-base documents, sharing |
| `templates.ts` · `notes.ts` | Reusable chat templates / prompts and standalone Notes CRUD |
| `agents.ts` | Named/background agents, activity feed, findings, handoff, pause/resume, widget summary |
| `task-board.ts` · `inbox.ts` | Task board items, staged confirmation approvals (biometric-gated), owner questions |
| `ambient-watch.ts` · `client-browser.ts` | Ambient inbox/calendar watch controls and client-side browser-action bridge |
| `push.ts` · `account.ts` · `reports.ts` | Push device registration & per-agent notification prefs, account/preferences/deletion, content reports |

## Usage

```ts
import { DigbyApiClient, fetchAuth, fetchChats } from '@digby/api';

const api = new DigbyApiClient({
  baseUrl: 'https://digby.ai',
  getRefreshToken: () => secureStoreRead('digby.refreshToken'),
  onAccessToken: (t) => (accessTokenInMemory = t),
});
const auth = fetchAuth(api);
const chats = fetchChats(api);

await auth.login({ email, password });
const list = await chats.list({ page: 1, limit: 20 });
```

## Typecheck & tests

```bash
cd packages/api && npx tsc --noEmit
```
