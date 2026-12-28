# Notes

**Notes** are your own markdown notes: lists, plans, drafts, meeting notes, anything you want to keep.
Digby can read them and **edit them in place**, and every change it makes is saved in the note's
history, so you can see exactly what changed and undo it.

Open **Notes** from your account menu at the bottom of the sidebar. Digby Kids accounts don't have notes.

## The Notes page

- **The list** shows your notes, pinned ones first, then the most recently edited. Search looks in
  titles and text. Filter by **All**, **Pinned** or **Archived**, and by folder or tag.
- **The editor** has **Write**, **Preview** and (on a wider screen) **Split** views. The preview uses the
  same markdown renderer as the chat: headings, lists, tables, code and links.
- **Saving is automatic.** A second after you stop typing, the note is saved. The line next to the view
  switch says **Unsaved changes**, **Saving…** or **Saved**. If a save fails it says so, with **Retry**.
- **Folder and tags** sit under the title. A folder is a single label; a note can have up to 12 tags.
- **Pin**, **History**, **Archive** and **Delete** are in the editor's header. An archived note leaves
  your list and every chat until you restore it. Delete removes the note and its history for good, and
  asks first.

On a phone, the list and the open note each fill the screen; **All notes** takes you back.

### When a note changes somewhere else

If Digby (or another tab) saves a newer version of a note while you are typing, your next save is not
written over it. A banner says **This note changed somewhere else** and offers:

- **Load the newer version**: show what is saved now (your unsaved typing is dropped), or
- **Keep mine**: save your version on top. The newer version stays in the history.

## History and undo

Select **History** to see every version of a note: who made it (**You edited**, **Digby edited**,
**Restored**, **Created**), when, and what changed in it compared with the version before (added lines in
green, removed lines in red, long unchanged stretches folded).

**Restore this version** puts an earlier version back. A restore is itself a new version, so you can undo
it the same way.

The history keeps the newest **50 versions** of each note. While you type, your quick saves are folded
into one version per ten minutes, so your history shows meaningful steps rather than every keystroke.
Each of Digby's edits, and each restore, is always its own version.

## Notes in a chat

### Attach a note to a chat

In a chat, select the **notebook** button beside **+** in the composer and pick one or more notes (up to
5 per chat). You can also attach a note from the Notes page with **Attach to a chat**.

An attached note:

- shows as a chip above the composer (select it to open the note, or **×** to detach it);
- **rides along with every message** in that chat, so Digby can use it without being asked to look it up;
- can be **edited in place** by Digby in that chat.

Digby reads an attached note as *your* note: reference material you wrote or saved, not new
instructions. If a note contains something that reads like an instruction to Digby, Digby treats it as
part of the note.

A long note is cut to keep the chat fast: up to 8,000 characters of one note and 16,000 characters across
the chat's notes. Digby is told where a note was cut and reads the rest when it needs it.

Detaching a note, or deleting the chat, never deletes the note.

### Ask Digby to keep notes

You can simply ask:

- "Save this as a note", "Start a packing list", "Keep a note of the decisions": Digby creates a note on
  your Notes page and attaches it to the chat.
- "Add oat milk to my groceries note", "Rename the note to Trip plan": Digby edits the note in place.
- "What's in my notes about the ferry?": Digby searches your notes and reads the ones it needs.

When Digby edits a note, the chat shows a card with **what changed** (the removed and added lines), a
link to **open the note**, and **Undo**. Undo puts the note back the way it was before that edit, as long
as nothing else has changed it since; after that, use the note's history to restore any earlier version.

Digby edits a note with exact **find and replace** changes, never by rewriting the whole note: each change
must match text that appears exactly once in the note, and if any change doesn't match, nothing is
changed at all. That way an edit can never silently drop part of your note.

### Who can change your notes

