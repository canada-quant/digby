# Approvals: when Digby acts, asks, or hands it to you

Some things Digby does reach outside the chat: an email, a Slack post, a
calendar invite, a schedule, a message to another of your chats. For each
kind of action you choose what happens. You set this in **Account →
Approvals**.

## The three choices

- **Allow**: no confirm card when you ask for it in chat. The message you
  typed is the go-ahead.
- **Ask**: Digby stages a confirm card first. Nothing happens until you click
  **Confirm** on the card, in the sidebar or on the Management page, or say so
  in your next message.
- **Hand off**: Digby prepares it and you do the last step yourself. For an
  email you get the draft and a link that opens it in your mail app. For an X
  post you get a link that opens X with the text filled in. For a calendar
  event you get a link that opens a pre-filled Google Calendar event. For a
  Slack or Discord message you get the text to copy. Digby does not send,
  post or create anything.

Every category starts on **Default**, which is how Digby behaved before
Approvals existed. The line under each category says what the default does.
Pick Default again to remove your rule.

## The categories

| Category | Default |
| --- | --- |
| Sending email (Gmail, Outlook, Digby's own address) | Sends when you ask in chat. Scheduled runs never send from your Gmail or Outlook; they draft instead. |
| Direct messages (iMessage, Slack DMs, Discord DMs, Teams chats) | Sends when you ask in chat. Scheduled runs never send. |
| Posting to channels and public feeds (Slack channels, Discord channels, Teams channels, X) | Posts when you ask in chat, after a content check. Scheduled runs never post. |
| Calendar changes (Google Calendar, Outlook) | Creates or changes the event when you ask, and in scheduled runs. |
| Documents and files (Google files, Gmail and Outlook drafts, OneDrive uploads, Digby editing your [notes](NOTES.md)) | Writes when you ask, and in scheduled runs. |
| Tasks (Asana) | Creates or updates the task when you ask, and in scheduled runs. |
| Messages to your other chats | Asks with a confirm card, except a chat's own sessions and chats you granted autonomy. |
| Schedules | Runs at once for this chat when you ask; anything else asks. |
| Coding sessions | Starts at once when you ask in chat; a scheduled run asks. |
| Signing in with saved logins (the browser reusing a login you saved for a site) | Asks with a card before each sign-in, unless you chose "Always for this site". Scheduled and automatic runs always ask. |
| Your MCP servers | Follows the session's permission mode: Auto runs them, Ask asks you, Plan blocks them. |
| Plugin tools (tools from plugins your admin installed that change data) | Follows the session's permission mode. Scheduled and automatic runs are not offered them. Plugin tools that only read are not affected. |
| Phone calls (calls Digby places from your Digby number, see [Phone calls and texts](TELEPHONY.md)) | Asks with a card before every call. A first call to a number is never automatic. |
| Text messages (texts Digby sends, and replies to people who text your Digby number) | Asks with a card before every new text. A first text to a number is never automatic. Replies to someone who texted your Digby number are sent unless your rule says Ask. |
| Sharing publicly | Always asks. |
| Access and account security | Always asks. |
| Deleting data | Always asks, even in Auto mode. |
| Payments and purchases | Follows the session's permission mode. |

Flows from the automation bridge (your own n8n or Node-RED,
[AUTOMATION_BRIDGE.md](AUTOMATION_BRIDGE.md)) count as **Your MCP servers**,
unless the flow says `[read-only]` in its description.

When Digby uses your computer or the browser for an app with no connector
([CONNECTORS.md](CONNECTORS.md)), approval cards cannot see the clicks. So
before it sends, posts, pays, deletes, shares or changes access that way, it
asks you in chat first. It names the categories you set to Ask or Hand off.

## What a rule can never do

Rules make Digby more careful, or skip a card you would always click. They
never go further than that:

- **Digby always asks before payments, deleting data, sharing publicly and
  changing access or security.** These categories do not offer Allow, and no
  setting can add it.
- **Allow covers only your own turns.** A scheduled run, a hook, or a message
  from another chat keeps the default. Ask and Hand off apply to every run,
  scheduled ones included. The one exception is **Signing in with saved
  logins**: an unattended run never signs in with a saved login unless you set
  that category to Allow, so Allow there also covers scheduled and automatic
  runs. "Always for this site" never reaches them.
- **Your admin's policy wins.** An admin can require at least Ask (or Hand
  off) for a category, or turn Allow off for the whole instance. The
  Approvals tab shows it when they have.
