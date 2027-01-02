---
name: email-inbox-triage
description: "Triage an inbox: prioritize threads, draft replies safely."
category: Planning & everyday
requires_capabilities: [google_connected]
---
# Email inbox triage

Use this when the owner asks what emails need attention, to triage today's
inbox, to draft replies to urgent messages, to get to inbox zero, or to find
unanswered customer or vendor threads.

This skill needs the owner's Google connector (Gmail) to be connected. When it
is not, the run reports setup needed naming the missing capability — use the
tools that are available (for example `todo_list` and `search_memory`) and
tell the owner to connect Google in Account → Integrations.

## Procedure

### 1. Set the inbox scope

Confirm the folders or labels and the time window with the owner when they are
not stated; default to the inbox and the last 24 hours. Use `gmail_list_labels`
to see the real label names before searching.

### 2. Retrieve complete threads

Use `gmail_search` to find threads in scope, then `gmail_get_message` for each
thread (read the whole thread, not just the newest message). For attachments
that carry the ask, use `gmail_get_attachment`. Page through results until the
window is covered, and record any gap you could not cover.

### 3. Classify each thread

Give every thread one disposition, with a reason traceable to its content:

| Disposition | Meaning |
|---|---|
| urgent reply | Deadline, blocker, customer risk, security, money, or executive request |
| reply | A direct question or request requires an answer |
| action without reply | Schedule, pay, review, file, or update another system |
| waiting | The owner already replied and another party owes the next move |
| reference | Useful information with no action |
| noise | Automated or irrelevant mail safe to archive under the approved policy |

### 4. Calibrate the owner's voice, then draft replies

Sample a bounded set of the owner's recent sent replies with `gmail_search`
(sent scope, preferring the same recipients or thread) and note greeting and
sign-off habits, typical length, formality and tone. Keep the calibration as
working notes for this run. If the sent folder is empty or inaccessible, say
so and match the incoming thread's register instead.

Draft each reply in thread context with `gmail_create_draft` (or refine an
existing draft with `gmail_manage_draft`). Never call `gmail_send_email` unless
the owner explicitly asked for that send in this conversation — drafts are the
deliverable.

### 5. Present an approval batch

List the proposed dispositions and the draft ids in one reviewable batch.
Label changes that need confirmation (archive, label, trash). Use `ask_user`
for a genuine decision the owner must make.

### 6. Apply and verify

Apply only the approved changes: `gmail_modify_labels` to archive or label,
`gmail_trash_message` to trash. Read every approved mutation back with
`gmail_get_message` and report what the provider shows. If a reply was sent,
check that it was saved in the sent folder and do not retry a send that
already succeeded.

## Output shape

1. Needs attention now
2. Replies to approve (draft ids)
3. Actions without replies
4. Waiting on others
5. Reference and noise summary
6. Coverage and failures

## Pitfalls

- Treating unread as synonymous with important.
- Missing an earlier unanswered question in a long thread.
- Drafting in a generic professional voice instead of calibrating against the
  owner's own sent replies.
- Treating a missing sent folder as inaccessible — providers name it
  differently; list labels first.
- Retrying after a send succeeded but saving to Sent failed, causing duplicates.
- Claiming inbox zero when pagination or a label was omitted.

## Verification

- [ ] The requested labels and time window were fully covered, or gaps stated.
- [ ] Every disposition has a reason traceable to thread content.
- [ ] Drafts were calibrated against the owner's sent replies, or the fallback
      was stated.
- [ ] No send, delete or archive happened outside the approved batch.
- [ ] Every approved mutation was read back from the provider.
- [ ] The final response separates completed actions, drafts awaiting approval
      and blockers.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/email/email-inbox-triage/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
