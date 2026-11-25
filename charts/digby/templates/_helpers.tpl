{{/*
Helpers for the Digby chart.
*/}}

{{/* Chart name/labels — the standard boilerplate. */}}
{{- define "digby.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "digby.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "digby.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "digby.labels" -}}
helm.sh/chart: {{ include "digby.chart" . }}
{{ include "digby.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: digby
{{- end }}

{{- define "digby.selectorLabels" -}}
app.kubernetes.io/name: {{ include "digby.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
digby.image — render an air-gap image reference.

Takes a dict: { image: <{repository, tag, digest}>, root: $ }

RENDERS `<repository>:<tag>`. WHY NOT `repo@sha256:…` — the Option A correction
(fold docs/AIRGAP_GATE_FINDINGS_2026-11-07.md, gate run 42405267592): the bundle
is loaded with `docker load`, and an image saved by a digest ref is restored
WITHOUT a RepoTags entry, so it can only be referenced by a bare image ID. A
`repo@sha256:…` reference then never resolves on the customer's host, and the
pod sits in ImagePullBackOff while every byte is in fact present.
The tag is the reference a load can actually satisfy; `imagePullPolicy: Never`
is what forbids the cluster from reaching a registry, and the sha256 digest is
still REQUIRED and still validated below — it is the recorded integrity anchor
(manifest.json / SHA256SUMS) and must never be silently dropped.

FAILS THE TEMPLATE when the digest is empty or is not a sha256, or when the tag
is missing/"latest". A `required` failure at `helm template` time is a build
error; the same mistake at runtime is a customer's install hanging on a
registry call that can never succeed.
*/}}
{{- define "digby.image" -}}
{{- $img := .image -}}
{{- $repository := required (printf "images.%s.repository is required — an air-gapped install cannot resolve a tag without a repository." .name) $img.repository -}}
{{- $digest := required (printf "images.%s.digest is required — the digest is the bundle's integrity anchor." .name) $img.digest -}}
{{- $tag := required (printf "images.%s.tag is required — the tag is the reference docker load restores." .name) $img.tag -}}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" $digest) -}}
{{- fail (printf "images.%s.digest=%q is not sha256:<64 hex>; the digest is the integrity anchor and cannot be a tag" .name $digest) -}}
{{- end -}}
{{- if or (eq $tag "latest") (not (regexMatch "^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$" $tag)) -}}
{{- fail (printf "images.%s.tag=%q is not an acceptable pinned tag (and must not be latest)" .name $tag) -}}
{{- end -}}
{{- printf "%s:%s" $repository $tag -}}
{{- end }}

{{/* Service account name. */}}
{{- define "digby.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "digby.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* The Secret that holds the postgres password (key: postgres-password). */}}
{{- define "digby.postgresSecretName" -}}
{{- default (printf "%s-postgres" (include "digby.fullname" .)) .Values.postgres.existingSecret }}
{{- end }}

{{/*
Postgres connection pieces, shared by backend/worker/relay/migrate.

THE PASSWORD COMES FROM THE SECRET, NOT FROM VALUES (chart 1.1.0). The URL
used to interpolate `.Values.postgres.password` (default "digby"), so an
operator who set `postgres.existingSecret` got a postgres initialised with the
Secret's password and an app connecting with "digby" — a guaranteed auth
failure. `$(DIGBY_DB_PASSWORD)` is Kubernetes dependent-variable expansion: the
kubelet substitutes the value of the env entry declared just before it (see
digby.databaseEnv), so the Secret is the one source of truth. The password must
be URL-safe (hex is); postgres.password is checked for that at render time.

`sslmode=disable` IS LOAD-BEARING (chart 1.1.0): backend/src/config/database.ts
turns TLS ON unless the URL says sslmode=disable, and the in-chart postgres has
no TLS, so the backend could never connect ("The server does not support SSL
connections") and /api/health stayed 503. The compose files carry the same flag.
*/}}
{{- define "digby.databaseUrl" -}}
{{- printf "postgresql://digby:$(DIGBY_DB_PASSWORD)@%s-postgres:5432/digby?sslmode=disable" (include "digby.fullname" .) }}
{{- end }}

{{/* The two env entries every DB client needs, in dependency order. */}}
{{- define "digby.databaseEnv" -}}
{{- if and .Values.postgres.password (not (regexMatch "^[A-Za-z0-9._~-]+$" .Values.postgres.password)) }}
{{- fail "postgres.password must be URL-safe ([A-Za-z0-9._~-]); it is placed in DATABASE_URL unescaped. Generate one with: openssl rand -hex 24" }}
{{- end }}
- name: DIGBY_DB_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "digby.postgresSecretName" . }}
      key: postgres-password
- name: DATABASE_URL
  value: {{ include "digby.databaseUrl" . | quote }}
{{- end }}

{{- define "digby.redisUrl" -}}
{{- printf "redis://%s-redis:6379" (include "digby.fullname" .) }}
{{- end }}

{{/*
digby.appEnv — the env compose hardcodes for every app process and the chart
used to omit (chart 1.1.0). Without DIGBY_INSTANCE=selfhost the backend treats
itself as the PRODUCTION Digby instance (instance-targets.ts isProdInstance):
the self-host isolation guards are disarmed and /api/health drops `revision`.
*/}}
{{- define "digby.appEnv" -}}
- name: NODE_ENV
  value: production
- name: DIGBY_INSTANCE
  value: selfhost
{{- end }}

{{/*
digby.teamsBotEnv — agents in Microsoft Teams channels (SUP-3,
docs/TEAMS_BOT.md), backend AND worker like compose. Same render-only-when-set
rule as observability: the app id and tenant id are identifiers and may be
values here; the app secret is a credential, so it comes from a Secret key
(appSecretRef) or from the env Secret, never a plain value.
*/}}
{{- define "digby.teamsBotEnv" -}}
{{- $b := (.Values.teams | default dict).bot | default dict -}}
{{- with $b.appId }}
- name: TEAMS_BOT_APP_ID
  value: {{ . | quote }}
{{- end }}
{{- with $b.appSecretRef }}
{{- if .name }}
- name: TEAMS_BOT_APP_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .key | default "teams-bot-app-secret" }}
{{- end }}
{{- end }}
{{- with $b.tenantId }}
- name: TEAMS_BOT_TENANT_ID
  value: {{ . | quote }}
{{- end }}
{{- end }}