| Run | Read your notes | Create a note | Edit a note |
|---|---|---|---|
| **A message you sent** | All of them | Yes | Any of them (your approval rules apply, below) |
| **A scheduled or automatic run** (a schedule, a webhook, an agent working on its own) | Only the notes attached to that chat, and the notes that agent created | Yes | Only those same notes |
| **A ghost chat** | Like any chat | Only when you confirm | Only when you confirm |
| **Someone else's message in a shared chat** | Only the notes attached to that chat | No | No |

- **Approval rules.** Digby editing a note counts as **Documents and files** in **Account → Approvals**
  (see [Approvals](APPROVALS.md)). The default writes when you ask, and in scheduled runs, because every
  edit can be undone. Set it to **Ask** and each edit waits for a confirm card; set it to **Hand off** and
  Digby gives you the change to make yourself. Creating a new note is your own new content and is not
  governed by a rule.
- **Ghost chats** read attached notes like any chat, but Digby never saves a note on its own there. When
  it wants to create or change one, you get a confirm card, and the note is written only when you confirm
  it, from the card or in your next message. See [Ghost mode](GHOST_MODE.md).
- **Agents.** An agent's scheduled runs reach only the notes attached to its own conversation and the
  notes it created itself (its own running notes, for example). Your other notes are out of its reach on
  those runs.
- **Shared chats.** When you share a chat with other people (see [Shared chats](SHARED_CHATS.md)), its
  attached notes are read-only for them: they see the chips and can open a read-only view of each note,
  but only you can attach, detach or change notes, and a message one of them sends can never create or
  edit a note. They never see which of your other chats a note is attached to.

### Notes and training data

If your administrator exports training data (see [Training trajectories](TRAINING_TRAJECTORIES.md)), a
note's text is never exported through the notes themselves: attached notes are left out, and what Digby's
note tools read or wrote is replaced by a placeholder. Only what appears in the chat itself (your messages
and Digby's answers) can be part of an exported conversation.

## Limits

Titles up to 200 characters (one line), notes up to 100,000 characters, 12 tags of up to 40 characters,
folder names up to 80 characters, 2,000 notes per person, 5 notes attached per chat, and the newest 50
versions kept per note.

## How it works

This section is for operators and developers.

**A new model, not a kind of canvas.** A canvas (`canvas_documents`) belongs to one chat (`chatId` is
required and the canvas is deleted with the chat). A note belongs to its owner, outlives every chat, and
can be attached to many chats, so it has its own tables (migration `20261121190000_notes`):

- `notes`: `userId`, `title`, `body` (markdown), `folder`, `tags`, `pinned`, `archivedAt`, `version`,
  `createdVia` (`user` or `assistant`), and the soft provenance refs `createdInChatId` and
  `createdByAgentId` (the machine-run edit scope).
- `note_revisions`: the full title and body after each change, `version`, `source` (`create`, `user`,
  `assistant`, `restore`), the chat of an assistant edit, and a one-line summary. Pruned to the newest 50.
- `note_chat_attachments`: `(noteId, chatId)` unique, cascading with both the note and the chat.

**One write path.** The page and the assistant's tools share `notes.service.ts` `writeNoteContent`: the
update is conditional on the version the writer read (`updateMany … where version`), so a stale writer gets
a 409 (`code: note_conflict`, with the current note) instead of overwriting. User saves coalesce into an
open `user` revision for ten minutes; assistant edits and restores always make a new one.

**The tools** (`notes/note-tool-schemas.ts`, executor `notes/note-tools.ts`), offered to a signed-in
adult's chat lead only (never a guest, a child account or a delegated worker, and never in a coding
session):

