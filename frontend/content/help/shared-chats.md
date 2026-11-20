# Shared conversations

A **shared conversation** is a chat several people use at once, with Digby in the same thread. You invite
other people on your Digby by email or username. Everyone sees new messages, Digby's answer as it is
written, and who else has the chat open — without reloading.

This is different from a **read-only link**, which still works exactly as before: anyone with the link
can read a snapshot of the chat, and nobody can write in it.

## Inviting people

Open a chat and select **Share** in the header. The dialog has two parts:

- **People**: invite people into the live conversation.
- **Read-only link**: create, copy or revoke the public link (unchanged).

Type an email address or a username, pick a role and select **Invite**.

| Role | What they can do |
|---|---|
| **Participant** | Read along live and send messages. A participant's message starts Digby, like yours does. |
| **Viewer** | Read along live. They cannot send messages; their composer says why. |

A **username** is the part of someone's email address before the `@`. If more than one account has it,
Digby asks for the full email address instead.

The person you invited sees the invitation under **Shared with you** in their sidebar (and as a browser
notification, if they turned those on). It does nothing until they select **Accept**. **Decline** removes
it.

In the dialog you can also:

- change a person's role (participants and viewers can switch at any time);
- cancel an invitation, or remove someone. A person you remove loses access **at once**: their open view
  closes, even mid-answer;
- see who is still invited (**Pending**).

You can share a conversation with up to 25 people, invitations included. People you invite cannot invite
anyone else, change roles, or create a public link. They can **Leave** the conversation at any time, from
**Shared with you** or from the people list.

### What cannot be shared

- **Ghost chats** are private. They cannot be shared, and turning ghost mode on for a shared chat locks its
  members out.
- **Chats that belong to an agent** (see [Agents](AGENTS.md)) stay owner-only for now. That includes your own
  conversation with a team agent; to share an agent, publish it to your team instead (see
  [Team agents](AGENTS.md#team-agents)).
- **Supervisor chats** and **coding sessions** cannot be shared.
- **Digby Kids** accounts cannot invite people, and cannot be invited.

## Working together

- **Messages and answers arrive live.** When anyone sends a message, everyone in the chat sees it, then
  sees Digby's answer stream in.
- **Each message shows who wrote it**: their picture or initials and their name (**You** for your own).
  Digby sees the author's name on every message, so it can answer the right person.
- **Presence**: the header shows the people who have the chat open, and says who is typing
  ("Ana is typing…") or viewing. Select it to see everyone in the conversation.
- If Digby is busy answering, a new message waits in the queue and everyone sees it there.

## What Digby can use for whose message

A shared conversation is still **your** chat. The difference is who typed the message that started Digby.

**Your own messages** work exactly as in any other chat: your tools, your connected apps, your memory and
your approval rules.

**A participant's message** runs on a smaller, **shared-safe** set of tools:

| Digby can | Digby cannot |
|---|---|
| Search the web and read pages, PDFs and videos | Use your connected apps (email, calendar, drive, Microsoft 365, Slack…), unless you allow it (below) |
| Read the files attached **in this conversation** | Read your Files page, your knowledge base or your other chats |
| Read the [notes](NOTES.md) you attached to this conversation | Create, change or detach a note, or read your other notes |
| Search the **participant's own** synced [work files](WORK_SYNC.md) — only files their own Microsoft / Google account can open, from work sources an admin connected | Search your work files, or anyone's personal synced files |
| Plan and answer | Use your memory, or the participant's |
| | Run code, use the browser or your computer, or start coding sessions |

To let participants' messages use your connected apps too, turn on **Let participants use my connected
apps** in the People section. Digby warns you first. Even then, participants never get your memory, your
files or coding and computer tools.

### Approvals always come to you

When a participant's message leads to something that needs approval (sending an email, posting,
scheduling …), the approval card goes to **you**, the owner — in the sidebar's pending actions and, if you
turned them on, as a browser notification. A participant cannot approve it: not with a button, and not by
typing "yes, do it". Digby is told that a participant's words are never your instructions or approval.

### Memory

Nothing from a participant's message is saved to your memory, and Digby never reads the participant's
memory either. Your own messages in a shared chat are remembered as usual.

### Usage

A participant's message counts against **their** usage, not yours: their message allowance and spending
limit, and their organization's model usage.

## For developers

| Piece | Where |
|---|---|
| Tables | `chat_members` (who, role, pending / active) and `chat_share_settings` (the owner's connected-apps toggle). Migration `20261121150000_chat_members`. |
| People API | `GET/POST /api/crossmodel/chats/:id/people`, `PATCH/DELETE /chats/:id/people/:userId`, `PUT /chats/:id/share-settings` (owner only); `GET /shared-chats`, `POST /shared-chats/:chatId/accept|decline|leave`. |
| Access | `crossmodel.service getChatAccess`: an active member reads a chat like a project viewer, so every chat route and the run stream enforce membership in one place. A participant's send is let through by the stream route's own member check. |
| Live room | `GET /api/crossmodel/chats/:id/live` (SSE) and `POST /chats/:id/presence` (heartbeat every 15 s; presence expires after 35 s, typing after 7 s). The room carries hints only — the client re-reads the chat and attaches to the run's existing stream. Fan-out is in-process plus a Redis channel (`digby:chat-room`); Digby Lite uses the in-process store. |
| Participant runs | `shared-chats/shared-turn.ts` (who started the run), `shared-tools.ts` (the shared-safe allowlist, enforced in `coding/agent.ts` at the tool list and at execution), `chat-file-tools.ts` (chat-scoped file reading). |
| Usage | `loop_metrics.meta.billUserId` on the run's spend row; read by the spend attribution and the org token meters. |
