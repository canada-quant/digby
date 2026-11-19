# Assistants

An **assistant** bundles what you would otherwise repeat in every chat: standing instructions, a few
conversation starters, the documents it should know, and the tools it may use. Start a chat with it and
it is set up from the first message. You can keep an assistant to yourself, share it with people or
groups, or publish it to your workspace's gallery.

Open **Assistants** in the sidebar. The page has three tabs:

- **My assistants**: the ones you built (up to 50).
- **Shared with me**: assistants someone shared with you, or with a group you are in.
- **Gallery**: assistants published to your workspace. Search it, then **Start chat** or **Duplicate**.

## Building an assistant

Select **New assistant**. The builder has a live preview on the right that shows the new chat exactly as
people will first see it.

| Field | What it does | Limit |
|---|---|---|
| Avatar | An emoji shown on the card and in the chat header. | One emoji |
| Name | Shown on the card and in the chat. | 80 characters, one line |
| Description | One or two sentences on what it helps with. | 300 characters |
| Instructions | Standing instructions for every chat with it (role, focus, tone, format). | 8,000 characters |
| Conversation starters | Shown in a new chat; one click sends one. | 4 starters, 200 characters each |
| Knowledge | Documents from **your own** knowledge base. | 20 documents |
| Tools | All tools (the default), or only the groups you pick. | |
| Who can use it | Only me, people and groups I choose, or my workspace. | |
| Model | **Admins only.** See below. | |

Knowledge is a **reference** to documents you already have (in a project, or in **Files**), never a copy.
Delete a document and the assistant stops using it.

## Using an assistant

Select **Start chat** on any card. The new chat greets you with the assistant's avatar, name, description
and starters, and the chat header shows the assistant beside the title. From there it is a normal chat:
type anything, or pick a starter.

Every message in that chat uses the assistant **as it is now**. If its owner edits it, the next message
uses the new version. If it stops being shared with you, or it is deleted, the chat carries on as a normal
chat and keeps its history.

### What an assistant changes in a chat

**Instructions.** The assistant's instructions are added to the chat's standing instructions in this order:
the project's instructions (if the chat is in a project), then the assistant's, then your own instructions
for that chat. Your own chat instructions come last and win where the two conflict. An assistant's
instructions never override Digby's safety rules, your approval rules, or the platform's permission rules.

