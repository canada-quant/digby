# Folders, Multi-Repo Workspaces & Memory Isolation

Folders in Digby organize your chats, files, custom instructions, linked repositories, and background autonomy settings — without locking a folder to a single repository or blocking everyday chats from running agentic coding tools.

## Everything is an agent

Every chat in Digby — whether ungrouped or inside a folder — can search the web, work with files, call your connected integrations, and attach a full coding sandbox on demand:

- **Attach a workspace in place:** Open any adult chat’s side panel under **Settings** and select **Attach a workspace** to turn the current conversation into a coding session with its full transcript intact.
- **Start standalone coding sessions:** Agents can spawn coding sessions directly into your personal workspace without requiring a dedicated code folder first, optionally specifying one or more repositories to check out.
- **Child accounts:** Coding sandboxes and shell execution stay disabled on child accounts across all chat and folder surfaces.

## Linking repositories to a folder

Instead of forcing one repository per folder, any folder can carry **zero, one, or multiple linked repositories**:

1. When creating a folder from **New Folder**, expand **Link repositories (optional)** to add one or more `owner/repo` slugs or public `https://` git URLs.
2. You can add, remove, or pick from your connected GitHub repositories at any time in the folder’s **Workspace** tab.
3. Linked repositories are automatically injected as context for chats and coding sessions inside that folder (and inherited by subfolders).

If you specifically want uploaded files committed to a dedicated repository’s `knowledge/` branch, expand **Dedicated git workspace (optional)** in the folder’s **Workspace** tab to pin a primary git mirror.

## Working across multiple repositories (`mount_repo`)

Coding sessions can dynamically mount secondary repositories mid-session using `mount_repo`:

- Pass a GitHub `owner/repo` slug or public `https://` git URL (plus an optional `dir`, `branch`, or `shallow` flag).
- Digby caches bare mirrors per user for fast refreshes and checks out a self-contained copy into `.repos/<name>` on an isolated session branch (`digby/session-...`).
- `.repos/` is automatically excluded from the primary repository’s git status and commits so sibling repositories never pollute your main diff.
- Any `AGENTS.md` or `CLAUDE.md` guide in the mounted repository is surfaced automatically so the agent starts with the right conventions and test commands.

## Folder autonomy modes

Each folder’s **Settings** tab provides a 3-mode **Autonomy & Supervision** selector that applies immediately:

| Mode | Behaviour |
| --- | --- |
| **Manual** | You drive every chat directly with no background supervisor. |
| **Fleet-watched** | Included in Fleet Supervisor digests and alerts when runs fail or get blocked. |
| **Dedicated** | Runs a dedicated Project Supervisor agent for this folder’s long-running work and sub-sessions. |

Granular toggles (**Fleet supervision**, **Project supervisor**), **Auto-archive idle chats**, **Daily spend cap**, and **Machine self-merge** policy live under **Advanced supervision & guardrails**.

## Memory sharing and isolation

Digby balances helpful cross-folder recall with strict privacy boundaries:

- **Private folders (default on):** **Draw on my other folders** is enabled by default so relevant notes, documents, and learnings from your other private folders can assist you.
- **Client or confidential folders:** Turn **Draw on my other folders** off on any folder (and its subfolders inherit the boundary) to keep that folder’s documents, episodic recall, knowledge graph facts, and learnings strictly isolated — nothing leaks in or out.
- **Shared and public folders:** Any folder shared with team members or exposed via a public share link automatically isolates your personal memory and other folders across chat, coding retrieval, episodic recall, and unified memory.
- **Ghost Mode:** Turn on Ghost Mode on an individual chat to keep it out of memory and learning completely.