{{/*
digby.meetingsEnv — agents in meetings (SUP-4, docs/MEETINGS.md), backend AND
worker like compose (the worker runs the calendar auto-join and the transcript
retention sweep). Render-only-when-set. transcriptRetentionDays: empty = the
backend default (90); 0 is a real value (keep transcripts), so it is tested
for emptiness rather than truthiness, and anything but a whole number fails
the render.
*/}}
{{- define "digby.meetingsEnv" -}}
{{- $m := .Values.meetings | default dict -}}
{{- if $m.disabled }}
- name: MEETINGS_DISABLED
  value: "1"
{{- end }}
{{- if $m.audioFallbackEnabled }}
- name: MEETINGS_AUDIO_FALLBACK_ENABLED
  value: "1"
{{- end }}
{{- $days := $m.transcriptRetentionDays -}}
{{- if and (not (kindIs "invalid" $days)) (ne (toString $days) "") }}
{{- if not (regexMatch "^[0-9]+$" (toString $days)) }}
{{- fail "meetings.transcriptRetentionDays must be a whole number of days (0 = keep transcripts; empty = the default, 90)" }}
{{- end }}
- name: MEETINGS_TRANSCRIPT_RETENTION_DAYS
  value: {{ toString $days | quote }}
{{- end }}
{{- end }}

