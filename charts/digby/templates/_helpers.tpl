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

{{/* Postgres connection pieces, shared by backend/worker/migrate. */}}
{{- define "digby.databaseUrl" -}}
{{- printf "postgresql://digby:%s@%s-postgres:5432/digby?schema=public" (default "digby" .Values.postgres.password) (include "digby.fullname" .) }}
{{- end }}

{{- define "digby.redisUrl" -}}
{{- printf "redis://%s-redis:6379" (include "digby.fullname" .) }}
{{- end }}