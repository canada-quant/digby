# Asking bigger — altitude, depth, and range

The difference between a useful answer and a game-changing one is usually the ask,
not the model. A recent essay — *"How to be more ambitious: A tutorial for
humans with models"* (published 13 October 2026) — names four kinds of ambition a
prompt can carry: **speed**, **altitude**, **depth**, and **range**. Three of them
cost you one sentence in your own words, and Digby has a native lever for each.
This page translates them into Digby's vocabulary.

## Altitude — ask for the outcome above the task

The task you type is usually a proxy for an outcome one level up. "Fix the flaky
deploy test" really means "I want deploys I don't have to watch." Ask for the
outcome and you can get the outcome — including the mechanism that keeps it true
after the chat is over.

**Before:** "Fix the flaky test in the deploy pipeline."

**After:** "Start a coding session that keeps the deploy pipeline healthy — fix
the flaky test, and leave behind whatever standing check would catch this class
of failure on its own."

Digby's standing levers, for outcomes you want to persist rather than babysit:

- A **coding session** can leave behind the guardrail itself — a test, a monitor,
  a script — not just the one-off fix.
- A **schedule** turns a one-off task into a standing outcome: "check the
  production logs every morning and tell me what changed" keeps working while you
  do something else.

One rule keeps this honest: Digby delivers what you actually asked for — it will
not silently swap in a "bigger" outcome instead of the artifact you requested.
Altitude is a lever you hold: when the bigger outcome is what you want, ask for
it in the open.

## Depth — ask for the field's instruments, not its vocabulary

The best people in a field don't summarize — they compute, check primary sources,
and use the field's actual instruments. A question that asks what experts "think"
gets you vocabulary; a question that hands over the raw material and asks for the
work gets you the work.

**Before:** "What's happening to our retention?"

**After:** "Here's the raw export (attached). Compute monthly cohort retention
yourself, show me the table, and challenge the assumption that the dip is
seasonal — from the data, not from commentary about the data."

Two Digby levers do this from the answer side:

- **Point at raw material, not your summary of it.** Attach the file, paste the
  log, give the URL. Digby can read and compute; a pre-digested summary throws
  that ability away.
- **Dig deeper** — the one control under every answer — buys the next rung of
  scrutiny: a second model verifying the answer you have, then a research council
  that works the question independently. See
  [How deep Digby thinks](./DEPTH_AND_DIG_DEEPER.md).

## Range — bring in the checks another field would run

Every field has habits, and its blind spots live exactly where its habits are.
The standard checks of a *different* field catch what yours misses — a forensic
accountant reads a partnership agreement differently than a lawyer does.

**Before:** "Review this partnership agreement."

**After:** "Review this partnership agreement, then run the checks a forensic
accountant would run on it — where would this look fine but hide an obligation?"

The caveat the essay insists on: **borrow the checks, not the costume.** Don't
ask the model to *be* a short seller or to *write like* a forensic accountant —
ask it to *do what* one does: the named checks, the instruments, the skepticism.
A persona gets you vocabulary; a function gets you work.

## Speed needs no technique

The essay counts speed — same work, less time — as bread and butter, and Digby
agrees: answers stream first and a second model checks behind them (the one
exception, a short hold on high-stakes contestable questions, is described in
[How deep Digby thinks](./DEPTH_AND_DIG_DEEPER.md)). There is nothing extra to
ask for. Spend your one sentence of ambition on altitude, depth, or range.

## The one meta-prompt

Adapted from the essay: when a task matters, spend one turn upgrading the ask
before you send it. Paste this together with your draft:

> Before I send this, turn it into a deeper version of the task — not a bigger
> one. Tell me: what would a top professional in this field actually do with it?
> What is the rawest material to start from — files, logs, URLs, not my summary
> of them? Which specific methods would they use? What would show the result is
> right — other than you or me? Then show me the rewritten ask and wait for my
> go-ahead.

It works in any Digby surface — a chat, the first message of a coding session, a
research question — and it costs one turn. The rewritten ask is still yours to
edit; the point is seeing the gap between what you typed and what you actually
want.

## Saved prompts

A prompt you reach for again and again, like the meta-prompt above, can be saved
and brought back with a slash command.

