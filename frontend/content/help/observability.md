# Observability: OpenTelemetry and Langfuse export

Digby keeps its own telemetry inside the app: the `loop_metrics` table, the
`app_error_logs` table and the admin panels. This page covers sending that
telemetry to tools you already run as well:

- **OpenTelemetry (OTLP/HTTP JSON).** Traces, metrics and logs go to an
  OpenTelemetry Collector. From there they can reach Grafana Tempo,
  Prometheus/Mimir, Loki, Jaeger, or any backend that speaks OTLP.
- **Langfuse.** Each model call becomes a Langfuse *generation* and each chat
  turn or coding run becomes a Langfuse *trace*, sent through Langfuse's public
  ingestion API.

Both exporters are **off by default**. Nothing is sent, no timer runs and no
socket opens until you set a destination. Neither exporter needs an extra npm
package: the exporter is a few hundred lines in `backend/src/utils/telemetry/`,
so it also works on an air-gapped install with nothing more to load.

## Turning it on

Set the variables in `.env`. The self-host compose files forward them to both
the backend and the worker. Then restart the stack.

| Variable | Default | What it does |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset (off) | Base URL of your collector's OTLP/HTTP receiver, e.g. `http://otel-collector:4318`. `/v1/traces`, `/v1/metrics` and `/v1/logs` are appended. |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | `k=v,k2=v2` headers sent with every export, for example a collector auth header. Values are URL-decoded. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | `5000` | The deadline for each export request, in ms. It covers the whole exchange, so a slow collector cannot hold an export open. |
| `OTEL_SERVICE_NAME` | `digby-backend` | `service.name` for the web process. The worker reports `<name>-worker`, or `digby-worker` when this is unset. |
| `OTEL_RESOURCE_ATTRIBUTES` | none | `k=v,k2=v2` extra resource attributes, e.g. `deployment.environment=prod`. |
| `OTEL_TRACES_SAMPLER` | ratio | `always_on`, `always_off`, `traceidratio` or `parentbased_traceidratio`. |
| `OTEL_TRACES_SAMPLER_ARG` | `1` | The trace-id ratio, from 0 to 1. `0.1` keeps one trace in ten. Metrics are never sampled. |
| `OTEL_TRACES_EXPORTER` / `OTEL_METRICS_EXPORTER` / `OTEL_LOGS_EXPORTER` | otlp | Set one to `none` to switch off just that signal. |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | How often cumulative metrics are exported, in ms. The minimum is 1000. |
| `OTEL_EXPORT_USER_IDS` | unset | `true` exports raw user ids. Left unset, user ids are exported as a salted hash (see [Privacy defaults](#privacy-defaults)). |
| `LANGFUSE_HOST` | unset (off) | Your Langfuse URL, e.g. `http://langfuse-web:3000`. |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | unset | The project's API keys, from Langfuse → Settings → API keys. All three Langfuse values must be set. |
| `LANGFUSE_CAPTURE_CONTENT` | `false` | `true` also exports prompt and completion text, scrubbed. Content is never exported for ghost chats or kid accounts. |

Only the standard OpenTelemetry variables listed above are read. The exporter
does not load the OpenTelemetry SDK, so SDK-only settings such as the `OTEL_BSP_*`
batch knobs have no effect.

### Checking that it works

Open **Account → Admin → Jobs → Observability**. The card shows:

- whether OTLP is configured and running, the endpoint **host** (never the
  full URL or header values), the signals that are on, and the sample ratio;
- the time of the last successful export and of the last failed one, with a
  short reason such as `HTTP 503`, `ECONNREFUSED` or `timeout`;
- the queue depth and how many records were dropped;
- whether Langfuse is configured and whether content capture is on.

The card reports the **web process**, which answers the admin route. The
worker runs its own exporter with the same settings, so check it at the
collector as `service.name = digby-worker`.

## What is exported

### Traces (spans)

| Span | Kind | Attributes |
|---|---|---|
| `GET /api/crossmodel/chats/:id` | SERVER | `http.request.method`, `http.route`, `http.response.status_code`, `enduser.id` (hashed). The span is named after the **route template**, never the raw path, so chat ids, query strings and e-mails do not appear in span names. |
| `chat.turn` / `coding.run` | INTERNAL | `digby.run.kind`, `digby.run.id`, `session.id`, `enduser.id` (hashed), `digby.run.outcome` |
| `chat <model>` | CLIENT | GenAI semantic conventions: `gen_ai.operation.name`, `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons`. Digby adds `digby.gen_ai.seat` (lead, cross_checker, coder, utility, …), `digby.gen_ai.cost_usd`, `digby.gen_ai.latency_ms`, `digby.gen_ai.usage_estimated` and `error.type`. |
| `execute_tool <name>` | INTERNAL | `gen_ai.tool.name`, `digby.tool.outcome` (ok, error, denied), `digby.tool.duration_ms`. Tool arguments and results are never exported. Tools from user-added MCP servers are reported as `mcp`, because their server names are chosen by users. |

A chat turn, its model calls and its tool calls share one trace and nest under
the HTTP request that started them. Health and drain probes are not traced.

Digby ignores an incoming `traceparent` header. Because the API is public, a
caller must not be able to choose a trace id or force sampling.

### Metrics (cumulative)

| Metric | Type | Attributes |
|---|---|---|
| `http.server.request.duration` (s) | histogram | method, route template, status code. The histogram count is the request count. |
| `gen_ai.client.operation.duration` (s) | histogram | system, model, seat, `error.type` |
| `gen_ai.client.token.usage` ({token}) | histogram | system, model, seat, `gen_ai.token.type` (input or output) |
| `digby.gen_ai.cost` ({USD}) | counter | system, model, seat. List-price spend from `coding/cost.ts`: an indicator, not an invoice. |
| `digby.tool.duration` (s) | histogram | tool name, outcome |
| `digby.run.duration` (s) | histogram | run kind, outcome |
| `digby.loop_metric.events` / `digby.loop_metric.value` | counter | the `loop_metrics` kind (and unit), so every in-app loop metric is also a counter in your metrics backend |

Metrics never carry a user id, a session id or a run id.

### Logs

Records at `info` level and above go to `/v1/logs` with `severityNumber`, a
scrubbed body, and the trace and span ids of the request or run that logged
them. Only a short allowlist of metadata keys is exported (`source`,
`logClass`, `runId`, `sessionId`, `chatId`, `code`, `status`, `kind`, `stage`,
`provider`, `model`, `tool`, `service`). Arbitrary log metadata is never
exported. Records logged while handling a ghost chat or a kid account are not
exported; they stay in `app_error_logs` as before.

### Langfuse

- **Trace**: one per chat turn or coding run, `name` `chat.turn` or `coding.run`,
  `sessionId` = the chat id, `userId` = the hashed user id, tags `digby` plus the
  kind, and metadata with the run id, outcome and duration. The trace id is the
  OpenTelemetry trace id, so a Langfuse trace and a Tempo trace can be looked
  up from each other.
- **Generation**: one per model call. It carries the model, start and end time,
  `usageDetails`/`usage` with input and output tokens, `costDetails`, and
  metadata with the seat, provider, finish reason and latency. `input` and
  `output` (the scrubbed transcript tail and the completion) are included only
  with `LANGFUSE_CAPTURE_CONTENT=true`.

## Privacy defaults

- **No message text in attributes.** The instrumented code passes only ids,
  counts, names and outcomes. As a backstop, keys that look like content
  (`prompt`, `content`, `message`, `args`, `result`, …) are dropped.
- **No credentials or e-mails.** Every attribute, log body and opt-in content
  string passes through the scrubber. It masks URL credentials, every secret
  shape known to the shared scanner (`platform/secret-scan.ts`),
  `Authorization` / `Cookie` / API-key headers, bearer and basic credentials,
  JWTs, long opaque tokens and e-mail addresses. Keys named like a credential
  or a person (`authorization`, `cookie`, `password`, `api_key`, `email`, …)
  are dropped entirely.
- **User ids are hashed.** The exported form is `u_` followed by 24 hex
  characters of HMAC-SHA256, keyed off this instance's `JWT_SECRET`. It is
  stable across restarts and servers, so dashboards can count distinct users,
  but it cannot be reversed without the secret. Set `OTEL_EXPORT_USER_IDS=true`
  to export raw ids.
- **Ghost chats export nothing beyond anonymous aggregate metrics.** A ghost
  turn produces no span, log record, Langfuse trace or generation. Its model
  calls still count towards the token, cost and latency histograms, which never
  carry a user or session id. This applies to a guest's per-send ghost flag and
  to a stored ghost chat, even when ghost mode is switched off instance-wide.
  A chat switched back from ghost mode is treated the same while any of its
  most recent 80 messages (the window its prompts are built from) was written
  in ghost mode.
- **Kid accounts.** Content is never exported for a Digby Kids account, even
  with content capture on, and log records from a kid account's requests stay
  in the app. Spans and generations still record usage and timing.
- **Content capture is opt-in.** With `LANGFUSE_CAPTURE_CONTENT=true`, Langfuse
  receives the last 20 messages of the prompt (role plus scrubbed text; images
  and tool-call payloads become placeholders) and the completion, capped at
  32,000 characters each. Content never goes to an OTLP attribute.

## Sovereign profile

With `MODEL_PROFILE=sovereign`, an exporter only sends to a host you run:

- a host on your own network: a compose or Kubernetes service name such as
  `otel-collector` or `langfuse-web`, `localhost`, a private, link-local or
  CGNAT address, or a name ending in `.internal`, `.local`, `.lan`,
  `.home.arpa`, `.svc` or `.cluster.local`;
- or a host listed in `SOVEREIGN_EGRESS_ALLOW_HOSTS`. Use this when you run a
  collector under a public DNS name.

Anything else is refused at startup. You get **one** warning per exporter
naming the host and the fix, the exporter stays off, and no request is ever
made. A hosted model API host is refused even when it is on your network,
unless you allow-list it. That is the egress guard's own rule, and the guard
also wraps the exporter's requests. A hosted Langfuse Cloud or SaaS collector
is therefore refused by default on a sovereign install. Allow-list it only if
your data-residency review permits it.

## Example: OpenTelemetry Collector + Grafana Tempo, Prometheus and Loki

Add an override file next to your compose file. The services join the stack's
`digby-network`, so the backend reaches the collector by its service name.

```yaml
# docker-compose.observability.yml
services:
  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.114.0
    command: ["--config=/etc/otelcol/config.yaml"]
    volumes:
      - ./otel-collector.yaml:/etc/otelcol/config.yaml:ro
    networks: [digby-network]
  tempo:
    image: grafana/tempo:2.6.1
    command: ["-config.file=/etc/tempo.yaml"]
    volumes:
      - ./tempo.yaml:/etc/tempo.yaml:ro
    networks: [digby-network]
  prometheus:
    image: prom/prometheus:v2.55.1
    command: ["--config.file=/etc/prometheus/prometheus.yml"]
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
    networks: [digby-network]
  loki:
    image: grafana/loki:3.3.0
    networks: [digby-network]
  grafana:
    image: grafana/grafana:11.3.1
    ports: ["127.0.0.1:3001:3000"]
    networks: [digby-network]
```

```yaml
# otel-collector.yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch: {}
exporters:
  otlp/tempo:
    endpoint: tempo:4317
    tls: { insecure: true }
  prometheus:
    endpoint: 0.0.0.0:8889
  otlphttp/loki:
    endpoint: http://loki:3100/otlp
service:
  pipelines:
    traces:  { receivers: [otlp], processors: [batch], exporters: [otlp/tempo] }
    metrics: { receivers: [otlp], processors: [batch], exporters: [prometheus] }
    logs:    { receivers: [otlp], processors: [batch], exporters: [otlphttp/loki] }
```

Point Prometheus at `otel-collector:8889` and add Tempo, Prometheus and Loki as
Grafana data sources. Then set:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
```

and start everything:

```bash
docker compose -f docker-compose.selfhost.yml -f docker-compose.observability.yml up -d
```

The compose file Digby ships is not changed by any of this. The override is
yours, and every image in it is pinned. On an air-gapped install, load those
images the same way you loaded Digby's.

Some useful queries:

- p95 model latency by seat:
  `histogram_quantile(0.95, sum by (le, digby_gen_ai_seat) (rate(gen_ai_client_operation_duration_seconds_bucket[5m])))`
- spend per model:
  `sum by (gen_ai_request_model) (increase(digby_gen_ai_cost_USD_total[1d]))`.
  The exact series name depends on your collector's Prometheus naming
  settings.
- tokens per day: `sum(increase(gen_ai_client_token_usage_sum[1d]))`

## Example: self-hosted Langfuse

Run Langfuse from its own published compose file. Version 3 needs Postgres,
ClickHouse, Redis and S3-compatible storage, and Langfuse's file sets all of
them up. Then connect its network to Digby's:

```bash
# in your Langfuse checkout
docker compose up -d
# Digby's network is named <compose project>_digby-network (`docker network ls` lists it)
docker network connect digby_digby-network langfuse-langfuse-web-1
```

Create a project in the Langfuse UI, copy its keys into Digby's `.env`, and
restart:

```bash
LANGFUSE_HOST=http://langfuse-langfuse-web-1:3000
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
# LANGFUSE_CAPTURE_CONTENT=true   # only if your privacy review allows prompt / completion text
```

A single-label container name counts as part of your network, so this works
under the sovereign profile without allow-listing anything.

## Behaviour and limits

- **It never slows down a request.** Spans and log records go into a bounded
  in-memory queue of 2,048 records per signal. They are flushed every 5 s, or
  as soon as 256 are waiting. When the queue is full, the oldest record is
  dropped and counted. A failed export drops its batch, and there is no
  retry. Metrics are cumulative, so the next successful export carries the
  same totals and a failed metric export loses nothing.
- **Export failures are rate-limited.** At most one warning per signal every
  5 minutes, tagged `logClass: external`. The warning names a short reason and
  never the URL or headers.
- **Graceful shutdown flushes the queues.** The web process allows 3 s, inside
  its 25 s forced-exit bound. The worker allows 5 s, after its drain.
- **Each signal can be switched off** with `OTEL_<SIGNAL>_EXPORTER=none`.
  Langfuse is independent of the OpenTelemetry settings and does not use the
  OTLP sampler: every model call is sent.