{{/*
digby.telephonyEnv — phone calls and texts (SUP-7, docs/TELEPHONY.md), backend
AND worker like compose (the worker runs the voicemail retries and the
transcript retention). Render-only-when-set, like the blocks above: identifiers
(the provider, the Twilio account SID, the Telnyx public key, connection and
messaging profile ids, the public URL) may be values here; the Twilio auth token
and the Telnyx API key are credentials, so they come from a Secret key
(authTokenRef / apiKeyRef) or from the env Secret, never a plain value.
transcriptRetentionDays: empty = the backend default (90); 0 keeps them; anything
but a whole number fails the render.
*/}}
{{- define "digby.telephonyEnv" -}}
{{- $t := .Values.telephony | default dict -}}
{{- $tw := $t.twilio | default dict -}}
{{- $tx := $t.telnyx | default dict -}}
{{- with $t.provider }}
{{- if not (has . (list "twilio" "telnyx")) }}
{{- fail "telephony.provider must be twilio or telnyx (empty = off)" }}
{{- end }}
- name: TELEPHONY_PROVIDER
  value: {{ . | quote }}
{{- end }}
{{- with $t.publicUrl }}
- name: TELEPHONY_PUBLIC_URL
  value: {{ . | quote }}
{{- end }}
{{- $days := $t.transcriptRetentionDays -}}
{{- if and (not (kindIs "invalid" $days)) (ne (toString $days) "") }}
{{- if not (regexMatch "^[0-9]+$" (toString $days)) }}
{{- fail "telephony.transcriptRetentionDays must be a whole number of days (0 = keep transcripts; empty = the default, 90)" }}
{{- end }}
- name: TELEPHONY_TRANSCRIPT_RETENTION_DAYS
  value: {{ toString $days | quote }}
{{- end }}
{{- with $tw.accountSid }}
- name: TWILIO_ACCOUNT_SID
  value: {{ . | quote }}
{{- end }}
{{- with $tw.authTokenRef }}
{{- if .name }}
- name: TWILIO_AUTH_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .key | default "twilio-auth-token" }}
{{- end }}
{{- end }}
{{- with $tx.apiKeyRef }}
{{- if .name }}
- name: TELNYX_API_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .key | default "telnyx-api-key" }}
{{- end }}
{{- end }}
{{- with $tx.publicKey }}
- name: TELNYX_PUBLIC_KEY
  value: {{ . | quote }}
{{- end }}
{{- with $tx.connectionId }}
- name: TELNYX_CONNECTION_ID
  value: {{ . | quote }}
{{- end }}
{{- with $tx.messagingProfileId }}
- name: TELNYX_MESSAGING_PROFILE_ID
  value: {{ . | quote }}
{{- end }}
{{- end }}

{{/*
digby.airgapEnv — air-gap mode (AGT-7, docs/CONNECTORS.md), backend AND worker
like compose (the worker runs the cloud work sync, which air-gap mode turns
off). DIGBY_AIRGAP=1 tells Digby this instance has no route to the internet:
connector templates that call a vendor's cloud or download a package when they
start are hidden and refused, and work sync and phone features are off.
Render-only-when-set: with airgap.enabled off nothing is rendered, so a
DIGBY_AIRGAP=1 kept in the env Secret still applies (an explicit EMPTY entry
would override it, the observability rule).
*/}}
{{- define "digby.airgapEnv" -}}
{{- if (.Values.airgap | default dict).enabled }}
- name: DIGBY_AIRGAP
  value: "1"
{{- end }}
{{- end }}

{{/*
digby.skillRegistrySigningKeySecret — the Secret holding the skill registry's
signing key (skillRegistry.signingKeyRef.name), or "" when none is set. Shared
by digby.skillRegistryEnv and the volume the backend template mounts, so the
env entry and the mount are always rendered together.
*/}}
{{- define "digby.skillRegistrySigningKeySecret" -}}
{{- $s := .Values.skillRegistry | default dict -}}
{{- (($s.signingKeyRef | default dict).name | default "") -}}
{{- end }}

{{/*
digby.skillRegistryEnv — the signed skill registry (ENG-20, docs/SELF_HOST.md
"Skill registry"), backend AND worker like compose (the worker verifies a
registry skill when an agent loads it). Render-only-when-set, like the blocks
above.

The SIGNING key is an ed25519 private key, so it comes from a Secret key
(signingKeyRef), never a plain value: a value would sit in the Helm release
record, readable with `helm get values`. It is MOUNTED as a file at
/etc/digby/skill-registry/signing-key.pem and DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE
points at it (the form SELF_HOST.md prefers; registry-keys.ts re-reads the file,
so an updated Secret reaches the pods without a restart). The inline
DIGBY_SKILL_REGISTRY_SIGNING_KEY is never rendered, and a `signingKey` value
fails the render instead of being silently ignored.

The TRUSTED keys are other publishers' PUBLIC keys, so they may be a value
here, like the Telnyx public key: a string of comma- or newline-separated
`label=key` entries or PEM blocks, or a list of them (joined with newlines).
*/}}
{{- define "digby.skillRegistryEnv" -}}
{{- $s := .Values.skillRegistry | default dict -}}
{{- if $s.signingKey }}
{{- fail "skillRegistry.signingKey is not supported: the signing key is a private key, so it comes from a Secret key (skillRegistry.signingKeyRef), never a plain value" }}
{{- end }}
{{- if include "digby.skillRegistrySigningKeySecret" . }}
- name: DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE
  value: /etc/digby/skill-registry/signing-key.pem
{{- end }}
{{- $tk := $s.trustedKeys -}}
{{- if kindIs "slice" $tk }}
{{- $tk = join "\n" $tk }}
{{- else if not (or (kindIs "invalid" $tk) (kindIs "string" $tk)) }}
{{- fail "skillRegistry.trustedKeys must be a string or a list of strings (label=key entries or PEM public keys)" }}
{{- end }}
{{- with $tk }}
- name: DIGBY_SKILL_REGISTRY_TRUSTED_KEYS
  value: {{ . | quote }}
{{- end }}
{{- end }}

