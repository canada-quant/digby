# Microsoft 365 (Outlook, Teams, OneDrive, SharePoint)

Digby can connect to a Microsoft work, school or personal account through
Microsoft Graph and work with:

- **Outlook mail**: search and read messages (attachments are listed), send,
  reply and save drafts.
- **Outlook calendar**: list and read events, create and update events.
- **Teams**: the teams and channels you have joined, recent chat messages,
  recent channel messages (needs an admin-consented permission, see below),
  and posting to a channel or a chat.
- **OneDrive and SharePoint**: search files and read them as text (Word, Excel,
  PowerPoint, PDF and plain-text files), list folders, and upload a text file
  to OneDrive.

The integration is **off until an administrator registers an app** in
Microsoft Entra ID and sets `MS_GRAPH_CLIENT_ID`. Until then no route acts, no
tool is offered to the agent, and nothing is fetched.

## Set it up (administrator)

### 1. Register an app in Microsoft Entra ID

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com) and go
   to **Identity → Applications → App registrations → New registration**.
2. **Name**: anything your users will recognise, for example "Digby".
3. **Supported account types**: pick the option that matches who should be
   able to connect, and set `MS_GRAPH_TENANT` to match:

   | Who may connect | Account type in Entra | `MS_GRAPH_TENANT` |
   | --- | --- | --- |
   | Only your organisation | Single tenant | your Directory (tenant) ID, or a verified domain |
   | Any organisation | Multitenant | `organizations` |
   | Any organisation and personal Microsoft accounts | Multitenant + personal | `common` (the default) |
   | Personal accounts only | Personal only | `consumers` |

   A single-tenant app used with `common` fails at sign-in (`tenant_not_allowed`).
   A malformed `MS_GRAPH_TENANT` turns the integration off rather than
   silently accepting every tenant.
4. **Redirect URI**: platform **Web**, value
   `<your public URL>/api/crossmodel/microsoft/callback`, for example
   `https://digby.example.com/api/crossmodel/microsoft/callback`. Digby derives
   the same value from `SELFHOST_PUBLIC_URL` / `FRONTEND_URL`; set
   `MS_GRAPH_REDIRECT_URI` only if the registered callback host differs.
   Account → Admin → Setup shows the exact URL to register.
5. From **Overview**, copy the **Application (client) ID** into
   `MS_GRAPH_CLIENT_ID` (and, for a single-tenant app, the **Directory (tenant)
   ID** into `MS_GRAPH_TENANT`).
6. **Certificates & secrets → New client secret**: copy the secret *value* into
   `MS_GRAPH_CLIENT_SECRET`. Note its expiry and rotate it before then: an
   expired secret makes every token refresh fail with `invalid_client`. Digby
   then pauses refreshes for six hours with a single log line, and users see
   "could not be refreshed" until the new secret is in place. Their connections
   are kept.

   A **public client** is possible too: leave `MS_GRAPH_CLIENT_SECRET` unset
   and register the redirect URI under the **Mobile and desktop applications**
   platform instead of Web. PKCE protects the authorization code either way. A
   confidential client (Web + secret) is recommended for a server.

### 2. Add the Microsoft Graph permissions

Under **API permissions → Add a permission → Microsoft Graph → Delegated
permissions**, add the permissions for the features you will offer. Digby asks
each user only for the permissions of the features they connect (least
privilege), so you can leave a whole feature out.

| Feature | Delegated permissions | Why |
| --- | --- | --- |
| Always | `offline_access`, `User.Read` | A refresh token, and the account's name and email for display |
| Outlook mail | `Mail.ReadWrite`, `Mail.Send` | Search, read and draft mail; send and reply |
| Outlook calendar | `Calendars.ReadWrite` | List, read, create and update events |
| Teams | `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Send`, `Chat.ReadWrite` | List joined teams and channels, post to a channel, read and send chat messages |
| OneDrive and SharePoint | `Files.ReadWrite.All`, `Sites.Read.All` | Search and read files across OneDrive and SharePoint sites; upload to OneDrive |
| Teams channel reads (optional) | `ChannelMessage.Read.All` | Read recent channel messages. Always needs admin consent. |

