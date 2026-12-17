# How deep Digby thinks — and "Dig deeper"

Digby no longer asks you to pick a "level" before you send. Main Digby leads
every question autonomously, decides when and which configured **Checker models**
to consult for a second opinion, and one control under each answer — **Dig
deeper** — launches all configured Checker models alongside Digby in parallel
with full context and research tools. This page explains what you see and what
each part means.

## What happens when you send a message

1. **The answer streams right away.** Digby (the lead model) starts on your
   question immediately — it can search the web, run sandbox Python, read your
   files and use your integrations as it goes.
2. **Autonomous checker models when they help.** Instead of running a rigid
   hardcoded Double Checker on every turn, main Digby decides whether the
   question warrants an independent second opinion, how many configured
   **Checker models** to consult, and which one(s) fit best. Straightforward
   questions stay fast and clean; complex, quantitative, contested, or
   high-stakes questions get independent multi-model checks.
3. **A small pill under the answer tells you what checked it.**

| Pill | Meaning |
|---|---|
| **Checking…** | The second opinion is still running. You can read and reply meanwhile. |
| **Checked ✓** | The second opinion agrees — nothing material changed. |
| **Researched by N models** | Checker models ran **scoped research missions** for the lead — sub-questions it briefed (verify this figure, find the latest data). That is research, not an independent check of the whole answer: nothing is claimed to have been verified, and the pill expands to what each model researched. |
| **Checker disagrees · N differences** | On a fast-lead turn (when enabled) the checker's verdict rides the pill instead of rewriting the answer: the check ran, disagrees, and the answer is **exactly what the lead streamed** — nothing was corrected. The pill expands to the concrete differences. (The checker's full response is visible on the *How Digby answered* card to admins only.) |
| **Updated · what changed** | The check found a material difference (a number, a date, a name, a recommendation, a negation). The answer was corrected; the pill shows how many corrections and expands to the previous and revised text side by side. |
| **Check didn't finish** | The check was interrupted (for example a deploy or a timeout). The pill offers **Dig deeper to retry**. |
| *(no pill)* | No independent check ran. On a single-model instance the Double Checker seat resolves to the lead's own model, so a second inference could not disagree — it is skipped rather than promised, and a skipped check renders **no badge at all** (recorded server-side as `check_state: 'skipped'`). Point the Double Checker seat at a different model to get the check back. |

If you have already moved on to a newer message when a correction lands,
Digby posts it as a short addendum under your newer turn instead of rewriting
an answer you have scrolled past.