{{/*
digby.mcpConnectorsEnv — wires `<NAME>_MCP_URL` on backend and worker to the
consolidated `mcp-connectors` Service (`http://<fullname>-mcp-connectors:8000/<name>/mcp`)
for every connector enabled under `mcp.connectors.*` (docs/MCP_GATEWAY.md).
Render-only-when-enabled: when none are enabled nothing is emitted, so any
operator-supplied URL in the env Secret is never overridden.
*/}}
{{- define "digby.mcpConnectorsEnv" -}}
{{- $fullname := include "digby.fullname" . -}}
{{- $c := (.Values.mcp | default dict).connectors | default dict -}}
{{- range $name := list "google" "github" "x" "slack" "asana" "discord" -}}
{{- if index $c $name }}
- name: {{ printf "%s_MCP_URL" (upper $name) }}
  value: {{ printf "http://%s-mcp-connectors:8000/%s/mcp" $fullname $name | quote }}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
digby.observabilityEnv — SEC-6 exporter wiring (docs/OBSERVABILITY.md). Every
entry renders only when its value is set: an explicit `env:` entry beats
`envFrom:`, so rendering an EMPTY value would silently switch off an exporter
the operator configured in the env Secret.
*/}}
{{- define "digby.observabilityEnv" -}}
{{- $o := .Values.observability | default dict -}}
{{- $otlp := $o.otlp | default dict -}}
{{- $lf := $o.langfuse | default dict -}}
{{- with $otlp.endpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ . | quote }}
{{- end }}
{{- with $otlp.headersSecretRef }}
{{- if .name }}
- name: OTEL_EXPORTER_OTLP_HEADERS
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .key | default "otlp-headers" }}
{{- end }}
{{- end }}
{{- with $lf.host }}
- name: LANGFUSE_HOST
  value: {{ . | quote }}
{{- end }}
{{- with $lf.secretRef }}
{{- if .name }}
- name: LANGFUSE_PUBLIC_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .publicKeyKey | default "public-key" }}
- name: LANGFUSE_SECRET_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .secretKeyKey | default "secret-key" }}
{{- end }}
{{- end }}
{{- if $lf.captureContent }}
- name: LANGFUSE_CAPTURE_CONTENT
  value: "true"
{{- end }}
{{- end }}

{{/*
digby.ldapEnv — LDAP sign-in wiring (docs/LDAP.md), web process only. Same
render-only-when-set rule as observability. The CA bundle is mounted by the
backend template at /etc/digby/ldap/ when caSecretRef.name is set.
*/}}
{{- define "digby.ldapEnv" -}}
{{- $l := .Values.ldap | default dict -}}
{{- with $l.url }}
- name: LDAP_URL
  value: {{ . | quote }}
{{- end }}
{{- if $l.startTls }}
- name: LDAP_STARTTLS
  value: "true"
{{- end }}
{{- if $l.allowInsecure }}
- name: LDAP_ALLOW_INSECURE
  value: "true"
{{- end }}
{{- with $l.bindDn }}
- name: LDAP_BIND_DN
  value: {{ . | quote }}
{{- end }}
{{- with $l.bindPasswordSecretRef }}
{{- if .name }}
- name: LDAP_BIND_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .key | default "ldap-bind-password" }}
{{- end }}
{{- end }}
{{- with $l.searchBase }}
- name: LDAP_SEARCH_BASE
  value: {{ . | quote }}
{{- end }}
{{- with $l.userFilterAttr }}
- name: LDAP_USER_FILTER_ATTR
  value: {{ . | quote }}
{{- end }}
{{- with $l.emailAttr }}
- name: LDAP_EMAIL_ATTR
  value: {{ . | quote }}
{{- end }}
{{- with $l.adminGroupDn }}
- name: LDAP_ADMIN_GROUP_DN
  value: {{ . | quote }}
{{- end }}
{{- with $l.allowedGroupDn }}
- name: LDAP_ALLOWED_GROUP_DN
  value: {{ . | quote }}
{{- end }}
{{- with $l.caSecretRef }}
{{- if .name }}
- name: LDAP_CA_FILE
  value: /etc/digby/ldap/ca.crt
{{- end }}
{{- end }}
{{- end }}