**Turning features off for the whole instance**: set `MS_GRAPH_FEATURES` to a
comma list of the groups you allow (`mail`, `calendar`, `teams`, `files`).
When it is unset, all four are allowed. Tools for a disallowed group are not
offered to the agent, and their permissions are never requested.

**Reading Teams channel messages**: `ChannelMessage.Read.All` always needs
tenant-admin consent, so Digby does not request it by default. Add it to the
app's permissions, grant admin consent, then set
`MS_GRAPH_EXTRA_SCOPES=ChannelMessage.Read.All`. Without it,
`teams_channel_messages` tells the user what is missing. Chat messages work
without it.

### 3. Admin consent

Many organisations stop users from consenting to third-party apps. When a user
then tries to connect, Microsoft refuses and Digby shows "Your organization
requires an administrator to approve Digby for Microsoft 365"
(`reason=admin_consent_required`). To approve the app for everyone in the
tenant, either:

- in the app registration, open **API permissions → Grant admin consent for
  <your organisation>**, or
- open `https://login.microsoftonline.com/<tenant-id>/adminconsent?client_id=<MS_GRAPH_CLIENT_ID>`
  as a Global Administrator, Application Administrator or Cloud Application
  Administrator.

Users can still turn individual features off for their own connection.

### 4. Configure Digby

| Variable | Required | Meaning |
| --- | --- | --- |
| `MS_GRAPH_CLIENT_ID` | yes (turns the integration on) | Application (client) ID |
| `MS_GRAPH_CLIENT_SECRET` | no | Client secret value; unset means a public client |
| `MS_GRAPH_TENANT` | no | `common` (default), `organizations`, `consumers`, a tenant ID or a verified domain |
| `MS_GRAPH_REDIRECT_URI` | no | Override for the derived callback URL |
| `MS_GRAPH_FEATURES` | no | Comma list of allowed feature groups (default: all) |
| `MS_GRAPH_EXTRA_SCOPES` | no | Admin-consented extras; only `ChannelMessage.Read.All` is recognised |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | yes | Encrypts the stored tokens (the same key Google, Xero and Plaid use; `openssl rand -hex 32`) |

The backend refuses to start when `MS_GRAPH_CLIENT_ID` is set without a valid
`GOOGLE_TOKEN_ENCRYPTION_KEY`. Restart the backend and worker after changing
these values. The self-host compose files pass them through.

## Connect (users)

**Account → Integrations → Microsoft 365 → Connect Microsoft 365.** Sign in,
review the permissions Microsoft shows, and accept. The card then shows the
connected account, the permissions granted, and one switch per feature:

- **Switching a feature off** stops Digby from using it at once. Nothing is
  asked of Microsoft.
- **Switching a feature on** works immediately if its permissions were granted.
  If not, Digby sends you back to Microsoft to grant just that feature.
- **A feature your administrator turned off** shows as disabled.