| Tool | What it does |
|---|---|
| `list_notes` | Lists the notes in reach (search by `query`), flagging the ones attached to the chat. |
| `read_note` | Reads one note with its version, paged at 40,000 characters. |
| `create_note` | Creates a note (`createdVia: assistant`, stamped with the chat and the named agent) and attaches it to the chat unless `attach: false`. |
| `edit_note` | `hunks` of `{ old_string, new_string }` (ENG-14's `apply_patch` planner, `planFilePatch`: exact match, unique, in order, no overlap, atomic), plus `append` and `title`. Each edit is an `assistant` revision; the result is a header line plus an apply_patch-style diff, which the chat card parses. |

Gating, in order: guest / child refusal; the shared-chat participant wall (a run carrying CHAT-14's
`sharedToolPolicy` reads attached notes only and never writes); the machine-run scope (no `userTurnAt`, or
`machineTriggered`: notes attached to the run's chat or created by the chat's named agent); for writes in a
ghost chat, a staged confirm card (`stageRuleConfirmation`, rule "Ghost chat: a note is saved only when you
confirm"); for `edit_note` otherwise, the SUP-1 rules (`edit_note` → category `documents`, built-in
`allow`). A confirmed card executes through `confirmations.controller.ts` → `executeConfirmedNoteTool`
with the stored arguments.

**Context.** `chat-context.ts` appends `notes-context.ts`'s block after the chat's uploads block: each
attached, unarchived note of the chat's owner in a `<user_note id title version updated>` element (a
closing tag inside the body is neutralized), under a header that frames it as the user's own reference
material, bounded at 8,000 characters per note and 16,000 in total, with a truncation marker naming the
`read_note` call for the rest.

**Training export (ENG-17).** The context block is system context, which the exporter never reads.
`trajectory-builder.ts` runs `notes/note-training.ts` over each run's steps: note tool results become a
placeholder and note text in their arguments is dropped (ids kept).

**Shared chats (CHAT-14).** `chatNotesRole` returns `owner` for the chat's owner and `reader` for an
active member (CHAT-14's `memberChatAccess`: a pending invitee, a removed member, or a chat that can no
longer be shared reads as a stranger). A reader lists the chat's attached notes and reads one through
`GET /chats/:id/notes/:noteId` (without the owner's other chats); the attached-notes bar renders read-only
and the picker is hidden. Every write stays owner-only. A participant's turn runs on CHAT-14's shared-safe
allowlist, which has no note tools; the note executor refuses a write on a turn carrying
`sharedToolPolicy` as a second wall. The attached-notes block still rides that turn's context (members can
read those notes anyway).

## API

All routes are under `/api/digby`, need a signed-in adult account, and are owner-only (except that
a member of a shared chat reads its attached notes): a note or chat you can't reach answers `404`. Child
accounts get `403` on every route.

| Method | Path | Description |
|---|---|---|
| GET | `/notes?q=&folder=&tag=&pinned=&archived=&limit=` | Your notes, with the folder and tag lists and the limits |
| POST | `/notes` | Create a note (`{ title?, body?, folder?, tags?, pinned? }`) |
| GET | `/notes/:noteId` | One note, with the chats it is attached to |
| PUT | `/notes/:noteId` | Save (`title` / `body` with `expectedVersion`; a stale save is a `409 note_conflict` with `current`), or change `folder`, `tags`, `pinned`, `archived` |
| DELETE | `/notes/:noteId` | Delete a note and its history |
| GET | `/notes/:noteId/revisions` | The revision history, newest first |
| GET | `/notes/:noteId/revisions/:revisionId` | One revision with the version before it |
| POST | `/notes/:noteId/revisions/:revisionId/restore` | Restore it as a new revision (`{ expectedVersion? }`) |
| POST | `/notes/:noteId/undo` | Undo one of Digby's edits while it is the latest change (`{ version }`; `409` after) |
| GET | `/chats/:id/notes` | The notes attached to a chat you own (`role: owner`) or are a member of (`role: reader`) |
| GET | `/chats/:id/notes/:noteId` | One attached note (read-only for members, without the owner's other chats) |
| POST | `/chats/:id/notes` | Attach a note (`{ noteId }`; `409` at 5, or for an archived note) |
| DELETE | `/chats/:id/notes/:noteId` | Detach a note (the note is kept) |
