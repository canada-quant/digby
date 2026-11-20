# The browser agent: signing in, taking over, saved logins

When you ask Digby to do something on a website, it drives a real browser
for you and shows each step live in the **Browser** panel (the bottom sheet
on a phone). This page covers what happens when the site gets in the way: a
login wall, a "verify you are human" check, or a site that refuses cloud
browsers.

Which browser Digby uses depends on what is available to you:

- **Digby's hosted browser** — a private browser in Digby's cloud, one per
  chat, that stays signed in between tasks in that chat. Available when the
  instance runs the hosted browser service.
- **Your computer's browser** — Digby's own browser profile on your Mac or
  Windows PC, when the Digby app is running there.
- **The cloud page reader** — for public pages; it reads pages but cannot sign
  in or click on most instances.

## Signing in with the private form

When Digby's hosted browser reaches a sign-in page, Digby asks you to sign in
with a **private form** in the chat: "Sign in to example.com". It asks only for
what the page needs — a username or email, a password, or a one-time code.

- What you type goes from the form straight to the browser, which types it into
  the page. **Digby (the model) never sees it.** It is not written into the
  chat, the browser activity log, or any log.
- The form belongs to that one task and to you. It works once and expires after
  a few minutes; nobody else can answer it.
- **Not now** closes the form and Digby carries on without signing in.
- The form says which site you are signing in to. Digby only types your details
  into the page that was open when it asked; if the page moved to a different
  site in the meantime, nothing is typed.

Never paste a password into the chat itself — use the form.

### Saving a login

Tick **Save this login** on the form to keep it for next time. Saved logins are
encrypted on the server and the password is never shown again.

- **Ghost chats never save.** In a ghost chat the form has no "Save this login"
  box, and the server refuses to save even if asked.
- One login is kept per site; saving again for the same site replaces it.

### Reusing a saved login

The next time Digby needs to sign in to that site, it asks first: **"Sign in to
example.com as j•••@…?"** with three choices:

- **Allow once** — use it this time, ask again next time.
- **Always for this site** — use it without asking from now on.
- **Don't use** — nothing from the saved login is typed; Digby shows the private
  form instead so you can sign in another way (or choose Not now).

The same question also appears in the sidebar's "needs your input" list; there,
**Confirm** means "Allow once" and **Cancel** means "Don't use".

Your approval rules come first (**Account → Approvals → Signing in with saved
logins**, see [Approvals](APPROVALS.md)). Ask shows the card every time, even
where you chose "Always for this site". Hand off never uses the saved login and
offers you the takeover instead. Allow signs in without asking. A scheduled or
automatic run always asks unless that category is set to Allow; "Always for this
site" applies only to runs you started.

### Managing saved logins

**Account → Saved logins** lists every saved login: the site, the username and
when Digby last used it. You can:

- **Delete** a login (Digby will ask you to sign in next time).
- **Ask every time** — turn off "Always for this site" for that login.

## Taking over the browser

On the live view of Digby's hosted browser there is a **Take over** button. Use
it when you would rather do something yourself — a tricky sign-in, a "verify you
are human" check, a choice only you can make.

1. Press **Take over**. Digby finishes the step it is on and pauses
   ("Pausing Digby…").
2. When the bar says **You're in control — Digby is paused**, the picture of the
   page is live: click, drag and scroll on it, and type — keys you press go to
   the page. The small text box under the picture types longer text (and is the
   easiest way to type on a phone); it is hidden while you type.
3. Press **Hand back** when you are done. Digby takes a fresh look at the page,
   is told that you acted (not what you typed), and continues from there.

If you stop giving input for about two minutes, Digby takes the browser back by
itself. Only you can take over your own browser session, and only while the
task is running.

Take over is offered for Digby's hosted browser. On your Mac's browser, Digby
opens the browser window on your Mac instead when it needs you to sign in (as
before). The cloud page reader has no live page to take over.

## When a site blocks cloud browsers

Some sites show a CAPTCHA or a "checking your browser" wall to browsers that run
in a data centre. Digby never tries to solve these. When it meets one in the
hosted browser or the cloud page reader:

- **If your Mac or PC is connected** (the Digby app is running), Digby
  continues the task in the browser on your computer automatically, and says so.
- **If no computer is connected**, Digby says so plainly. In the hosted browser
  it also offers **Take over** so you can complete the check yourself, and waits
  a couple of minutes for you before wrapping up. Otherwise, open the Digby app
  on your Mac or PC and ask again.

## For admins

The private sign-in form, saved-login reuse and Take over need the hosted
browser service (`BROWSER_SERVICE_ENABLED=1` with `BROWSER_SERVICE_SECRET`, see
the self-hosting guide). No other setting is involved: saved logins are
encrypted with the same server key that protects stored API keys. Digby Kids
accounts cannot use the browser agent, so none of this applies to them.
