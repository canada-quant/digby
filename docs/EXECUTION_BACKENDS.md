# Pluggable Coding Execution Backends (`docker` | `ssh` | `daytona` | `modal`)

By default, Digby runs coding session commands inside local Docker / Podman containers (`CODING_EXECUTION_BACKEND=docker`). For self-hosted instances — including small VPS hosts or Digby Lite installations without a local Docker daemon — you can point coding command execution at a remote host or serverless hibernating sandbox:

| Backend | `CODING_EXECUTION_BACKEND` | Best for | Auto-hibernate |
| --- | --- | --- | --- |
| **Docker / Podman** (default) | `docker` | Full self-host stack with local Docker socket | Idle container reaper |
| **Remote SSH** | `ssh` | Homelab servers, GPU workstations, or dedicated dev VMs | Persistent workspace |
| **Daytona** | `daytona` | Managed cloud sandboxes without running local Docker | Built-in (`DAYTONA_AUTO_STOP_MIN`) |
| **Modal** | `modal` | Serverless Python/Linux sandboxes that sleep when idle | Built-in (`MODAL_IDLE_TIMEOUT_SEC`) |

## 1. Remote SSH (`CODING_EXECUTION_BACKEND=ssh`)

Digby invokes `ssh` directly (`execFile`, never a local shell) with `BatchMode=yes` and **`StrictHostKeyChecking=yes` always enforced**. Populate your known hosts file (`ssh-keyscan -p <port> <host> >> <known_hosts>`) before enabling.

```env
CODING_EXECUTION_BACKEND=ssh
CODING_SSH_HOST=dev@homelab.example.internal
CODING_SSH_PORT=22
CODING_SSH_KEY_PATH=/run/secrets/digby_ssh_ed25519
CODING_SSH_KNOWN_HOSTS=/run/secrets/known_hosts
CODING_SSH_WORKSPACE_ROOT=/srv/digby-workspaces
CODING_SSH_CONNECT_TIMEOUT_SEC=15
```

## 2. Daytona Serverless Sandboxes (`CODING_EXECUTION_BACKEND=daytona`)

Sandboxes are created per session with `autoStopInterval` and automatically woken on demand when a hibernated sandbox receives a new command.

```env
CODING_EXECUTION_BACKEND=daytona
DAYTONA_API_URL=https://app.daytona.io/api
DAYTONA_API_KEY=<your-daytona-api-key>
DAYTONA_TARGET=us
DAYTONA_IMAGE=daytonaio/sandbox:latest
DAYTONA_AUTO_STOP_MIN=15
```

## 3. Modal Serverless Sandboxes (`CODING_EXECUTION_BACKEND=modal`)

Deploy the reference Modal sandbox bridge included in this repository (`scripts/selfhost/modal-sandbox-bridge.py`):

```bash
pip install modal
modal secret create digby-sandbox-auth \
  MODAL_BRIDGE_TOKEN_ID=<your-token-id> \
  MODAL_BRIDGE_TOKEN_SECRET=<your-token-secret>
modal deploy scripts/selfhost/modal-sandbox-bridge.py
```

Then configure Digby:

```env
CODING_EXECUTION_BACKEND=modal
MODAL_SANDBOX_ENDPOINT=https://<org>--digby-sandbox-bridge.modal.run
MODAL_TOKEN_ID=<your-token-id>
MODAL_TOKEN_SECRET=<your-token-secret>
MODAL_APP_NAME=digby-sandbox
MODAL_IDLE_TIMEOUT_SEC=900
```

## Security notes

- Sessions requesting local Docker-only isolation (`network: 'off'` or gVisor `runsc`) fail closed if routed to a remote backend that cannot enforce that runtime posture.
- All backend API keys and SSH credentials stay on the server and are never exposed to model output (existing outbound credential scrubbing applies to every command result).