**Disconnect** deletes the tokens Digby stored. Microsoft has no way for one
app to revoke its own sign-in without signing you out everywhere. To remove
Digby from your Microsoft account as well, open
[myapps.microsoft.com](https://myapps.microsoft.com) for a work or school
account, or [account.live.com/consent/Manage](https://account.live.com/consent/Manage)
for a personal account.

One Microsoft account can be connected per Digby user.

## What Digby will and will not do

- **Reads** run whenever a question touches your Microsoft data. Chat
  prefetches your newest Outlook mail, the next seven days of your calendar,
  or your recent Teams chats when a message obviously asks for them.
- **Sending mail, replying, and posting to Teams** happen only on a turn where
  you asked for that send in chat. Scheduled and automatic runs never send:
  they save an Outlook draft or put the text in their answer instead.
- **Drafts, calendar changes and OneDrive uploads** are edits in your own
  account and may run from scheduled runs too, like the Google equivalents.
- **Approval rules** (Account → Approvals) apply to every Microsoft write:

  | Tool | Approval category |
  | --- | --- |
  | `outlook_send_mail`, `outlook_reply` | Sending email |
  | `outlook_create_draft`, `onedrive_upload_file` | Documents and files |
  | `outlook_create_event`, `outlook_update_event` | Calendar changes |
  | `teams_post_channel_message` | Posting to channels and public feeds (content check first) |
  | `teams_send_chat_message` | Direct messages |

  With a **hand off** rule, Digby prepares the action and gives you a link: an
  Outlook compose link for email (work or school accounts, plus a `mailto:`
  fallback), a pre-filled Outlook calendar event, or the text to paste into
  Teams.
- **Digby Kids** child accounts cannot connect Microsoft 365.

## Security notes

- Sign-in uses the Microsoft identity platform v2.0 authorization code flow
  with PKCE (S256). The code verifier never leaves the server, and the `state`
  is random, single use, and expires after 10 minutes.
- Access and refresh tokens are stored encrypted (AES-256-GCM, via
  `google/crypto.ts`). Microsoft rotates refresh tokens, and Digby stores each
  new one. A refresh that fails with `invalid_grant` deletes the connection,
  and the user reconnects.
- Graph calls retry on HTTP 429 and 503 and honour `Retry-After`, with a
  bounded number of attempts and total wait. Paging stops at fixed caps, and a
  capped list says so. Links in responses are followed only to
  `https://graph.microsoft.com`. Files are downloaded from the address Graph
  redirects to, without the bearer token.

## Sovereign and air-gapped instances

Microsoft 365 is a cloud service. Mail, calendar, Teams and file content are
fetched from Microsoft's cloud, and actions are sent to it.

- **`MODEL_PROFILE=sovereign`** does not block Graph. The egress guard refuses
  only hosted **model** APIs. `graph.microsoft.com`,
  `login.microsoftonline.com` and SharePoint hosts are ordinary external
  services, treated exactly like the Google Workspace connector. Azure-hosted
  model endpoints (`*.openai.azure.com`, `*.cognitiveservices.azure.com`) are
  still refused. The guard is defence in depth inside the Node processes. The
  hard boundary is network egress control.
- If data must not leave your infrastructure, leave `MS_GRAPH_CLIENT_ID`
  unset, or block those hosts at the network layer.
- **Air-gapped** deployments cannot reach Microsoft at all. Leave the
  integration unset.
- **National clouds** (Microsoft 365 GCC High, DoD, and the 21Vianet-operated
  cloud in China) use different endpoints and are not supported in this
  version. GCC (moderate) uses the commercial endpoints.

## Troubleshooting

| What the user sees (`reason=`) | Cause | Fix |
| --- | --- | --- |
| "requires an administrator to approve" (`admin_consent_required`) | The tenant blocks user consent | Grant admin consent (step 3) |
| "not allowed by this instance's app registration" (`tenant_not_allowed`) | Account type does not match the app registration or `MS_GRAPH_TENANT` | Align the supported account types with `MS_GRAPH_TENANT` |
| "rejected this instance's app registration" (`app_misconfigured`, `invalid_scope`) | Wrong client id or secret, redirect URI not registered, or a permission missing from the app | Recheck steps 1 and 2 |
| "did not grant offline access" (`no_refresh_token`) | `offline_access` was declined | Connect again and accept every permission |
| "took too long or was already used" (`invalid_state`, `code_expired`) | The sign-in page was left open, or replayed | Connect again |
| "not set up on this instance" (`not_configured`) | `MS_GRAPH_CLIENT_ID` unset, malformed `MS_GRAPH_TENANT`, or (`reason=encryption_key`) no `GOOGLE_TOKEN_ENCRYPTION_KEY` | Set the variables and restart |
| Tools answer "could not be refreshed" for everyone | The client secret expired (`invalid_client`) | Create a new secret and update `MS_GRAPH_CLIENT_SECRET` |
| A tool answers "was not granted …" | The user connected without that feature | The user switches the feature on in Account → Integrations |

## Limits in this version

- One Microsoft account per Digby user.
- Attachments are listed with their name, type and size, but not downloaded.
- OneDrive uploads are text content of up to 4 MB. File reads stop at 15 MB
  and return up to 60,000 characters of text.
- The integration is built against the documented Microsoft Graph v1.0 API
  and tested against recorded responses. It has not yet been verified against
  a live tenant.
