# Time-zone data for the backend image

The four `.res` files here are the time-zone database, version **2026e**, in the
format the time-zone library inside Node (ICU) reads. `backend/Dockerfile` copies
this directory into the image and points `ICU_TIMEZONE_FILES_DIR` at it, so the
server uses this data in place of the older copy built into Node.

## Why

Node's own copy is fixed when a Node release is cut. Node 20 stopped at 2025c.
During 2026 these zones stopped changing their clocks and stay on daylight time
all year (2026e):

| Zone | Covers | Winter offset before | Now |
| --- | --- | --- | --- |
| `America/Vancouver` | British Columbia | UTC−8 | UTC−7 |
| `America/Edmonton` | Alberta | UTC−7 | UTC−6 |
| `America/Winnipeg` | Manitoba | UTC−6 | UTC−5 |
| `America/Inuvik` | western Northwest Territories | UTC−7 | UTC−6 |

(`Africa/Casablanca` and `Africa/El_Aaiun` also changed, to UTC+0.)

Without these files the server is one hour behind for users in those zones from
2026-11-01: the date block in chat, scheduled runs written in local time, the
home calendar, the location block. Measured on production on 2026-11-25: a
visitor in Victoria was told 5:41 pm when it was 6:41 pm.

## The check

`verify.cjs` runs when the image is built (`node verify.cjs --prune`):

- This Node's own data is **older** than these files: it confirms the files
  match their checksums and take effect, and **fails the build** otherwise. A
  file ICU cannot load is skipped without an error, so without the check a
  broken override would go unnoticed.
- This Node's own data is **as new or newer**: it deletes the `.res` files, and
  Node's own data is used. The override would otherwise pin the older data.
  Moving the base image to a newer Node therefore needs no change here.

The check uses no network.

## Refreshing for a new time-zone release

1. Download the four files for the release from
   `https://github.com/unicode-org/icu-data/tree/main/tzdata/icunew/<version>/44/le`.
2. Replace the files here; update `tzdata`, `source` and the four `sha256`
   values in `manifest.json`; add an `expect` row for a zone the release changed.
3. Run `node verify.cjs` and `npx jest scripts/icu-tz.test.ts` in `backend/`.

## Source and licence

Files from the Unicode Consortium's `icu-data` repository, built from the IANA
time-zone database. Unicode License v3: <https://www.unicode.org/license.txt>.
The data matches, zone for zone, the copy Node 22.23 ships (418 zones compared
at five dates, no differences).
