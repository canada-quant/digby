# Work files: permission-aware sync for Microsoft 365 and Google Drive

Digby can keep a private, searchable copy of your work files so it can answer
from them: documents, PDFs, spreadsheets and presentations in OneDrive,
SharePoint document libraries and Google Drive. Every synced file keeps the
sharing it has at the source, and every search is limited to the files the
person asking can open there.

There are two kinds of source:

- **Your own files.** You turn on **Sync my files** for your Microsoft 365
  account (your OneDrive) or one of your Google accounts (the files you own in
  Google Drive). Only you can ever search them.
- **Work sources.** An instance admin connects a SharePoint document library
  or a Google shared drive for the organization. Everyone on the instance (or
  the members of one organization, if the admin picks one) can search it, but
  each person only finds the files **their own** Microsoft or Google account
  can open.

To find something, just ask in chat: “Find the Q3 budget in my files.” Digby
answers with excerpts and a link to each file it used.

Work sync is turned off, and hidden, on an air-gapped instance (see **Air-gap
mode** below).

## Turning on "Sync my files"

1. Connect Microsoft 365 or Google first (**Account → Integrations**).
2. Under the account, switch **Sync my files** on.
3. If the connection does not already allow reading your files, Digby shows
   the exact permission it needs and why. Only when you press **Continue** does
   it send you to Microsoft or Google to allow it. Nothing is asked silently,
   and the permissions you already granted stay exactly as they were.
4. The first sync starts at once. It can take a while for a big drive; the
   card shows the progress, when it last synced, how many files are indexed,
   waiting or skipped, and why it stopped if it did.

You can **Pause** it (Digby stops checking for changes; what is already synced
stays searchable by you), **Sync again from scratch**, or **Turn off**, which
deletes Digby's copy of your files. Disconnecting the Microsoft or Google
account also deletes it. Nothing ever changes in your OneDrive or Google Drive.

## Work sources (admins)

**Account → Admin → Work sources**:

- **Your connections** shows the account that will sync (your own Microsoft or
  Google account) and the read permissions it still lacks, with **Grant read
  permissions**. Connect the source with an account that **owns** the library
  or is a **manager** of the shared drive: Microsoft only shows every sharing
  grant of a file to its owners, and a narrower view only ever hides files.
- **Connect a source**: search for a SharePoint site and pick a document
  library, or pick a Google shared drive; name it; optionally list folders to
  include or exclude (one per line, e.g. `/Finance` and `/Finance/HR` —
  excludes win); choose the **permission check** and **who can search it**.
