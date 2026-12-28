---
name: meeting-prep
description: Build a 60-second pre-meeting brief from calendar events, recent email, past chats, and the knowledge graph — and capture follow-through after.
category: Planning & everyday
---
# Meeting prep & follow-through

Use this before an upcoming call, appointment, or review meeting — or right afterward to capture commitments and follow-ups.

## Steps

1. **Anchor on the event:** Check the exact time, attendees, and location from the conversation or `calendar_list_events`.
2. **Pull cross-channel context in parallel:**
   - Look up attendees, organizations, and active commitments via `query_knowledge_graph` and `list_waiting_items`.
   - Check recent discussions via `recall_past_chats` and recent email threads via `gmail_search`.
3. **Deliver a scannable 60-second brief:**
   - **Who & context** (1 line per key attendee or counterparty, last touchpoint, open commitments)
   - **What changed since last time** (recent emails, decisions, or blockers)
   - **Your 3 key questions / goals** (concrete asks to settle in the meeting)
   - **Watch-outs** (deadlines, pricing constraints, or unresolved loops)
4. **Post-meeting capture (when debriefing):**
   - Extract concrete owners, dates, and decisions.
   - Save durable entity/commitment updates with `record_knowledge_fact` (and retire stale ones with `expire_knowledge_fact`).
   - Draft a crisp follow-up recap email via `gmail_create_draft` only if requested; never send without explicit approval.

## Quality bar

- Short enough to read in 60 seconds on a phone before walking into the room.
- Grounded strictly in verified emails, calendar entries, past chats, and memory — never invent attendee titles or promises.
