# Supported browsers and troubleshooting

Digby's web app runs in the browser with no plugin. It is built for current
Chromium-based browsers (Chrome, Microsoft Edge, Brave, Opera), Firefox and
Safari, on desktop and on phones. There is no separate Edge version and no
extension to install: Edge is Chromium, so it gets the same app as Chrome,
including the installable app (PWA) and notifications.

If Digby does not load, will not sign you in, or answers stop arriving in
your browser, work through the sections below in order.

## Quick checks first

1. **Reload the page** (Ctrl+R, or Cmd+R on a Mac). A dropped streaming
   connection shows "Connection lost — retrying…" or "Reconnecting…" under the
   answer; a reload picks the chat back up.
2. **Open Digby in a private window** (InPrivate in Edge, Incognito in Chrome).
   If it works there, an extension or a site setting is the cause. See
   "Extensions" and "Site settings" below.
3. **Try another browser** on the same computer. If Digby works in Chrome but
   not Edge, the cause is a browser setting or extension, not your account.
4. **Update the browser.** Digby uses features that old builds lack. In Edge,
   choose **Settings → About Microsoft Edge** to install the latest update.
5. **Sign out and in again** if you see a blank page after sign-in or are sent
   back to the sign-in screen.

## Microsoft Edge settings that can break a web app

These settings are off by default. A work computer may have them enforced by
your organisation, in which case the setting is greyed out and your IT team
has to allow `digby.ai`.

- **Enhanced security on the web** (Edge → Settings → Privacy, search and
  services). When it is on, add `https://digby.ai` under **Enhanced security
  on the web → Add site** so it is treated as a basic (trusted) site. Strict
  mode can disable scripts and browser storage that Digby needs to keep you
  signed in.
- **Tracking prevention** (same settings page). Set to **Balanced** rather
  than Strict, or click the lock icon in the address bar while on digby.ai and
  turn off **Tracking prevention** for this site. Strict mode can block the
  sign-in cookies and the storage that hold your session.
- **Cookies and site permissions** (Settings → Cookies and site permissions).
  Digby needs **cookies allowed** (including third-party cookies if Digby is
  opened inside another site) and **JavaScript** enabled. Check the lock icon
  on digby.ai for anything set to Block.
- **Security features that block scripts**. Turn off "Block potentially
  unwanted apps", or any script blocker under Privacy and services, for
  digby.ai only.
- **Work or school profiles.** A managed profile (signed in with a work
  account that has organisational policies) may block storage or cookies. Try
  a personal profile, or ask your IT team to allow digby.ai.

## Extensions

Ad blockers and privacy extensions (uBlock Origin, Privacy Badger, Ghostery,
script blockers, some antivirus "web protection" toolbars) can stop the
streaming connection that delivers answers. Open the extension's menu while
on digby.ai and choose to disable it for this site, then reload.

## What you should see if something is blocked

Digby tells you when a part of it stops working instead of failing silently:

- **"Connection lost — retrying (attempt N)…" / "Reconnecting… (attempt N)"**
  under an answer: the live stream dropped. Digby reconnects by itself and
  shows how many tries it has made. After the first few tries it also shows
  one line saying **why**: that you are offline, that Digby cannot be reached
  from this browser, that Digby is having trouble on the server side, or that
  Digby is reachable but the live stream alone keeps getting cut off (the
  usual sign of an extension, a security setting or a corporate proxy — see
  the sections above). Retries keep going; if the line does not clear,
  reload the page or resend your message.
- **Sent back to the sign-in screen on every visit:** your browser is not
  keeping Digby's sign-in cookie. See "Tracking prevention" and "Cookies"
  above.
- **No notifications or offline page:** the installable app and push
  notifications are not available in private windows. Use a normal window.
- **The microphone does not work:** the browser has not been given permission
  to use it. Click the lock or camera icon in the address bar and allow the
  microphone for digby.ai.

## Nothing here helps

Tell Digby in a chat what you see (a blank page, a message on screen, answers
that stop partway, a sign-in loop) and which browser and version you are
using (Edge → Settings → About Microsoft Edge). That detail is what lets the
problem be found and fixed; "it doesn't work" cannot be diagnosed.