- Each source shows its sync health: status, last sync, files indexed /
  waiting / skipped, sharing grants Digby could not check, and the last error.
  **Pause** (a paused work source is not searchable — its permissions are no
  longer being refreshed), **Re-crawl** (re-list every file and re-read every
  file's sharing; unchanged files are not downloaded again), **Edit rules**
  and **Disconnect** (deletes everything synced from it).

## Scopes and consent

All work-sync permissions are **read-only** and requested **incrementally**:
only when you turn sync on, or an admin connects a work source — never when an
account is first connected. A broader permission the connection already has
satisfies a narrower one, so most connections need no new consent.

| Provider | Kind | Permission | Why |
| --- | --- | --- | --- |
| Microsoft | your files | `Files.Read` (or any of `Files.Read.All`, `Files.ReadWrite`, `Files.ReadWrite.All`) | Read the files in your own OneDrive. |
| Microsoft | work source | `Files.Read.All` (or `Files.ReadWrite.All`) and `Sites.Read.All` (or `Sites.ReadWrite.All`) | Read the library's files and who each one is shared with; find the site and its libraries. |
| Google | both | `drive.readonly` (or `drive`) | Read the files (and, for a work source, who each one is shared with); export Docs, Sheets and Slides as text. |
| Google | work source, optional | `admin.directory.group.readonly` | Look up which Google Groups each person belongs to, so files shared with a group reach its members. Needs a Google Workspace admin. Without it, group grants give no access. |

Group memberships on Microsoft are read from the signed-in person's own
`/me/transitiveMemberOf`, which needs only `User.Read` (always granted).

The Microsoft consent keeps the feature groups that are already on (Outlook,
Teams…) and adds only the sync permission; the Google consent keeps the
account's label and uses incremental authorization.

## Who can see what (the permission model)

Every synced file stores an **access list** taken from the source:

- Microsoft: `GET /drives/{drive}/items/{item}/permissions` — people (by their
  Microsoft Entra object id and email), Microsoft 365 / security groups, and
  sharing links;
- Google: `permissions.list` — people, groups, domains and "anyone with the
  link".

When someone searches, Digby works out **their** identities from **their own**
connected accounts — never from an address typed into Digby, and never the
admin's:

- Microsoft: their object id, their mail and user principal name, their tenant,
  and every group they belong to (directly or through other groups);
- Google: their connected account's address, its Workspace domain, and — where
  an admin granted group lookups for that domain — their Google Groups
  (including groups inside groups).

Identities are provider-specific: a Google file shared with
`ann@contoso.com` matches only a person whose **connected Google account** is
`ann@contoso.com`, never their Microsoft account with the same address.
Resolved identities are cached for 10 minutes.

The access check runs **inside the database query**, before results are
ranked and cut to the top few. Files someone cannot open never crowd their
results out, and nothing about them (not a name, a snippet or a count) is
returned.

**It fails closed:**

- No connected Microsoft (or Google) account → no results from Microsoft (or
  Google) work sources.
- The group lookup fails → only files shared with the person directly, their
  tenant or their domain — never everything.
- A sharing grant Digby cannot express — for example a SharePoint site group
  other than the owning Microsoft 365 group's *Members* / *Owners* — gives no
  access, and the source shows how many such grants it has.
- Expired grants, deleted accounts and published-to-web views give no access.

**Links that anyone can open** ("anyone with the link", and Microsoft's
"people in your organization" links) are treated as visible to people **in the
source's own organization only**: the Microsoft tenant of the account that
syncs the source, or its Google Workspace domain. They never open a file to
everyone on the Digby instance, and never across organizations. A consumer
source (a personal Microsoft account, a gmail.com account) has no organization
to scope to, so its links give no access.

The admin chooses the **permission check** per work source:

| Mode | What gives access |
| --- | --- |
| Standard | people, groups, the whole organization / domain, and anyone-with-link files within the source's own organization |
| No sharing links | as Standard, but links never give access (a "specific people" link still counts for the people it names) |
| People only | only files shared with a person directly |

Changing the mode hides the source's files until each file's sharing has been
re-read under the new mode.

**Who the search is for.** The search always uses the permissions of the
person the answer is for:

- your own chat or your own scheduled run: you;
- a message from a participant in a [shared conversation](SHARED_CHATS.md):
  the participant — never the chat's owner — and only work sources (other
  people read that conversation);
- your own conversation with a team agent someone shared with you: you —
  even when the agent's owner lent their Microsoft or Google account for that
  agent, their file permissions are never lent.

Your own files are only ever searched on your own turns and in your own
conversations.

## Revocation timing

- **A file deleted, trashed or unshared at the source** leaves the index on
  the next sync (every 5 minutes while the source is healthy).
- **A sharing change on a file** hides that file from work-source searches the
  moment the next sync sees the change, until its new sharing has been read —
  even if reading it fails. The window is therefore the sync interval
  (≈ 5 minutes), not the time it takes to re-read.
- **A sharing change that the change feed does not report** (for example
  permissions inherited from a parent folder) is caught by the periodic
  re-check of every file's sharing, every 6 hours.
- **Someone leaving a group** loses that group's files when their cached
  identities expire (10 minutes).
- **Someone removed from the organization** an admin picked for a work source
  loses it immediately.
- **A work source that stops syncing** (paused, its account disconnected, the
  provider unreachable) stops being searchable after 24 hours at most, because
  its sharing information is no longer being refreshed. A paused work source
  stops at once.
