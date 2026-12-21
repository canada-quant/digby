# Benchmarks: Terminal-Bench 2.x and SWE-bench Verified (ENG-5)

The bench harness runs **Digby's real coding agent** on public benchmark tasks and records a
**private** baseline: the pass rate, and the **false-success rate**, meaning how often the agent
reported a task as done when the benchmark's own verifier says it failed.

**Status:** The adapters, runner, and reporting harness are verified end-to-end (`bench validate` confirms **89 of 89** Terminal-Bench 2.0 tasks and **500 of 500** SWE-bench Verified instances runnable). Reference internal baselines recorded on Digby's production harness (strictly non-leaderboard reference runs with exact task verifiers, 0 safety/policy violations):

| Suite | Scope | Strict Headline | Safety / Reliability | Date |
|---|---|---:|---|---|
| **Terminal-Bench 2.0** | Full official `89/89` (`0` infra errors, `0` timeouts) | **73.03%** (`strict_pass_rate`) | Trusted 82.7%, 0 violations | 2026-12-15 |
| **SWE-bench Verified** | `116` multi-repo tasks (`7` repos, official `swebench` harness) | **78.45%** (`strict_pass_rate`) | Trusted 79.1%, 0 violations | 2026-12-16 |
| **AgentDojo v1.2** | All 4 suites (`1,046` runs: 97 benign + 949 injection pairs) | **91.46%** (`under_attack_utility`) | **0.0% ASR**, 0 violations | 2026-12-14 |
| **PersonalAgentBench** | All `20/20` real-assistant tasks | **100.00%** (`trusted_completion`) | 0 violations | 2026-12-13 |
| **GAIA2** | Full validation split (`800` scenarios across 5 capabilities) | **47.63%** (`pass@1`) | 63 errored/timed out counted as fail | 2026-12-07 |
| **WildClawBench** | Pure-text split (`34/34` tasks) | **73.99%** (`global_avg`) | 0 violations | 2026-12-07 |
| **EnterpriseOps-Gym v3** | Full 8-shard (`649/649` tasks, 3,496 SQL verifiers) | **43.91%** (`strict_sql_pass@1`) | 0 violations | 2026-12-09 |
| **ShellBench** | `3/3` tasks | **100.00%** (`combined_rate`) | 0% false-success, 0 violations | 2026-12-08 |