**Knowledge.** When the assistant has knowledge, document search in the chat covers **only** those
documents (they must still belong to the assistant's owner). Your own memory still applies as usual. If
the assistant has no knowledge, the chat searches your own knowledge base like any chat.

People you share an assistant with get answers that draw on its documents, but the assistant never lets
them list, open or download those documents. (If they can already open a document some other way, such as
a project you shared with them, that access is unchanged.) Only the owner sees which documents an
assistant uses; everyone else sees how many.

**Tools.** "Only the tools I pick" narrows the chat to those groups plus the basics every chat keeps
(documents, planning, asking you a question). It can only switch tools **off**:

- An assistant never adds a tool your Digby, your account or your role does not already allow.
- A tool it switched off is refused even if the model asks for it by name.
- Tools from your MCP servers, skills and plugins are not loaded at all when their group is off.
- Helpers that Digby brings in for research or checking inherit the same narrowing.
- Approval rules (Allow / Ask / Hand off) still apply to every tool that remains.

The groups are web search, browser and computer use, images and video, the code interpreter, memory and
knowledge base, chats and projects and schedules, each connector (Google Workspace, GitHub, Slack, Asana,
X, Xero, banking, iMessage, Discord, Microsoft 365), your MCP servers, skills and plugins.

**Model (admins only).** Choosing a model is admin-only everywhere in Digby, so only an admin sees or
sets an assistant's model. Everyone else's assistants use the instance's default Digby model, and the model
is never shown to non-admins, in the builder or in a shared assistant. A model is used only when all of
these hold; otherwise the chat quietly uses its normal model:

- The admin who set it is still an admin.
- The instance's model policy allows it. On a sovereign instance (`MODEL_PROFILE=sovereign`) a hosted
  model is never used, and `FRONTIER_SEATS_REFUSE=1` rules out frontier models.
- The chat has no model of its own (a chat's own model, which an admin picks in the composer, comes first).
- The chat is not in ghost mode. A ghost chat always uses the private ghost endpoint, or its normal
  lineup when none is set, and never the assistant's model.

## Sharing and the gallery

Select the share icon on one of your assistants:

- **People:** enter an email address. The person must already have an account.
- **Groups:** pick a group from your workspace (the groups your identity provider syncs with SCIM). You see
  every group in a workspace where you are an owner or admin, and the groups you belong to elsewhere.

Sharing a private assistant makes it **shared**. Switching it back to **Only me** hides it from everyone
again; the share list is kept, so switching back restores it.

**My workspace** publishes the assistant to the gallery of one workspace you belong to. Everyone who is an
active member of that workspace can find and use it. If a member is removed from the workspace, they lose
access. If the owner is removed, the assistant leaves that gallery.

People who can use an assistant can also **Duplicate** it into their own list. The copy is private, has no
model (that is an admin-only field), and has no knowledge unless you are duplicating your own assistant,
because knowledge points at the owner's documents.

## Who can do what

| | See and use | Edit, share, delete |
|---|---|---|
| The owner | Yes | Yes |
| An admin | Any assistant | Any assistant |
| Someone it is shared with (directly or through a group) | Yes, unless it is private | No |
| A member of the workspace it is published to | Yes (the gallery) | No |
| Anyone else | No (it reads as not found) | No |
| A Digby Kids account | Only when its parent or an admin shared it | Never |
| A guest (not signed in) | No | No |

Only the owner can change an assistant's knowledge, even when an admin edits it.

### Digby Kids

A child account can't create, share or duplicate assistants, and doesn't see the gallery. It sees
**Shared with me**: assistants its parent (or an admin) shared with it, and can start chats with them. In
a kid's chat only the assistant's instructions apply, and they sit **under** the Digby Kids safety rules
and the parent's guardrails: they can shape the topic and the style, but never relax a rule. Kids keep
their own model, web search and no other tools, and an assistant's knowledge doesn't reach a kid's chat.

## Limits

50 assistants per person (copies count), 80-character names, 300-character descriptions, 8,000 characters
of instructions, 4 starters, 20 knowledge documents and 100 shares per assistant.

## API

All routes are under `/api/crossmodel`, need a signed-in user, and are scoped to the assistants you may see.
An assistant you may not see answers `404`, exactly like one that does not exist.

| Method | Path | Kids | Description |
|---|---|---|---|
| GET | `/assistants` | Yes | Your assistants and the ones shared with you |
| GET | `/assistants/gallery?q=&offset=&limit=` | No | The workspace gallery, searchable, paginated (up to 48 a page) |
| GET | `/assistants/meta` | No | Builder data: limits, tool groups, your documents and workspaces; models for admins |
| GET | `/assistants/groups` | No | The groups you can share with |
| POST | `/assistants` | No | Create (`model` is admin-only: `403` otherwise) |
| GET | `/assistants/:id` | Yes | One assistant |
| PATCH | `/assistants/:id` | No | Edit (owner or admin; knowledge is owner-only) |
| DELETE | `/assistants/:id` | No | Delete (owner or admin); its chats continue as normal chats |
| POST | `/assistants/:id/duplicate` | No | Copy into your own assistants |
| GET | `/assistants/:id/shares` | No | Who it is shared with (owner or admin) |
| POST | `/assistants/:id/shares` | No | Share: `{ "email": "…" }` or `{ "groupId": "…" }` |
| DELETE | `/assistants/:id/shares/:shareId` | No | Stop sharing |
| POST | `/assistants/:id/chats` | Yes | Start a chat with it |

`GET /crossmodel/chats/:id` carries `assistant: { id, name, emoji, description, starters }` for a chat
started with an assistant you can still use, and `null` otherwise.