Only harness-measured facts drive the pill and the short status line above
the answer ("Checking the web", "Answering now — a second opinion is on its
way"). Neither is model prose — they come from fixed text keyed on what
actually ran.

## Answers arrive inside a time limit

Digby does not keep you waiting while it works through a long task. A turn
has about 120 seconds (about two minutes). The first 100 seconds are for
looking things up; after that it stops and writes the answer with what it
has — saying plainly what is not done yet. A lookup that is still running
at that point (a web page or an inbox search) is not waited for: it moves
to the background with the rest of the work.

Digby does not guess to fill the gap. If nothing it looked up has come back
when the time is up, it says so in one line — the full answer will follow —
and finishes the whole request in the background instead of answering from
memory. That one line is left as it is: it is not double-checked or replaced
later, and the full answer arrives once, as the background task's message.

A lookup Digby stopped waiting for is not thrown away. It keeps running, and
the background task starts from what it returns instead of making the same
lookup a second time.

When one lookup covers several separate searches (say, the weather in eight
cities), Digby runs up to four of them at the same time instead of one after
another, so the background answer arrives sooner.

- If the answer is complete, that is the end of it.
- If real work is left, Digby says what it is still doing ("Still working on
  this in the background — …") and a **task card** appears under the answer.
  The rest runs in the background of the same chat and its result arrives as a
  **new message**; the card then reads **Done** and links to it.
- A long job can take more than one background pass. When a pass has done
  what it can in one go and something is still left, it posts what it has,
  says what it is still working on, and carries on by itself — the card stays
  on **Working** until the job is finished (up to three passes).

You can keep chatting while a background task runs. A message you send is
answered right away, and the task picks itself back up afterwards — from the
point it had reached, not from the beginning. Stop ends the task; the card
then says so, and a message resumes it.

The same holds when something on Digby's side interrupts a task, such as a
server update: the task continues from where it was. Only the step that was
in progress at that moment is done again.

A turn that starts a separate session for you (a build, a document, a
dataset) already ends as soon as the session has started — its card tracks it
and the finished files come back into the chat by themselves.

## Quick answers start quickly

A short factual question is answered on the Quick lane, by a model that
writes its answer straight away instead of reasoning first. If the model an
admin has seated for Quick answers always reasons before it answers, Digby
answers quick turns on one that does not, and says so on that seat in
Account → Admin → Endpoints → Model roles.

## Research runs in the background

When Digby judges that a message asks for research, you no longer wait for
the whole research run before reading anything:

1. **A quick take first.** Digby answers in a few paragraphs with its best
   current answer and what is still uncertain.
2. **The research runs behind it, in a chat of its own.** A card titled
   **Researching in depth** appears under the quick take. The research team
   works the question for as long as it needs — you can keep chatting,
   navigate away or close the tab. Messages you send in the meantime are
   answered right away and do not pause, restart or stop the research.
3. **The findings arrive as a new message** in the chat you asked in, the
   card reads **Done**, and if you have notifications connected Digby tells
   you it is ready. Raw file/document ids inside those findings render as
   short 8-character handles unless your question asked to see the full ids
   (the same persist-boundary scrub as every other reply; ask for the id and
   it stays verbatim).

The card's **Open research** link opens the research chat, where you can
watch the team work. That chat sits under yours in the sidebar while the
research runs and leaves the list once the findings have been delivered.
Pressing Stop there ends the research; the card in your chat then says so.

If a research run is cut off by something on Digby's side — a server restart,
for example — Digby notices within a few minutes and continues it by itself,
up to two times. It picks up from what it had already gathered: a member of
the research team who had finished their part is not sent out again, and one
who was still working carries on from where they were. You do not need to ask
again. The same goes for a hiccup in the middle of a run: if a member of the
research team runs into a technical problem partway through, they pick up
from where they were instead of starting their part over. If it still cannot finish, the card says the research failed and a
short message in your chat tells you so; the research is not counted against
your daily allowance.

If the request cannot be researched without you — it needs a login, or it is
unclear which of several named things you mean — Digby asks that one question
and starts nothing until you answer. A research run counts against the daily
deep-research allowance shown in your account; when the allowance is used up
the message is answered at the standard depth instead.

## "This one matters — double-checking"

When a question is confidently judged both high-stakes (money, health, legal,
irreversible) **and** contestable, Digby waits briefly — at most 90 seconds —
for the second opinion before showing the first answer, and says so ("This
one matters — double-checking before answering"). This is the one case where
the answer is held back. Everything else streams first.

## Dig deeper

Under every answer there is one control: **Dig deeper**. One click takes any
answer straight to full multi-model autonomous research:

- **All configured Checker models + Digby launch immediately in parallel.**
  Every model receives the full conversation context, images/files, and full
  read/compute/web/Python research tools — so each model can independently
  investigate, verify, calculate, and challenge assumptions before Digby
  synthesizes all reports into one comprehensive **Deeper findings** message.

Deep research has no fixed wall clock: it runs for as long as the research
needs and stops only if a model stops responding. Digby says so before it
starts ("as long as it needs — I'll post it here when it's ready"), keeps
working on this turn — you can navigate away or close the tab — and posts the
result as a **new** message titled "Deeper findings" — never as a rewrite of
the answer you already have. If you have connected Telegram (Account →
Integrations), Digby also sends you a note when the findings are ready.

Each answer can be escalated with Dig deeper once. Research runs count against
the daily deep-research allowance shown in your account; when it is used up,
Dig deeper says so plainly instead of starting a run.

When a message itself asks for research ("research this thoroughly and get
back to me") you do not need Dig deeper at all — see *Research runs in the
background* above: Digby gives a quick take and runs the research behind it.
Dig deeper is for an answer you already have and want taken further.

### Dig deeper in a ghost conversation

A **ghost** conversation runs exactly one model — the administrator's
designated private endpoint — so a rung that would buy a second opinion or a
council is not available there. Ghost mode wins over depth, Auto routing and
the decision gate alike: a ghost turn is one lead inference, full stop. Dig
deeper in a ghost conversation therefore does not add models and does not
promise findings that will not come; it just asks the same private model to go
further. See [Ghost mode](GHOST_MODE.md).

## Signed-out visitors

Without an account Digby answers with the standard two-model shape and waits
for the second opinion before answering (a bounded wait — up to about a minute
for a simple question, up to five for a deep one), but it cannot send you a
late correction or a background council (there is no chat to post it to).
Instead of **Dig deeper** you will see **Sign in for a deeper look**.

## Depth settings

There is no depth setting. Digby picks the shape per message (the compute
policy above), and **Dig deeper** under any answer takes it further —
that is the only depth control. The old **Account → Advanced** tab —
itself nothing but one read-only line since roster 2026-10-06 —
was removed outright on 27 October 2026 (ticket c99b404a).

The API still accepts every mode alias (stored rows, mobile, REST, schedules),
and an administrator can set a Digby to route every message on Auto
regardless (Admin → Settings → "Depth policy", the `patience_auto_only`
switch — production has run this way since 26 September 2026). That switch is
admin-only; a person's own questions are never bounded by it, and "Dig deeper"
under an answer keeps working either way.

## Follow-up suggestions

The suggested questions under each reply are a Digby feature, not something
the model improvises — which is why *asking* the model to stop never fully
worked. You can turn them off deterministically:

- **Per chat**: the chat's **Settings** panel → **Follow-up suggestions**.
  This is an explicit per-chat override: it also wins over an account-wide
  off.
- **Account-wide default**: **Account → Appearance → Follow-up
  suggestions**. Off ends every reply cleanly account-wide; a chat can still
turn them back on in its own Settings.
- **In your own words**: an explicit no-chips directive in a chat's standing
  instructions (for example "No suggestion chips. Never add follow-up
  suggestion chips or 'you might also ask' prompts after a reply") is
  honored deterministically by the platform — not left to the model's
  discretion. It must sit in the CHAT's own instructions (the Settings panel's
  Standing instructions box), and the per-chat switch above outranks it —
  flipping that switch on brings the chips back without editing the text.
- **Just ask in the chat**: an explicit ask ("stop the suggestion chips")
  now saves the account-wide preference for you — Digby flips the
  **Account → Appearance** toggle itself (`set_preferences`,
  `followUpSuggestionsEnabled`), and it applies to your existing chats
  immediately. You can flip it back the same way or in Settings (ticket
  dc5961ff).

Turning suggestions off does **not** remove the **Dig deeper** control — that
is the depth control, a separate surface.

## No spending bound per answer

There is no per-answer cost budget (since 2026-09-27). A check or a council is
never declined, cut short or refused because of what it would cost, and "Dig
deeper" always runs the next rung. The only cost cap anywhere in Digby is one a
project owner sets on a project (Project settings → "Spend cap per day"), and
that cap governs scheduled machine runs in the project — never a person's own
question. The former operator bound (`DEPTH_BUDGET_MAX_USD`, $0.25 per answer)
is gone; the time bound on a deeper council still applies.

## For operators

The mechanism behind this page is the **compute policy**: a calibrated
decision model (the Decision gate seat) answers four typed questions about
each message — depth, stakes, need for live web, research request — at send
time, one more when both drafts are in (do the drafts agree?) and one when a
revision lands (was the change material?). Every question ships in **shadow**
first: the policy behaves exactly like the presets until an administrator
flips a purpose to **act** in Account → Admin → Endpoints → Model roles →
Decision gate (purposes **Compute policy**, **Drafts agree**, **Revision
material**), and only after the readiness report marks it ready. Kill
switches (`COMPUTE_POLICY_DISABLED`, `ANSWER_FIRST_DISABLED`,
`DIG_DEEPER_DISABLED`, `DEPTH_BUDGET_DISABLED`,
`RESEARCH_REQUEST_AUTOSTART_DISABLED` (removed 2026-12-05, RSW-1 t37 —
the ENABLED opt-in alone decides), `UX_BEACON_DISABLED` (removed
2026-12-05, RSW-1 t39 — the beacon records permanently) on the server;
`DEPTH_BUDGET_RESEARCH_RUNG_DISABLED` was removed 2026-10-30 — the rung
rail is always on)
each restore the previous behaviour on their own; see
`.env.example`. (The former frontend build-time switch
`NEXT_PUBLIC_DEPTH_UX_DISABLED` is retired with the picker — it was never
forwarded into the frontend build and its picker paths are deleted.)