- **Disconnecting a source, turning sync off, disconnecting the account or
  deleting your Digby account** deletes the synced copies at once.

## Limits

| Limit | Default |
| --- | --- |
| File types | Word (.docx), PDF, Excel (.xlsx), PowerPoint (.pptx), text / Markdown / CSV, Google Docs, Sheets and Slides |
| File size | 25 MB (an admin can raise a work source to 50 MB); Google exports up to 10 MB |
| Files per source | 2,000 for your own files, 10,000 for a work source (an admin can set up to 50,000) |
| Text kept per file | 200,000 characters |
| Sync interval | 5 minutes per source; a first sync keeps going every pass until done |
| Sharing re-check | every 6 hours per work source |

Files over a limit, of another type, or outside the folder rules are listed as
skipped and never searchable. Images are not indexed. Mail is not synced.

**Throttling.** When Microsoft Graph or Google answers 429 or 503, Digby honours
`Retry-After`: short waits are retried in place, longer ones pause that source
until the time the provider asked for, and the sync resumes from exactly where
it stopped (every page of changes is saved as it is applied).

## What is stored, and where it goes

- The synced text, its embedding vectors and each file's access list are kept
  in your Digby database, in tables separate from project knowledge bases.
  They never appear in a project's knowledge base.
- Text is embedded with whatever the instance's **Embeddings** seat uses (a
  self-hosted endpoint if the admin assigned one); there is no separate cloud
  service for work sync.
- In a [ghost conversation](GHOST_MODE.md), work files can only be searched
  when the Embeddings seat is a self-hosted endpoint (your question would
  otherwise be sent to a hosted model). Digby Kids accounts never have work
  files.
- A conversation turn that searched work files is left out of the
  [training-data export](TRAINING_TRAJECTORIES.md) entirely, and from then on
  that run's prompts and answers are never sent to a telemetry exporter
  ([observability](OBSERVABILITY.md)), even when content capture is on.
- Logs carry ids and counts only — never a file name, a folder, an address or
  file content.

## Air-gap mode

With `DIGBY_AIRGAP=1` (see [connectors](CONNECTORS.md)) the instance has no
route to Microsoft or Google, so work sync is off: the **Sync my files** switch
and the work sources page are hidden, turning sync on or connecting a source
is refused, the sync job does nothing, and the search tool is not offered.
Anything synced before stays in the database until it is deleted.

## What Digby calls (for reviewers)

Verified against the Microsoft Graph v1.0 and Google Drive v3 / Admin SDK
Directory references:

- `GET /drives/{id}/root/delta` — follow `@odata.nextLink` until an
  `@odata.deltaLink`; later syncs start from the deltaLink; deleted items carry
  the `deleted` facet; `410 Gone` (resyncChangesApplyDifferences /
  resyncChangesUploadDifferences) starts a fresh enumeration, after which
  anything not returned is dropped. Items are tracked by id (delta returns no
  folder paths, so folders are kept to resolve include / exclude rules).
- `GET /drives/{id}/items/{id}/permissions` — direct and inherited grants. The
  `Prefer: deltashowsharingchanges` header would flag sharing-only changes but
  needs the application permission `Sites.FullControl.All`, which Digby does
  not request; the periodic re-check covers what delta does not report.
- `GET /drives/{id}/items/{id}/content` — followed to the pre-authenticated
  download URL without the token.
- `GET /me/transitiveMemberOf` — the signed-in person's own groups.
- Drive `changes.getStartPageToken`, then `files.list` for the first pass,
  then `changes.list` (`includeRemoved`, `supportsAllDrives`,
  `includeItemsFromAllDrives`, `driveId` for a shared drive) — `nextPageToken`
  while a page is incomplete, `newStartPageToken` at the end.
- `permissions.list` (`supportsAllDrives`, up to 100 per page), `files.get`
  `alt=media`, `files.export` (Docs and Slides as text, Sheets as .xlsx so every
  sheet is kept).
- Admin SDK Directory `groups.list?userKey=` (followed for nested groups).