- **A coding session's Ask and Plan modes still apply.** Allow does not skip
  an approval the session's permission mode asks for.
- **A first call or text to a number is never automatic.** Even with an Allow
  rule for Phone calls or Text messages, Digby asks before contacting a number
  you have never successfully called or texted. Emergency, N11, premium and
  short numbers are refused outright, and calls and texts only go out in the
  daytime hours (see [Phone calls and texts](TELEPHONY.md#calling-and-texting-someone-for-you)).
- **Kid accounts** have no Approvals tab, and rules never apply to them.

## Signing in with saved logins

When Digby's browser meets a sign-in page for a site you saved a login for
(see [the browser agent](BROWSER_AGENT.md)), this category decides first:

- **Default**: the "Sign in to example.com as j•••@…?" card, unless you chose
  "Always for this site" for that login on one of your own turns.
- **Ask**: the card every time, even for a site you chose "Always for this
  site" for. The card says which rule asked and does not offer "Always".
- **Hand off**: Digby never types a saved login. It offers you the browser
  (**Take over** on the live view) so you sign in yourself, and waits.
- **Allow**: Digby signs in with the saved login without a card, on your turns
  and in scheduled runs.

The password is never shown to Digby's model in any of these. Allow is offered
but is not the default. An admin who wants a card every time sets a floor for
`saved_logins`.

## Your own rules

Below the categories you can write rules in plain words, such as:

- "Show me drafts before sending"
- "Never post to #general without asking"
- "Ask before emailing anyone outside acme.com"

Pick **Ask** or **Hand off** for each rule. Digby checks every action against
your rules. It understands common patterns on its own: the kind of action
(sending, posting, scheduling…), a channel such as #general, an email address,
or "outside" a domain. Under each rule the tab says how Digby reads it. A rule
it can't read that way goes to Digby's judge model, which decides whether it
applies to the action. If the judge can't answer, or the chat is in ghost
mode, Digby treats the rule as applying and asks.

A custom rule can only make Digby more careful. A rule that asks for less,
such as "don't ask me before creating docs", never applies. The tab marks it.
To relax something, use the category controls.

## The content check before public posts

Before Digby posts to a Slack channel, a Discord channel or X, it checks the
text. It looks for anything that looks like a password or API key, a payment
card number, a social security number, a bank account number or a phone
number, and it asks a short review model whether the post is appropriate to
publish. If the check finds anything, Digby stages a confirm card that lists
the findings, even if you chose Allow. In a ghost-mode chat only the pattern
check runs, because ghost content never goes to a second model.

## Confirm cards say why

When one of your rules, your admin's policy or the content check made Digby
ask, the confirm card says so, for example "Your rule: Sending email → Ask".
The card links back to Account → Approvals so you can change the rule.

## For developers

The API is `GET`/`POST /api/crossmodel/action-rules` and
`GET`/`PATCH`/`DELETE /api/crossmodel/action-rules/:id`, scoped to the signed-in
user (child accounts get 403). An instance admin sets the instance policy as
the system setting `action_rules_policy`, a JSON value such as
`{"allowRules": false, "floors": {"email_send": "ask"}}`, through
`PUT /api/crossmodel/admin/settings/action_rules_policy`. A change takes effect
within a minute. Unknown categories and values other than `ask` or `handoff`
in `floors` are ignored, so a typo never loosens anything.
