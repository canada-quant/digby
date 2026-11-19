# Code interpreter (Python in chat)

Digby can write and run Python for you, right in the chat. It uses this to
work with your data and to get exact answers: totals and averages over a big
spreadsheet, a chart of a CSV, a file converted from one format to another, a
calculation that has to be right rather than estimated.

You do not need to switch anything on. When Python is the right tool, Digby
uses it, and the chat shows a **Ran Python** card where it happened.

## What you see

The **Ran Python** card shows:

- **Code**: the program Digby ran. It is collapsed; open it to read it or
  copy it.
- **Output**: what the program printed.
- **Errors**: shown in amber, and opened for you when the program failed.
  Digby reads the error, fixes the code and usually runs it again.
- **Files**: charts (PNG and JPEG) appear as pictures right under the card,
  with **Download** and **Open** buttons. Other files (CSV, Excel, JSON, text,
  Markdown, PDF and SVG) appear as file cards you can download.

Every file the program saves also lands on your **Files** page, like the
documents Digby creates.

While the program runs, the card says **Running Python…**.

## Your files

Attach a file to your message, or point at one already in the chat, and ask
for the analysis. Digby copies the **whole file** into its workspace before
the program runs. The 50,000-character limit on the text Digby reads from an
upload does not apply here, so a large CSV or Excel workbook is analysed in
full, not just its first page.

Digby can use:

- files you attached to this chat;
- files Digby created for you earlier (on your Files page);
- a file you just uploaded.

It can only use your own files, and files in chats you can open.

## The sandbox

Each chat gets its own private, locked-down workspace:

- **No internet.** The program cannot reach any website or service, and it
  cannot install new packages.
- **Libraries included**: numpy, pandas, matplotlib, openpyxl and pyarrow
  (Parquet), on Python 3.11.
- **Limits**: 2 GB of memory, one CPU, and 60 seconds per run by default (Digby
  can allow up to 5 minutes for heavier work). A program that runs over its
  time is stopped. Printed output is cut at 20,000 characters per stream, and
  the card says when that happened.
- **Files carry over between runs in the same chat**: Digby can load your data
  once and keep working with it. Each run is a fresh Python process.
- **Cleanup**: the workspace is deleted after 30 minutes without use, and when
  you delete the chat. The files the program saved stay on your Files page.

Up to 10 files can be saved per run (20 MB each, 50 MB in total), as PNG, JPEG,
SVG, CSV, XLSX, JSON, TXT, Markdown or PDF. Anything else the program writes is
listed as "not saved" with the reason.

## Ghost conversations

The code interpreter works in a [ghost conversation](GHOST_MODE.md), with one
difference: the workspace is deleted at the end of each answer, so nothing from
your files stays behind in it. The files the program saved are delivered to you
as usual, and they are deleted together with the conversation.

## Who can use it

- Signed-in accounts. Guests do not get the code interpreter.
- Not Digby Kids accounts.
- The Digby you use must run the sandbox. When it cannot, Digby does not offer
  Python at all and tells you plainly; it never runs code on the server itself.

## For administrators

- **Requirements.** The sandbox is a Docker container started by the backend, so
  the code interpreter is only offered where container mode is on
  (`CODING_CONTAINER_MODE=1`) and the Docker daemon answers. The self-host
  compose files set this up through the Docker socket proxy (see
  [Self-hosting](SELF_HOST.md)).
- **Image.** Sandboxes start from the Digby coding runner image
  (`ghcr.io/canada-quant/digby-coding-runner`), which carries the data
  libraries. Set `CHAT_PYTHON_IMAGE` to pin a release tag, or to an image you
  loaded yourself on an air-gapped host. It is pulled on the first run if it is
  not present. The image is built from `docker/images/coding-runner` in the
  repository; its `smoke.sh` tests the sandbox flags and the libraries.
- **Turn it off.** Set `CHAT_CODE_INTERPRETER_DISABLED=1` on the backend (and
  worker) to stop offering the tool to everyone. A request to run Python is then
  refused with a clear message.
- **Isolation.** Each sandbox runs with no network, as an unprivileged user, on a
  read-only image with no Linux capabilities. Its only writable space is an
  in-memory working directory. It mounts no host path and no volume. At most 24
  sandboxes run per Docker host; each is removed after 30 minutes idle or 24
  hours at most.
