# Workspaces: where coding runs execute

A coding session's commands (`run_command`, glob, grep, verify, background processes, language
servers) run in a **workspace target**. By default that is a container on the Digby server. An admin
can add other targets, such as an SSH host, a Kubernetes cluster or a machine running the Digby
runner, so runs can land on a DGX Spark, a B300 box or a customer cluster. A folder or a session
picks its target.

Any session can also run with its **network off**, which is meant for untrusted repositories.
Admins can add a **sandbox runtime** (gVisor or Kata) for stronger isolation.

- [Targets at a glance](#targets-at-a-glance)
- [How a remote target works](#how-a-remote-target-works)
- [Docker (the default)](#docker-the-default)
- [Local](#local)
- [SSH](#ssh)
- [Kubernetes](#kubernetes)
- [Remote runner](#remote-runner)
- [Network off](#network-off)
- [Sandbox runtime (gVisor, Kata)](#sandbox-runtime-gvisor-kata)
- [Picking a target](#picking-a-target)
- [Credentials](#credentials)
- [Admin screen and API](#admin-screen-and-api)
- [The runner protocol (digby-runner/1)](#the-runner-protocol-digby-runner1)
- [Limits](#limits)

## Targets at a glance

| Type | Commands run | Network off | Sandbox runtime | Language servers |
|---|---|---|---|---|
| **Docker** (default) | a container per session on the Digby server | `--network none` | `--runtime runsc` / `kata-runtime` | yes |
| **Local** | the Digby host, in the worktree (only when container mode is off) | an unprivileged network namespace, if the kernel allows one | no | yes |
| **SSH** | a remote host, in `<remote root>/<session>` | only with "run in Docker" on the host | only with Docker (`--runtime`) | only with Docker |
| **Kubernetes** | a pod per session | a deny-all `NetworkPolicy` (needs a CNI that enforces it) | `runtimeClassName` | yes |
| **Remote runner** | a machine running `scripts/digby-runner/digby-runner.mjs` | if the runner can create network namespaces | if the runner offers one | no |

When a session needs network off on a target that cannot enforce it, the session **refuses to run**
and says why. It does not quietly run with the network on. When a configured runtime is missing,
the session also refuses. It never falls back to the default runtime (runc).

## How a remote target works

The Digby server always keeps the **authoritative copy** of the worktree. The file tools
(`read_file`, `write_file`, `edit_file`, `apply_patch`), checkpoints (`rewind_to_step`), and the git
tools (`git_status`, `git_commit`, `git_push`, pull requests) work on that copy, the same as
before. For SSH, Kubernetes and remote targets, Digby syncs the copy around each command:

1. **Before** the command, the files that changed on the server since the last sync go to the target
   in one tar stream. Files deleted on the server are deleted there too.
2. The command runs on the target.
3. **After** the command, the files it created, changed or deleted come back.

A command with no remote changes costs one round trip. One that changed files costs two.

Digby keeps a per-session manifest of what both sides held at the last sync (size and modification
time per file). That lets it carry deletions both ways and notice a file changed on both sides
during a command. In that case the server's copy wins and the command result says so.

**Why not git push/pull or rsync?** git moves commits, but most of the agent's working state is
uncommitted. That includes untracked files and the git-ignored `$DIGBY_ENV` file. Shipping it would
mean a WIP commit around every command. rsync syncs one direction per run, and its `--delete`
cannot tell "deleted on the target" from "created on the server since the last sync", so a two-way
sync with it loses files. It is also not in the backend image. The manifest sync needs only bash,
GNU tar and GNU find on the target, and it rides the target's own exec channel.

**Git on the target.** The target checkout is a real repository, started from a `git bundle` of the
server's HEAD, so `git log`, `git grep` and the glob and grep tools work there. When the server's
HEAD moves (after `git_commit`), the target follows. Make commits with `git_commit`. A commit made
on the target with `git commit` is folded back: Digby soft-resets it, so its changes arrive as
uncommitted changes, and the command result says so.

**What is not synced:**

- Reinstallable directories (`node_modules`, `.venv`, `venv`, `__pycache__`, `.next`, `.turbo`,
  `.pnpm-store`, `.mypy_cache`, `.pytest_cache`, `.tox`, `.gradle`). They are built on the target,
  for the target's platform.
- Files over the size cap (100 MB by default, set per target). The command result lists files left
  on the target.
- File names that contain a newline or a backslash.
- Symlinks created on the target. Symlinks on the server do go up.

Every write to the server copy stays inside the worktree and never follows a symlink, so a hostile
target cannot write outside it.

**Paths.** Kubernetes, and SSH with Docker, mount the checkout at the same absolute path the server
uses. Paths match, and language servers work. Plain SSH and the remote runner use their own
directory. Digby translates the path in commands and back in output, so the agent keeps seeing the
server paths.

**What the agent is told.** When a session runs on a remote target, has its network off or uses a
sandbox runtime, the agent's system prompt gets a `[WORKSPACE TARGET]` note. The note says where
commands run, the sync rules, the network posture and the runtime. Nothing is added for the default
Docker target with the network on.

## Docker (the default)

The built-in target needs no configuration. It behaves exactly as Digby always has: one container
per session (`CODING_CONTAINER_MODE=1`) with scoped volume mounts, the shared dev container when
the owner enables it, and the same fail-closed rules. If container mode is off, commands run on the
host.

Add a Docker target only for another posture. For example, a "Sandbox" target with **Network:
always off** and runtime `runsc` could serve every untrusted folder.

A session with network off or a sandbox runtime always gets its own container, created with:

- `--network none` for network off, and `--runtime <name>` for a runtime.
- The hardened flags: `--cap-drop ALL`, `--security-opt no-new-privileges` and `--pids-limit 4096`.
- A `digby.code.isolation` label naming the posture.

An existing container with a different posture is replaced before the next command. Such a session
never uses the shared dev container, which is tailnet-joined and therefore has network. It also
never falls back to the whole-volume mount.

## Local

Commands run directly on the Digby host in the worktree. This is today's mode when
`CODING_CONTAINER_MODE` is off. A local target refuses to run while container isolation is on.
Running agent code on the backend host there would undo the isolation.

Network off on the host uses `unshare --net --map-root-user`, which gives the command loopback
only. If the kernel does not allow unprivileged network namespaces, the target cannot enforce
network off.

## SSH

Commands run on a remote host over the system `ssh` binary. Digby adds no SSH library.

**Setup:**

1. Create a dedicated user on the host, for example `digby`. Make a directory it can write, such as
   `/srv/digby-workspaces`. The host needs bash, GNU tar, GNU find and git. GNU `timeout` is
   optional and lets Digby kill commands that run too long.
2. Make a key pair without a passphrase (`ssh-keygen -t ed25519 -N '' -f digby_target`). Add the
   public key to the user's `~/.ssh/authorized_keys`.
3. In Admin → Settings → Workspaces, add an SSH target. Enter the host, port, user and remote root,
   and paste the private key.
4. **Pin the host key.** Click **Scan host key**, or paste a `known_hosts` or `.pub` line. Compare
   the SHA256 fingerprint shown with the server's own:

   ```
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

   Tick "I compared this fingerprint" and confirm. Until you do, Digby does not connect. Changing
   the host or port drops the pin.
5. Optionally turn on **Run commands in Docker on the host**, with an image and GPUs (`--gpus all`).
   The user must be able to run `docker`.

**How Digby runs ssh:**

- `-F /dev/null` ignores any ssh config on the Digby server, so no ProxyCommand, LocalCommand or
  agent can be picked up. `BatchMode=yes` turns off password and keyboard-interactive login.
  Agent, X11 and port forwarding are off.
- The host key is checked with `StrictHostKeyChecking=yes` against a known_hosts file holding the
  one confirmed key (`HostKeyAlias=digby-target-<id>`, `GlobalKnownHostsFile=/dev/null`,
  `UpdateHostKeys=no`).
- `IdentitiesOnly=yes` with the target's key file, `IdentityAgent=none`.
- ControlMaster multiplexing (`ControlPath=<dir>/cm-%C`, `ControlPersist=600`) means a command opens
  a channel instead of a new connection.
- The key and known_hosts file are written with mode 0600 into a 0700 directory under the server's
  temp dir, never onto the workspace volume. ssh runs with only `PATH` and a private `HOME` in its
  environment, not the backend's secrets.
- Nothing about the session appears on the remote command line. The command line is always the same
  short program. The script, including the command and any environment, arrives on ssh's stdin
  behind a length header. So no session data shows up in the remote process list, and command
  length is not limited.
- Host, user and remote root are checked against strict character sets, and the destination follows
  `--`, so no field can turn into an ssh option.

**With Docker on the host:** each session gets a container named `digby-ws-<session>`. It mounts the
checkout at the server's worktree path and runs as the ssh user's uid with the hardened flags. It
gets `--network none` for network off and `--runtime` when one is set. Digby checks the runtime
with `docker info` first. The container exits after 24 hours and is recreated on demand; the
checkout stays.

## Kubernetes

Each session gets a pod, created through the Kubernetes API with plain HTTPS requests. Digby uses
no client library.

**Credentials (pick one):**

- **in-cluster:** Digby runs in the cluster and uses its own service account.
- **token:** an API server URL, a bearer token and the cluster CA.
- **kubeconfig:** paste the JSON form, from
  `kubectl config view --raw --minify --flatten -o json`. Exec plugins and
  `insecure-skip-tls-verify` are refused.

Plain `http://` is accepted only for a loopback API, such as a `kubectl proxy` on the Digby server.
TLS verification is never turned off.

The service account needs these rights in the namespace:

- get, create and delete on pods, persistentvolumeclaims and networkpolicies
- create on `pods/exec`
- get on `runtimeclasses.node.k8s.io`

**What Digby creates per session:**

- `PersistentVolumeClaim digby-ws-<session>`: the checkout (ReadWriteOnce, 20Gi by default). It
  survives pod restarts.
- `NetworkPolicy digby-ws-<session>-deny`: only for network off. It denies all ingress and egress
  for the session's pod, DNS included. It is created **before** the pod, so the pod never has a
  window with network.
- `Pod digby-ws-<session>`:
  - The image runs `sleep infinity`, with the PVC mounted at the server's worktree path.
  - It runs as non-root (uid 1001 by default) with `runAsNonRoot`, all capabilities dropped, no
    privilege escalation and the RuntimeDefault seccomp profile.
  - No service-account token is mounted.
  - `runtimeClassName` is set for gVisor or Kata.
  - `activeDeadlineSeconds` caps its age at 24 hours by default.
  - Node selectors, tolerations and an `nvidia.com/gpu` limit are optional.

Commands run through `pods/exec` over the `v4.channel.k8s.io` websocket subprotocol, which Digby
implements directly with the `ws` package. The first byte of each binary frame is the channel:

| Channel | Direction | Use |
|---|---|---|
| 0 | client to server | stdin |
| 1 | server to client | stdout |
| 2 | server to client | stderr |
| 3 | server to client | the closing JSON Status that carries the exit code |

A pinned `kubectl` was not used, because it would have to ship in the image and stay in step with
the cluster.

**NetworkPolicy is enforced by your network plugin** (Calico, Cilium and others). If your cluster's
plugin does not enforce it, turn off "The cluster's network plugin enforces NetworkPolicy" on the
target. The target then reports that it cannot enforce network off, and network-off sessions refuse
to run there.

## Remote runner

For a machine Digby can neither ssh into nor schedule pods on, run the reference runner on it:

```
DIGBY_RUNNER_TOKEN=$(openssl rand -hex 32) \
DIGBY_RUNNER_ROOT=/var/lib/digby-runner \
DIGBY_RUNNER_TLS_CERT=/etc/digby-runner/cert.pem DIGBY_RUNNER_TLS_KEY=/etc/digby-runner/key.pem \
node scripts/digby-runner/digby-runner.mjs
```

The runner needs Node 18 or later and has no dependencies. Run it as a dedicated unprivileged user.
Without TLS it listens on loopback only, for use behind an ssh tunnel or a TLS proxy. Add a remote
target with the runner's URL and token, plus a private CA certificate if one signed the runner's
certificate.

Commands run with a minimal environment in `<root>/workspaces/<session>`. The whole process group is
killed at the timeout or when Digby disconnects. Network off uses an unprivileged network namespace
when the kernel allows one, and the runner reports whether it can. The reference runner offers no
sandbox runtime. Extend `RUNTIMES` in the script if your host wraps commands in gVisor or Kata.

## Network off

Network off is set per session, per folder or per target, with an admin default for imported
repositories. The first rule that applies wins:

1. A target set to **Network: always off** is a floor. No session or folder can turn it on.
2. The session's own setting (on or off).
3. The folder's setting (on or off).
4. A target set to **On by default**.
5. **Network off for imported repositories** (Admin → Settings → Workspaces). Imported means the
   folder's repository came from GitHub or a git URL, not a blank or local project.
6. Otherwise, on.

When the network is off:

- The target cuts it: `--network none`, a deny-all NetworkPolicy, or a network namespace.
- The agent is told so in its environment note, together with the reason.
- Package managers fail fast. Every command gets an offline environment (`npm_config_offline`,
  `PIP_NO_INDEX`, `UV_OFFLINE`, `CARGO_NET_OFFLINE`, `GOPROXY=off`, `HF_HUB_OFFLINE` and others).
  When an install fails, the shell prints one clear line: `[network-off] "npm install" needs the
  network …`. `apt-get`, `apt`, `apk` and `conda` installs are refused at once.
- Dependency installation at session setup is skipped.
- Localhost still works, so a dev server can be tested with curl from inside the session.

A change to a session's setting takes effect before its next command if no run is in flight.
Otherwise it takes effect at the next run. A container or pod is created again under the new
posture.

## Sandbox runtime (gVisor, Kata)

- **Docker:** set a runtime on a Docker target, or set the admin default (**Docker sandbox runtime**).
  The admin screen lists the runtimes the daemon offers (`docker info`). Common names are `runsc`
  (gVisor) and `kata-runtime` (Kata Containers).
- **SSH with Docker:** set the runtime on the target. Digby checks it on the host with `docker info`.
- **Kubernetes:** set the RuntimeClass name on the target, for example `gvisor` or `kata`. Digby
  checks that the RuntimeClass exists.

If the runtime is missing, the session refuses to start. The agent, the log and **Test connection**
all name the runtime and list what is available. Digby never silently falls back to runc.

## Picking a target

- **Folder:** Overview → **Runs on**: the target and the network (inherit, on or off). The folder's
  sessions inherit it.
- **Session:** the session's Settings tab → **Run target**. It shows the target the session
  actually runs on, a **Network off** badge with the reason, the runtime, and a warning when the
  target cannot enforce network off.
- **Default:** Admin → Settings → Workspaces → **Default target**. If no target is picked anywhere,
  the built-in Docker target runs the session.

A session or folder that picks a target an admin later disables refuses to run, with the reason. It
does not move to another target. Deleting a target clears it from every session and folder that
used it. An admin default that points at a deleted or disabled target stops applying.

## Credentials

Every target credential is stored as one AES-256-GCM blob, encrypted with the same helper that
encrypts stored API keys. That covers the SSH private key, bearer tokens, CA and client
certificates, and kubeconfigs.

- The API never returns a credential. It only says which fields are set.
- A save that leaves a field out keeps it. Clearing a field removes it.
- Credentials are decrypted only to build a run's workspace, and they are never logged.
- Settings fields whose names look like credentials are refused, so a key cannot end up in the
  plain settings.

The user's connected-account tokens (GitHub and others) are not sent to SSH, Kubernetes or remote
targets unless the admin turns on **Forward the user's connected-account tokens** for that target.
When they are forwarded, they travel inside the command script on stdin, never on a command line.

## Admin screen and API

**Admin → Settings → Workspaces** lists the targets. For each one you can add, edit, test the
connection, delete, and (for SSH) scan and confirm the host key. The same screen sets the defaults.
Every admin route needs `role === 'ADMIN'`.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/crossmodel/admin/workspace-targets` | targets (secret flags only), defaults, the daemon's runtimes |
| POST | `/api/crossmodel/admin/workspace-targets` | create a target |
| PUT | `/api/crossmodel/admin/workspace-targets/:id` | update a target |
| DELETE | `/api/crossmodel/admin/workspace-targets/:id` | delete a target |
| POST | `/api/crossmodel/admin/workspace-targets/:id/test` | test the connection (no session checkout is created) |
| POST | `/api/crossmodel/admin/workspace-targets/:id/host-key/scan` | body `{ paste? }`: scan the SSH host key, or read a pasted one; it stays pending |
| POST | `/api/crossmodel/admin/workspace-targets/:id/host-key/confirm` | body `{ fingerprint }`: pin the pending key with that fingerprint |
| PUT | `/api/crossmodel/admin/workspace-settings` | body `{ defaultTargetId?, untrustedNetworkOff?, dockerRuntime? }` |

The session owner can use these routes. A project admin can also use the folder routes.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/crossmodel/coding/workspace-targets` | the targets a session or folder can pick |
| GET, PUT | `/api/crossmodel/coding/sessions/:id/workspace` | body `{ targetId?, networkMode? }`; null means inherit |
| GET, PUT | `/api/crossmodel/coding/projects/:id/workspace` | the same, for a folder |

## The runner protocol (digby-runner/1)

Every request carries `Authorization: Bearer <token>` and goes over TLS. Plain `http://` is accepted
only to a loopback runner.

| Method | Path | Result |
|---|---|---|
| GET | `/v1/info` | `{ protocol: "digby-runner/1", name, version, capabilities: { networkOff, runtimes[], persistentDisk, interactive } }` |
| POST | `/v1/workspaces/:id` | `{ dir }`: create or open the session checkout |
| DELETE | `/v1/workspaces/:id[?purge=1]` | stop its processes; with `purge=1`, also remove the checkout |
| POST | `/v1/workspaces/:id/exec?timeoutMs=&network=on\|off&runtime=` | run a command (below) |
| GET | `/v1/workspaces/:id/files?path=<rel>` | the file's bytes, or 404 |
| PUT | `/v1/workspaces/:id/files?path=<rel>` | write the request body to the file, returns `{ ok }` |

The exec request body has content type `application/vnd.digby.exec`. It holds a 10-digit script
length, the bash script, and then the bytes for the script's stdin. The runner answers 200 with
`application/x-ndjson`, one JSON object per line:

```
{"t":"o","d":"<base64 stdout>"}
{"t":"e","d":"<base64 stderr>"}
{"t":"x","code":<int|null>,"timedOut":<bool>}
```

The `"x"` object is always the last line. When the runner cannot enforce `network=off` or the
requested runtime, it answers 409 `{ error }`.

The workspace ID is `[A-Za-z0-9-]{1,64}`. File paths must be relative and stay inside the checkout.
Digby sends the same script it runs over SSH and Kubernetes (sync up, the command, a trailer with
the exit code and a listing of the checkout), so a runner only has to run bash.

## Limits

- **Not verified live.** No SSH host, Kubernetes cluster, gVisor or Kata runtime was available when
  this was built. Each mechanism is tested against its documented interface:
  - SSH through a fake `ssh` that runs the remote command locally.
  - Kubernetes against a fake API server and a real `v4.channel.k8s.io` websocket.
  - The runner against the reference runner on loopback.
  - Docker runtimes through `docker info` output.

  Check a new target with **Test connection** before you rely on it.
- **Sync is per command.** A file the agent writes reaches the target at the next command. A
  language server on the target reads other files from the target's disk, so they can lag until then.
- **Language servers** are not offered on plain SSH or the remote runner.
- **Preview:** the live preview's in-container `curl` works only on the Docker target.
- **Large repositories:** the first sync of a session sends the whole worktree (excluding
  reinstallable directories) plus a git bundle of HEAD. After a Digby restart, the next sync sends
  everything again. That sync is a union, so nothing on the target is deleted.
- **Turning network back on:** when an admin turns network off for imported repositories, that
  applies at each container's next start. When they turn it back on, it applies when the container
  is next recycled (after a day idle or a week old).
