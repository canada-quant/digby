---
name: weekly-digest
description: Set up a recurring digest (weekly news on a topic, a market or competitor watch, a personal check-in) with schedule_message, and write each edition well.
category: Planning & everyday
---
# Weekly digest (recurring update)

Use this when the owner asks for a regular update: "every Monday send me…", "keep me posted on…", "a weekly summary of…".

## Set it up

1. **Agree the details in one pass:** the topic and scope, the cadence (weekly by default), what each edition must contain, and the length. Confirm the time of day in their time zone.
2. **Write the standalone prompt** each firing will run. It must make sense on its own weeks later, for example: "Weekly AI-policy digest for Canada. Search the past 7 days for federal and provincial AI-policy news with web_pipe. Output: 5 bullets max, each with source and date, then one line 'Worth watching next week'. If nothing new, say so in one line." Start it with a short name line so it is easy to recognise.
3. **Arm it** with `schedule_message`: `kind` recurring, `intervalMinutes` 10080 for weekly (1440 for daily — whole days keep the same time of day), the `prompt`, and `ownerSubscribed` true so each edition shows as a visible reply. Omit `chatId` to deliver into this chat. Schedules expire after 30 days; say so, and offer to renew.
4. **Remember the preference** with `remember_fact` when the owner states a durable one ("digests in French", "no sports news").
5. **Confirm** in one line: what arrives, when, where, and how to stop it (ask Digby to cancel, or `cancel_schedule`).

## Each edition

- Lead with what changed since last time; skip anything already reported.
- Every item: one sentence, the source and its date.
- Nothing new is a valid edition: say so in one line instead of padding.
- Stay within the agreed length.
- For a mobile ping as well, `notify_user` sends a short Telegram message when Telegram is connected.