- **Save one** in **Account → Prompts**: give it a name, a short command such as
  `bigger` (lowercase letters, digits and hyphens, up to 32 characters), and the
  prompt text. You can edit, rename or delete it there at any time.
- **Use one** by typing `/` at the very start of the message box in a chat or a
  coding session. A list of your saved prompts opens; keep typing to filter it,
  use ↑ and ↓ to choose, then press Enter or Tab (or click). Esc closes the list.
- **It is inserted, not sent.** The prompt goes into the message box so you can
  change it first, and nothing reaches Digby until you press Send.
- **Placeholders** fill in the parts that change. Write `{{name}}` in the prompt
  text, for example `Summarize what changed in {{project}} since {{date}}`. When
  you insert it, the first placeholder is selected so you can type over it; Tab
  jumps to the next one, and Esc finishes.

Saved prompts are private to your account. You can keep up to 200, each up to
20,000 characters. Digby Kids accounts do not have saved prompts.

## Skills

A saved prompt is something you insert. A **skill** is something Digby reaches
for on its own: a short set of instructions for one kind of task — how you want
release notes written, your report format, your review checklist. Digby sees
only each skill's name and one-line description, and loads the full
instructions only when a task matches, so having many skills costs little.

- **Add one** in **Account → Skills**: a name (lowercase letters, digits and
  hyphens, such as `release-notes`), a one-line description of what it does and
  when to use it, and the instructions in Markdown. Write the description
  carefully — it is what Digby reads to decide when the skill applies.
- **Import one** from a `SKILL.md` file (the format other agent tools use): the
  file starts with a front-matter block holding `name` and `description`, and
  the instructions follow. Other front-matter keys, such as `allowed-tools`, are
  ignored.
- **Repository skills.** In a coding session, Digby also reads the skills the
  repository ships, in `.digby/skills/<name>/SKILL.md` (or
  `.claude/skills/<name>/SKILL.md`). A skill folder can hold reference files the
  instructions point to. When a repository skill has the same name as one of
  yours, the repository's version is used in that session.
- **Skills are guidance, not permissions.** A skill never changes what Digby is
  allowed to do, never approves anything for you, and cannot override your
  instructions. A repository skill is treated as content from the repository,
  not as instructions from you.

You can keep up to 50 skills, each up to 64 KB. Skills are private to your
account. Digby Kids accounts do not have skills.

### Skills Digby suggests

Digby can draft a skill from its own work, in two cases only: when you ask it
to ("save this as a skill"), or right after it finishes a task that took
several steps and that you are likely to want done the same way again.

- **A suggestion does nothing until you accept it.** It waits in **Account →
  Skills → Suggested**, with a link to the chat it came from, Digby's reason,
  and its scan result. Edit the name, description or instructions, then
  **Accept** (it becomes one of your skills) or **Reject**.
- A named agent can suggest skills too; its suggestions are labelled with the
  agent's name.
- Digby never suggests skills from a scheduled or automatic run, a ghost chat
  or a Digby Kids account, and at most two per conversation turn.

### The skill registry

Your Digby's admins can publish skills for everyone in **Account → Skills →
Registry**. **Install** one to add it to your skills, pinned to the version you
installed; when a newer version is published you see **Update to …**, and
nothing changes until you update.

Every registry version is signed. Digby checks the signature when you install
a skill and every time it loads one, so a version that was changed after it was
signed, signed by a key your Digby does not trust, or revoked by an admin is
shown as refused and is not used.

### Scanning

Every skill is scanned when it is saved, published, imported or suggested:

- **Credentials** — API keys, tokens, private keys, passwords in links and
  cloud credentials. These block the save: a skill is text that is shared and
  read into prompts, so put a placeholder in instead.
- **Risky instructions** — sending your memory, files or conversation to an
  outside address, turning off approvals or safety checks, running downloaded
  code (`curl … | sh`), hidden or encoded content, and prompt-injection
  phrases. These are warnings: the skill saves, and the warnings are listed on
  it.
- **Invisible characters** — text-direction controls and hidden tag characters
  block; zero-width characters warn.

Repository skills are scanned when Digby loads them, and any warning is passed
to Digby with the skill rather than blocking it.

---

*The framing on this page is adapted from "How to be more ambitious: A tutorial
for humans with models" (published 13 October 2026).*
