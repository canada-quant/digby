---
name: inbox-triage
description: Triage open Waiting-on-You items, deadlines, and unread threads — summarize what needs attention, draft replies without sending, and close loops.
category: Planning & everyday
---
# Inbox & waiting-on-you triage

Use this when the owner asks to clear their inbox, review what is waiting on them, catch up on replies, or decide what to handle next.

## Steps

1. **Pull open commitments first:** Check `list_memory` and `query_knowledge_graph` for active deadlines, open loops, and pending commitments before running broad mail searches.
2. **Inspect only what matters:** For any high-priority thread where numbers, dates, shipping/pricing terms, or exact wording are missing, read the full email with `gmail_get_message` (or search via `gmail_search`).
3. **Filter noise ruthlessly:** Skip newsletters, automated notifications, and unsolicited cold sales pitches. Group what truly needs the owner into three crisp buckets:
   - **Act today** (deadlines within 48 hours or blocking decisions)
   - **Reply / follow up** (threads awaiting the owner's response or unanswered sent asks)
   - **FYI / defer** (non-urgent items to snooze or dismiss)
4. **Draft, never auto-send:** For items needing a reply, write concise drafts in the owner's natural voice. If the owner wants a draft saved in Gmail, call `gmail_create_draft` — never send an email unless the owner explicitly approves the exact recipient and wording.
5. **Close the loop:** Whenever the owner confirms an item is finished, skipped, or superseded, retire stale reminders via `forget_fact` or record the new deadline/status via `remember_fact` so follow-ups stay accurate.
6. **Persist durable relationships:** When a key vendor, contact, price quote, or recurring commitment emerges, save it cleanly with `remember_fact` so future chats already know it.

## Quality bar

- Every recommendation cites concrete dates, amounts, or quotes from the actual message.
- Zero unsolicited sends; zero fabricated email details.
- End with one clear question or 2–3 next actions the owner can approve in one reply.
