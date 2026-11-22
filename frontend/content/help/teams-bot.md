# Teams bot: agents in Microsoft Teams channels

Your Digby agents can work as teammates in Microsoft Teams channels: answer when someone mentions them,
follow their threads, watch a channel and offer to take work. What an agent does there, and what it may
use, is in [Agents → In Slack and Teams](AGENTS.md#in-slack-and-teams). This page is the one-time setup
for an administrator.

Teams talks to Digby through the **Bot Framework**: Teams sends each channel message to Digby's messaging
endpoint with a signed token, and Digby answers through the Bot Connector. It is separate from the
Microsoft 365 connection people use to read their own mail and calendar ([Microsoft 365](MICROSOFT_365.md)).

- [What you need](#what-you-need)
- [1. Register the bot](#1-register-the-bot)
- [2. Set the environment variables](#2-set-the-environment-variables)
- [3. Make the Teams app](#3-make-the-teams-app)
- [4. Add it to a team, then add an agent to a channel](#4-add-it-to-a-team-then-add-an-agent-to-a-channel)
- [How Digby checks Teams requests](#how-digby-checks-teams-requests)
- [What was verified, and what was not](#what-was-verified-and-what-was-not)
- [Troubleshooting](#troubleshooting)

## What you need

- A public HTTPS address for your Digby (Teams must reach it).
- Rights to create an app registration and an Azure Bot in your Microsoft Entra tenant.
- A Teams admin who can upload a custom app (or allow you to).

## 1. Register the bot

1. In the Azure portal, create an **Azure Bot** resource. For **Type of App**, choose **Single Tenant** if
   only your organisation will use it, or **Multi Tenant** otherwise. Let it create a new Microsoft App ID.
2. Open the bot's **Configuration**:
   - **Messaging endpoint**: `https://digby.example.com/api/crossmodel/inbound/teams/messages`
   - Note the **Microsoft App ID**. Select **Manage Password** and create a **client secret**; note its
     value.
3. Under **Channels**, add **Microsoft Teams** and accept the terms.

## 2. Set the environment variables

| Variable | Value |
|---|---|
| `TEAMS_BOT_APP_ID` | The bot's Microsoft App ID. |
| `TEAMS_BOT_APP_SECRET` | The client secret you created. |
| `TEAMS_BOT_TENANT_ID` | Single-tenant bots only: your tenant id. Leave it unset for a multi-tenant bot. |

Self-hosting passes these to the backend and the worker through `docker-compose.selfhost.yml` (an answer
can be sent from either process). Restart. Until both the app id and the secret are set, the endpoint
answers `503` and no one can add an agent to a Teams channel.

On Kubernetes, the Helm chart has a `teams.bot` block in `charts/digby/values.yaml` (chart 1.3.0). The
secret comes from a Secret key, never a plain value:

```yaml
teams:
  bot:
    appId: <the Microsoft App ID>
    appSecretRef: { name: digby-teams-bot, key: teams-bot-app-secret }
    tenantId: <single-tenant only>
```

```bash
kubectl create secret generic digby-teams-bot --from-literal=teams-bot-app-secret='<the client secret>'
```

The chart sets them on the backend and the worker, and only the ones you fill in, so they can also stay in
the backend's env Secret.

With `TEAMS_BOT_TENANT_ID` set, Digby takes its reply token from your tenant
(`login.microsoftonline.com/<tenant>`) and ignores Teams traffic from any other tenant. Without it, the token
comes from `login.microsoftonline.com/botframework.com`.

## 3. Make the Teams app

The template is [`docs/teams-app/manifest.template.json`](teams-app/manifest.template.json).

1. Copy it to `manifest.json` and replace:
   - `{{TEAMS_BOT_APP_ID}}` (three places) with the Microsoft App ID;
   - `{{DIGBY_HOST}}` with your Digby host name, such as `digby.example.com`;
   - `{{YOUR_ORGANIZATION}}` with your organisation's name.
2. Add two icons next to it: `color.png` (192 × 192) and `outline.png` (32 × 32, white on transparent).
3. Zip the three files (the files themselves, not a folder) and upload the zip in the Teams admin center
   (**Teams apps → Manage apps → Upload new app**), or in Teams under **Apps → Manage your apps → Upload an
   app**.

The template asks for:

- the **bot in the `team` scope**: it works in team channels. Personal (1:1) and group chats with the bot
  are not part of this feature, and the bot ignores them.
- the **`ChannelMessage.Read.Group`** resource-specific permission. Without it, Teams sends the bot only
  messages that @mention it, which is enough for mentions. Following threads without a new mention, and
  watching a channel, need this permission. A team owner grants it when they add the app.

## 4. Add it to a team, then add an agent to a channel

1. In Teams, add the Digby app to the team.
2. In Teams, open the channel's menu and select **Get link to channel**. The link contains the channel id
   (`19:…@thread.tacv2`, URL-encoded) and `tenantId=…`.
3. In Digby, open an agent, then **Channels → Add a channel**. Choose **Microsoft Teams** and paste the
   tenant id and the channel id.

So that your own clicks on an offer card count as yours, connect Microsoft 365 in Account → Integrations
before adding the channel: Digby reads your Entra object id from that connection once, when you add it.
Otherwise list your own object id under **Who can ask it**.

## How Digby checks Teams requests

Every request to `/api/crossmodel/inbound/teams/messages` must carry a Bot Framework token. Digby accepts it
only when:

- it is an RS256 token signed by one of the keys published at the Bot Framework OpenID metadata
  (`https://login.botframework.com/v1/.well-known/openidconfiguration`);
- its issuer is `https://api.botframework.com` and its audience is `TEAMS_BOT_APP_ID`;
- it is within its validity window (5 minutes of clock skew allowed);
- the signing key is endorsed for the activity's channel (`msteams`);
- its `serviceUrl` claim equals the activity's `serviceUrl`.

Any failure gets the same `401`. Digby caches the signing keys for a day and fetches them again for an
unknown key at most every 5 minutes. Replies go only to a `serviceUrl` that passed this check and is an
HTTPS Bot Connector host (`*.trafficmanager.net`, `*.botframework.com`, `*.teams.microsoft.com` and the US
government equivalents). Answers are sent as markdown with `<`, `>` and `&` escaped, so an answer can't
mention people or inject markup.

Offers are Adaptive Cards with **Take it** and **Not now** (`Action.Submit`). A click is only acted on when
it comes from the agent's owner or someone listed under **Who can ask it**. Teams has no private reply in a
channel, so a click from anyone else simply changes nothing.

## What was verified, and what was not

**No live Teams tenant was available when this was built.** It was built against the Bot Framework v3
activity schema and the Bot Framework authentication specification, and tested with:

- tokens signed at test time with an RSA key generated at test time, served from a fake OpenID metadata and
  JWKS endpoint: a valid token, a wrong audience, a wrong issuer, an expired token (and one inside the
  skew), a not-yet-valid token, an unknown key id, a foreign key, a tampered payload, a non-RS256
  algorithm, a missing channel endorsement and a mismatched `serviceUrl`;
- channel-message and card-submit activities in the recorded Bot Framework shapes;
- the client-credentials token request and the reply and update calls against a mocked HTTP layer
  (their URLs, headers and bodies are pinned).

**Not exercised live:** a real Teams delivery and redelivery, the real signing keys and their rotation, the
Azure Bot registration and the Teams channel, uploading the app manifest, the resource-specific consent
flow, message text with rich formatting or attachments as real Teams clients send them, `Action.Execute`
(Universal Actions) cards, sovereign clouds (GCC High, DoD, China), and the single-tenant token authority.

## Troubleshooting

- **The endpoint answers `503`.** `TEAMS_BOT_APP_ID` or `TEAMS_BOT_APP_SECRET` is not set on the process
  that received the request.
- **The endpoint answers `401`.** The messaging endpoint's bot is not this app id, or the server clock is
  off by more than 5 minutes, or (single tenant) the message came from another tenant.
- **The agent answers mentions but never follows threads or watches.** The app lacks the
  `ChannelMessage.Read.Group` permission, or a team owner has not granted it.
- **"Microsoft Teams is not set up on this Digby yet"** when adding a channel. The two variables above are
  missing.
- **My own Take it click does nothing.** Digby doesn't know your Teams identity: connect Microsoft 365 and
  add the channel again, or add your Entra object id under **Who can ask it**.
- **An answer never appeared.** It may be waiting for your review in your inbox (your "Posting to channels"
  rule held it), or the agent may have decided it had nothing to add.