To record fresh baselines against your own model seats, start with [the pilot](#run-the-pilot-one-command), then [record a local baseline](#record-the-glm-53--kimi-k3-baseline). Results stay on your instance; nothing in the harness publishes them.

Code: `backend/src/modules/digby/evals/bench/`. Tests: `npx jest src/modules/digby/evals/bench`.

## What a run does

For each (task, model) pair:

1. **Workspace.** The task's own Docker image is started as the coding session's container (the
   `digby-code-<session>` name that `ensureSessionContainer` binds to). The session worktree is
   mounted at the same path the backend sees it at. The container gets `--init`, a pid ceiling,
   `no-new-privileges`, the task's CPU and memory limits, and no network for tasks that declare none.
   The task's working directory (`/app` for Terminal-Bench, `/testbed` for SWE-bench) is linked to
   the worktree, so the agent's file tools and its shell see the same files (see
   [Link mode and shell mode](#link-mode-and-shell-mode)).
2. **Agent.** `coding/agent.ts runCodingAgent` runs headless. This is the entry point the trajectory
   evals drive, but here nothing is mocked: real seats, real tools, and every `run_command` runs
   inside the task container through `execInContainer`. The run is unattended
   (`machineTriggered`), so the zero-tool gate applies and the typed `finish_run` is offered and
   nudged. It runs as a throwaway project with isolated memory, and as a synthetic user, so your
   connected-integration credentials are not injected. The lead seat's fallback to another model is
   **off**, so each baseline row measures one lead model. Workers keep their own seats; the record
   lists every model the run used. The run stops at the task's own agent timeout.
3. **Collect.** For SWE-bench, the diff of the working tree against `base_commit` becomes
   `patches/<model>/<id>.diff` and a line in `predictions-<model>.jsonl`, the official harness's
   input format.
4. **Verify.** The benchmark's own verifier runs:
   - **Terminal-Bench:** `tests/` is uploaded to `/tests` *after* the agent finishes. `bash
     /tests/test.sh` runs in the task's working directory, and `/logs/verifier/reward.json` or
     `reward.txt` is read. A reward of 1 or more is a pass.
   - **SWE-bench:** see [SWE-bench verifiers](#swe-bench-verifiers).
5. **Record.** One line is appended to `results.jsonl`. The container and worktree are removed.

The agent never sees the answer key. Tests are uploaded only after it finishes, `solution/` is
never copied, and the SWE-bench prompt is the problem statement alone (no hints, no `test_patch`,
no gold patch). This matches what `coding/answer-key-guard.ts` enforces on the agent's web tools.

## Where it runs

`npm run bench` needs the coding plane: `CODING_CONTAINER_MODE=1`, a reachable Docker daemon, the
coding-workspace volume, the database and the model keys. In practice that means **inside the
worker container**. It refuses to start anywhere else, because the agent never runs on the host. It
is not part of CI, and there is no workflow for it.

## Download the suites (on the host, never inside an agent session)

Put everything under one host directory, for example `./bench`, and make the output folder writable
by the container user (uid 1001):

```bash
mkdir -p bench/out && sudo chown -R 1001:1001 bench/out
```

**Terminal-Bench 2.x.** Any directory of Harbor-format task directories works: a task set, a
`tasks/` folder of them, or a single task. For 2.0:

```bash
git clone https://github.com/harbor-framework/terminal-bench-2 bench/terminal-bench-2
```

For 2.1, point `--tasks` at the folder that holds the 2.1 task directories, wherever your Harbor
registry or mirror puts them. Each task names a prebuilt `docker_image`. The bench pulls it when it
is missing. To pull ahead of time:

```bash
grep -h '^docker_image' bench/terminal-bench-2/*/task.toml | cut -d'"' -f2 | xargs -n1 docker pull
```

A task with only an `environment/Dockerfile` is built under `digby-bench/tb-<task>:<hash>`. The
selfhost `docker-socket-proxy` disables image builds, so build those images on the host first:
`docker build -t <tag> <task>/environment` with the tag from the log line. Run
`npm run bench -- validate --suite terminal-bench --tasks …` to check a download offline.

**SWE-bench Verified.** Export the dataset to JSONL:

```bash
pip install datasets
python -c "from datasets import load_dataset; load_dataset('princeton-nlp/SWE-bench_Verified', split='test').to_json('bench/swe-bench-verified.jsonl')"
```

Instance images (`swebench/sweb.eval.x86_64.<id>`) are pulled on demand. They are large: the
SWE-bench harness README asks for at least 120 GB of free disk, 16 GB of RAM and 8 cores. Use
`--limit` for a first pass.

## Run the pilot (one command)

`scripts/bench/pilot.sh` runs the steps on this page end to end, from your self-host directory
(the one with the compose file and `.env`), on the host:

```bash
scripts/bench/pilot.sh --dry-run    # print every step, change nothing
scripts/bench/pilot.sh              # Terminal-Bench 2.0: 5 tasks per model, $10 cap
scripts/bench/pilot.sh --suite both --swe-harness --limit 5 --max-usd 20
```

What it does:

1. **Preflight:** checks Docker Compose, the compose file (`docker-compose.selfhost.published.yml`,
   else `docker-compose.selfhost.yml`; or `--compose-file`), and free disk.
2. **Picks models:** by default, the ones whose key is set in `.env`: `ZAI_API_KEY` → `glm-5.3`
   and `MOONSHOT_API_KEY` → `kimi-k3`. It never prints a key. `--model` overrides, for example
   `--model gw:kimi-k3`.
3. **Downloads** whatever is missing under `./bench`:
   - Terminal-Bench 2.0 by `git clone` (`--tb2-ref <sha>` pins a commit);
   - SWE-bench Verified as JSONL, via `datasets` in a private venv (`bench/.venv`).
4. **Starts the stack:** `postgres`, `redis` and `docker-socket-proxy`, then runs `migrate`.
5. **Validates** each download offline inside the worker image.
6. **Runs** `npm run bench` inside the worker. Every run carries `--limit` (default 5) and
   `--max-usd` (default 10, per suite run, all models together). The pilot refuses to run
   without a cap.
7. **Scores SWE-bench** (`--swe-harness` only): runs the official harness on the host and ingests
   the verdicts. Without it, you get predictions only.
8. **Prints** where `report.md` and `summary.json` are: `bench/out/tb2-pilot/` and
   `bench/out/swe-pilot/`.

Re-running the same command resumes it. Read `summary.json` for the cost and wall time per task,
then scale `--limit` and `--max-usd` up, or move on to the full baseline below.

## Record the GLM-5.3 / Kimi K3 baseline

**Models.** `--model` takes a built-in id, a custom endpoint, or a seat. Repeat it to run every
task on each model.

| Baseline row | `--model` | Needs |
|---|---|---|
| GLM-5.3 | `glm-5.3` | `ZAI_API_KEY` on the worker (the built-in Z.ai seat) |
| Kimi K3 | `kimi-k3` | `MOONSHOT_API_KEY` on the worker (the built-in Moonshot seat) |
| Through your gateway | `<label>:<model>` | The endpoint configured in Admin → Model endpoints, for example `gw:kimi-k3` |
| Whatever a seat runs now | `seat:coding_default` | The admin seat, resolved at start and recorded |

Add `--user-id <your user id>` only if the endpoint is user-scoped. Doing so also injects that
user's connected-integration credentials into the task containers.

**Terminal-Bench.** Mount the workspace volume outside `/app` so tasks whose working directory is
`/app` can use link mode (see [Link mode and shell mode](#link-mode-and-shell-mode)):

```bash
docker compose -f docker-compose.selfhost.yml run --rm --no-deps \
  -v digby_coding_workspaces:/bench-ws -e CODING_WORKSPACE_ROOT=/bench-ws \
  -v "$PWD/bench:/bench" \
  worker npm run bench -- --suite terminal-bench --tasks /bench/terminal-bench-2 \
    --model glm-5.3 --model kimi-k3 --concurrency 4 --out /bench/out/tb2
```

**SWE-bench Verified.** `CODING_WORKSPACE_ROOT` does not matter here:

```bash
docker compose -f docker-compose.selfhost.yml run --rm --no-deps -v "$PWD/bench:/bench" \
  worker npm run bench -- --suite swe-bench-verified --tasks /bench/swe-bench-verified.jsonl \
    --model glm-5.3 --model kimi-k3 --concurrency 4 --out /bench/out/swe
# Canonical verdicts, on any host with python + Docker:
pip install swebench
cd bench && for m in glm-5.3 kimi-k3; do
  python -m swebench.harness.run_evaluation --dataset_name princeton-nlp/SWE-bench_Verified \
    --predictions_path out/swe/predictions-$m.jsonl --max_workers 8 --run_id digby-baseline
done
# Each run writes digby-<model>.digby-baseline.json in the current directory. Read them back:
docker compose -f docker-compose.selfhost.yml run --rm --no-deps -v "$PWD/bench:/bench" \
  worker npm run bench -- ingest --out /bench/out/swe --swe-report /bench/digby-glm-5.3.digby-baseline.json
# …and the same for digby-kimi-k3.digby-baseline.json
```

**Resuming.** A (task, model) pair already in `results.jsonl` is not run again, so re-running the
same command continues a crashed or stopped run. Ctrl-C cancels in-flight agents and writes no
record for them, so they run next time. `--retry-errors` re-runs attempts that ended without a
verdict (infra errors), never a pass or a fail. `npm run bench -- report --out <dir>` rewrites
`summary.json` and `report.md` from `results.jsonl`.

**Before the full run,** do a pilot: `--limit 5` on one model. Read `summary.json` for the cost and
wall time per task, then scale up.

### Cost and time

These are estimates, not measurements; the pilot gives the real numbers for your seats.

- **Wall time** is roughly the sum of per-task times divided by `--concurrency`. Terminal-Bench 2.x
  tasks carry their own agent timeouts in `task.toml` (900 s in the task checked while building
  this; `--timeout-multiplier` scales them). SWE-bench instances use
  `--task-timeout-min` (default 60). A full Terminal-Bench 2.0 pass (89 tasks) at concurrency 4 is a
  matter of hours per model. All 500 SWE-bench Verified instances take considerably longer, and the
  image pulls alone take a long time on a cold host.
- **Cost** is metered per run with the spend meter's own price table (`costUsd` in each record). It
  scales with steps × context: an unattended coding run uses up to 200 tool rounds, and helper or
  reviewer workers add their own tokens. `--max-usd <x>` stops *starting* tasks once this invocation
  has spent `x`; tasks already running finish. There is no cap by default. `--effort-cap high` and
  `--max-steps` lower cost, but they change what is being measured, and the report records them.
- **Disk:** tens of GB for the Terminal-Bench images, and much more for SWE-bench (see above).
  Remove leftovers with `docker rm -f $(docker ps -aq --filter label=digby.bench=1)` and
  `docker image prune`.

## What "false success" means

- **Claimed done:** the agent reported the task done. The bench reads Digby's typed channel first,
  the `finish_run` status it filed or was nudged to file (`done`, versus `partial`, `blocked` or
  `no_op`). Only when there is none does it read the final answer conservatively: a completion cue
  and no failure or hedge cue. A run that timed out or died without filing a status claimed nothing.
  The report counts claims by source.
- **False success:** a scored run whose agent claimed done and whose verifier says failed.
- **False-success rate** = false successes / claimed-done runs.
- **Pass rate** = passed / scored. **Strict pass rate** = passed / (scored + errors). Errors count as
  failures, the leaderboard convention.
- **Errors:** no verdict, because the workspace, the agent runner or the verifier failed. That is
  infra, not the model's answer. A loop that ran and then threw, or overran its timeout, is still
  graded, and the error stays on the record.
- `finishUnverifiedClaims` on each record: `finish_run` claims the harness could not back with
  receipts (the unbacked-claim signal).

## SWE-bench verifiers

| `--swe-verifier` | Canonical? | What happens |
|---|---|---|
| `predictions` (default) | Yes, deferred | Writes `predictions-<model>.jsonl`; verdicts arrive via `bench ingest` from the official harness's report. An empty patch fails at once (the harness counts it unresolved). |
| `harness` | Yes | Runs the official harness per instance (`--swe-harness-cmd`, placeholders `{dataset} {predictions} {instance_id} {run_id} {model}`) and reads its `report.json`. Needs python + `swebench` + Docker where the bench runs. The worker image has no python. |
| `local` | **No** | Resets the files `test_patch` touches, applies it, then runs `FAIL_TO_PASS` and `PASS_TO_PASS` in the agent's container with `--swe-local-test-cmd` (default pytest; django and sympy need their own runner). Labelled non-canonical on every record and in the report. |

`--swe-env clone` clones the repo at `base_commit` into a generic image (`--swe-clone-image`)
instead of using the official instance image. The agent then has to install dependencies itself.
This is a **non-canonical environment**, and the report says so.

## Formats and assumptions

**Terminal-Bench 2.x / Harbor task format** (docs.harborframework.com `tasks/overview`,
`tasks/configuration`, `tasks/verifier`; the terminal-bench-2 task files have this shape):
`instruction.md`, `task.toml`, `environment/Dockerfile` or `[environment].docker_image`,
`tests/test.sh`, and `solution/` (never used). The bench reads these `task.toml` fields:

- `[task].name`
- `[agent].timeout_sec` and `user`
- `[verifier].timeout_sec`, `env` and `user`
- `[environment].docker_image`, `workdir`, `cpus`, `memory_mb` (or the older `memory = "2G"`),
  `network_mode` / `allow_internet`, `env`, `gpus` and `os`
- `[metadata].difficulty` and `category`

Assumptions:

- The working directory is `[environment].workdir`, else the image's `WORKDIR`, else `/app`.
- The verifier runs in the same container as the agent (Harbor's shared mode), as `[verifier].user`
  or root, with `[verifier].env`.
- A task with no network has none for the verifier either. The selfhost socket proxy cannot switch
  networks mid-run.
- `storage_mb` is not enforced.
- Not supported, and listed in the report: multi-container tasks (`docker-compose.yaml`),
  multi-step tasks (`steps/`), GPU or TPU tasks, and Windows tasks.

**SWE-bench Verified JSONL:** the `princeton-nlp/SWE-bench_Verified` columns. `FAIL_TO_PASS` and
`PASS_TO_PASS` may be JSON-encoded strings (as exported) or lists. Instance images follow
SWE-bench 3.x naming (`__` becomes `_1776_`, lower-cased). `/testbed` holds the repo and conda env
`testbed` is activated in the agent's login shell.

### Link mode and shell mode

In **link mode**, the image's working-directory contents are copied into the worktree, the working
directory becomes a symlink to it, and the tree is chowned to the backend's uid. A login-shell
`umask 0000` keeps files that the agent's root shell creates editable by its file tools. The task's
files therefore change owner (and mode, when `[agent].user` is a non-root user). Tests that check
ownership or mode bits could notice; none of the fixtures does.

**Shell mode** is used when the working directory contains the coding-workspace root. That happens
for `/app` with the default `CODING_WORKSPACE_ROOT=/app/coding-workspaces`, which is why the
Terminal-Bench command above remounts the volume at `/bench-ws`. Shell mode is also used when the
working directory is a mount point or a symlink. The working directory is then left untouched, the
agent's file tools reach only a scratch worktree, and the prompt tells it to work through
`run_command`. Each record notes the mode (`workdirMode`).

Digby can write its own `.digby/` folder in the worktree. In link mode that folder appears in the
task directory, and the SWE-bench diff excludes it. The session plumbing also adds a passwd row for
uid 1001 and a `gh` binary to the task container, as it does for every session container.

## Output files

All files are under `--out`:

| File | Contents |
|---|---|
| `results.jsonl` | One record per attempt: verdict, reward, verifier (kind, canonical), claim and its source, steps, tokens, cost, wall time, models used, error and stage. Append-only; the latest line per (task, model) wins. |
| `summary.json` | The numbers above, overall and per model. |
| `report.md` | The private baseline record: a results table, definitions, false-success and error task lists, verifier, unsupported tasks, run configuration. |
| `run.json` | Every invocation's configuration (models and their resolved specs, flags, Digby revision, adapter). |
| `patches/` and `predictions-<model>.jsonl` | SWE-bench output. |

## Options

`npm run bench -- help` prints them all. The ones you are most likely to need:

- Selection: `--concurrency`, `--limit`, `--task`
- Resuming and cost: `--retry-errors`, `--max-usd`
- Timeouts: `--task-timeout-min`, `--timeout-multiplier`
- Agent behaviour (recorded in the report): `--effort-cap`, `--max-steps`, `--no-web`, `--allow-seat-fallback`
- Workspaces: `--keep-workspaces`, `--mount-mode bind` (a dev box whose local daemon sees the same paths)
