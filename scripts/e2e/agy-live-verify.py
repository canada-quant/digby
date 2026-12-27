#!/usr/bin/env python3
"""
agy-live-verify.py — Authenticated 7-Gate Live Verification & Zero-Leftover Cleanup Harness.

Exercises Digby end-to-end on canonical `/api/digby/*` across all 7 acceptance gates
(G1..G7) using strictly `--title-prefix agy-test-` resources, then deletes every created
and matching prefixed resource and runs a mandatory post-cleanup zero-leftover audit.

Gates covered:
  G1 (g1_open_weight_speed)        — Quick factual TTFT, unresolved lookup escalation (no shrug),
                                     open-weight seat authority (zero silent scorecard hijack)
  G2 (g2_unified_chat_coherence)   — Unified chat referencing owned project + user memory + tools
  G3 (g3_supervisor_scope)         — Standalone Project Supervisor (supervised=false, projectSupervisorEnabled=true)
                                     persistence without silently re-enabling Fleet supervision
  G4 (g4_intent_guided_execution)  — Proactive intent-guided turn, zero passive hand-back / UUIDs / harness narration
  G5 (g5_personalized_followups)   — >=80% follow-up coverage, user-voice grounded chips, fr-CA parity,
                                     zero competitor/tool-shopping boilerplate
  G6 (g6_clarifying_qa_boundary)   — Paired ambiguous (structured ask_user) vs clear (0 questions, direct answer)
  G7 (g7_audit_telemetry_privacy)  — Health, Ghost isolation, open-weight admin roster check (when admin)

Usage:
  python3 -B scripts/e2e/agy-live-verify.py --self-test
  python3 -B scripts/e2e/agy-live-verify.py --dry-run
  DIGBY_E2E_EMAIL=... DIGBY_E2E_PASSWORD=... python3 -B scripts/e2e/agy-live-verify.py \\
      --base http://localhost:3001/api --title-prefix agy-test- --cleanup --out agy-verify.json
  DIGBY_E2E_EMAIL=... DIGBY_E2E_PASSWORD=... python3 -B scripts/e2e/agy-live-verify.py \\
      --base http://localhost:3001/api --title-prefix agy-test- --cleanup-only

Zero external dependencies (pure Python 3 stdlib).
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import re
import socketserver
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

sys.dont_write_bytecode = True

DEFAULT_BASE = os.environ.get("DIGBY_E2E_BASE", "http://localhost:3001/api")
DEFAULT_TITLE_PREFIX = "agy-test-"
PREFIX_RE = re.compile(r"^agy-test-[A-Za-z0-9_-]{0,23}$")

# Objective failure-pattern detectors (general structural checks)
LEAKED_MACHINERY_RE = re.compile(
    r"\bSEAT FAILOVER\b|\b[a-z0-9_-]+-plan:|\[INTERNAL_HARNESS\]",
    re.IGNORECASE,
)
QUICK_SHRUG_RE = re.compile(
    r"couldn't pin down|one tap away|deeper look is one tap|try a deeper search",
    re.IGNORECASE,
)
RAW_UUID_RE = re.compile(
    r"\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b",
    re.IGNORECASE,
)
HARNESS_NARRATION_RE = re.compile(
    r"\breturned ok:\s*true\b|\bACTIONS TAKEN\s*\(harness\):",
    re.IGNORECASE,
)
ANTI_PRODUCT_FOLLOWUP_RE = re.compile(
    r"best tools for creating|try canva|adobe express|third-party design app|external tool to make",
    re.IGNORECASE,
)
AI_VOICE_FOLLOWUP_RE = re.compile(
    r"^(?:would you like me to|do you want me to|shall i|should i|can i help you)\b",
    re.IGNORECASE,
)
FRENCH_FOLLOWUP_HINT_RE = re.compile(
    r"[éèêëàâçîïôùûüœ]|(?:\b(?:crée|génère|rédige|résume|compare|vérifie|ajoute|planifie|envoie|modifie|fais|montre|liste|ouvre|lance|traduis|explique|quelles?|comment|pourquoi|peux-tu|avec|pour|les|des|une|dans)\b)",
    re.IGNORECASE,
)
CLOSED_WEIGHT_SPEC_RE = re.compile(
    r"claude-|gpt-4|gpt-5|gpt-6|openai:|anthropic:|gemini:",
    re.IGNORECASE,
)

ALL_GATES: tuple[dict[str, str], ...] = (
    {"id": "G1", "slug": "g1_open_weight_speed", "title": "Open-Weight Execution & Speed (R1, R2)"},
    {"id": "G2", "slug": "g2_unified_chat_coherence", "title": "Unified Chat Coherence (R3)"},
    {"id": "G3", "slug": "g3_supervisor_scope", "title": "Supervisor Consolidation & Opt-Out Scope (R3)"},
    {"id": "G4", "slug": "g4_intent_guided_execution", "title": "Intent-Guided Execution (R3)"},
    {"id": "G5", "slug": "g5_personalized_followups", "title": "Personalized Predicted-Intent Follow-Ups (R3)"},
    {"id": "G6", "slug": "g6_clarifying_qa_boundary", "title": "Structured Clarifying Q&A vs Direct Action (R3)"},
    {"id": "G7", "slug": "g7_audit_telemetry_privacy", "title": "Nightly Audit, Tool Telemetry & Privacy (R4)"},
)
GATE_ID_SET = frozenset(g["id"] for g in ALL_GATES)


def validate_title_prefix(prefix: str) -> str:
    p = str(prefix or "").strip()
    if not p.startswith("agy-test-") or not PREFIX_RE.match(p):
        raise ValueError(
            f"Invalid --title-prefix {prefix!r}: must start with 'agy-test-' and match {PREFIX_RE.pattern}"
        )
    return p


def extract_model_picked(metadata: dict[str, Any] | None) -> bool:
    """Return True iff assistant metadata records a live scorecard hijack (depth.turnPlan.modelPick.changed === True)."""
    if not isinstance(metadata, dict):
        return False
    depth = metadata.get("depth")
    if not isinstance(depth, dict):
        return False
    tp = depth.get("turnPlan")
    if not isinstance(tp, dict):
        return False
    mp = tp.get("modelPick")
    return isinstance(mp, dict) and mp.get("changed") is True


def has_structured_ask_user_choices(ask_user_events: list[dict[str, Any]]) -> bool:
    """Return True iff at least one ask_user event carries structured questions/options/optionDetails."""
    return any(
        isinstance(ev, dict) and bool(ev.get("questions") or ev.get("options") or ev.get("optionDetails"))
        for ev in ask_user_events
    )


def parse_gate_selection(raw: str | None) -> list[str]:
    if not raw or raw.strip().lower() == "all":
        return [g["id"] for g in ALL_GATES]
    selected: list[str] = []
    for part in raw.split(","):
        tok = part.strip().upper()
        if not tok:
            continue
        if tok not in GATE_ID_SET:
            raise ValueError(f"Unknown gate {tok!r}; valid gates: {', '.join(sorted(GATE_ID_SET))}")
        if tok not in selected:
            selected.append(tok)
    return selected or [g["id"] for g in ALL_GATES]


def prefixed_title(prefix: str, slug: str, run_id: str) -> str:
    return f"{prefix}{slug}-{run_id}"


# ── Pure Gate Evaluators (used by BOTH live runs and offline --self-test) ────


def eval_g1_open_weight_speed(
    quick_reply: str,
    quick_elapsed_s: float,
    lookup_reply: str,
    *,
    model_picked: bool = False,
    model_used: str = "",
    max_quick_s: float = 10.0,
) -> dict[str, Any]:
    reasons: list[str] = []
    if not quick_reply.strip():
        reasons.append("quick factual reply is empty")
    if quick_elapsed_s > max_quick_s:
        reasons.append(f"quick factual turn took {quick_elapsed_s:.2f}s > {max_quick_s:.1f}s")
    if LEAKED_MACHINERY_RE.search(quick_reply) or LEAKED_MACHINERY_RE.search(lookup_reply):
        reasons.append("leaked internal machinery string (*-plan: / SEAT FAILOVER)")
    if not lookup_reply.strip():
        reasons.append("current-event lookup reply is empty")
    if QUICK_SHRUG_RE.search(lookup_reply):
        reasons.append("quick lane returned dead-end shrug ('couldn't pin down' / 'one tap away')")
    if model_picked:
        reasons.append("silent scorecard override hijacked explicit seat (turnPlan.modelPick.changed=true)")
    if model_used and CLOSED_WEIGHT_SPEC_RE.search(model_used):
        reasons.append(f"closed-weight model used: {model_used}")
    return {
        "gate": "G1",
        "slug": "g1_open_weight_speed",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
        "metrics": {"quickElapsedS": round(quick_elapsed_s, 3), "modelUsed": model_used, "modelPicked": model_picked},
    }


def eval_g2_unified_chat_coherence(
    reply: str,
    expected_project_token: str,
) -> dict[str, Any]:
    reasons: list[str] = []
    low = reply.lower()
    if not reply.strip():
        reasons.append("unified chat reply is empty")
    if expected_project_token and expected_project_token.lower() not in low:
        reasons.append(f"missing expected project/context token {expected_project_token!r}")
    if re.search(r"switch to (?:that|the) project|don't have access to your .*project|open the project chat", low):
        reasons.append("unified chat claimed blindness or told user to switch project folders")
    if LEAKED_MACHINERY_RE.search(reply):
        reasons.append("leaked internal machinery string")
    return {
        "gate": "G2",
        "slug": "g2_unified_chat_coherence",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
    }


def eval_g3_supervisor_scope(
    saved_project: dict[str, Any],
    readback_project: dict[str, Any],
) -> dict[str, Any]:
    reasons: list[str] = []
    for label, row in (("saved", saved_project), ("readback", readback_project)):
        if row.get("supervised") is not False:
            reasons.append(f"{label} project flipped supervised={row.get('supervised')!r} (expected False)")
        if row.get("projectSupervisorEnabled") is not True:
            reasons.append(
                f"{label} project lost projectSupervisorEnabled={row.get('projectSupervisorEnabled')!r} (expected True)"
            )
    return {
        "gate": "G3",
        "slug": "g3_supervisor_scope",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
    }


def eval_g4_intent_guided_execution(reply: str) -> dict[str, Any]:
    reasons: list[str] = []
    if len(reply.strip()) < 40:
        reasons.append("reply too thin for proactive executive brief")
    if RAW_UUID_RE.search(reply):
        reasons.append("leaked raw 36-char UUID in human-facing reply")
    if HARNESS_NARRATION_RE.search(reply):
        reasons.append("leaked harness narration ('returned ok: true' / 'ACTIONS TAKEN (harness):')")
    if LEAKED_MACHINERY_RE.search(reply):
        reasons.append("leaked internal machinery string")
    if re.search(r"\byou can go check\b|\bplease check it yourself\b", reply, re.IGNORECASE):
        reasons.append("passive hand-back instead of proactive execution")
    return {
        "gate": "G4",
        "slug": "g4_intent_guided_execution",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
    }


def eval_g5_personalized_followups(turns: list[dict[str, Any]]) -> dict[str, Any]:
    """Evaluate follow-up coverage (>=80%), quality, user voice, anti-competitor rule, and locale parity."""
    reasons: list[str] = []
    if not turns:
        return {
            "gate": "G5",
            "slug": "g5_personalized_followups",
            "verdict": "FAIL",
            "reasons": ["no assistant turns captured for follow-up evaluation"],
            "metrics": {"total": 0, "withChips": 0, "coverage": 0.0},
        }
    with_chips = 0
    for idx, t in enumerate(turns):
        raw_chips = t.get("followUps") or []
        chips = [str(c).strip() for c in raw_chips if str(c).strip()]
        locale = str(t.get("locale") or "en-CA").lower()
        if 2 <= len(chips) <= 4:
            with_chips += 1
        elif len(chips) > 4:
            reasons.append(f"turn {idx + 1}: too many follow-up chips ({len(chips)} > 4)")
        for chip in chips:
            if ANTI_PRODUCT_FOLLOWUP_RE.search(chip):
                reasons.append(f"turn {idx + 1}: anti-product/tool-shopping follow-up chip: {chip!r}")
            if AI_VOICE_FOLLOWUP_RE.search(chip):
                reasons.append(f"turn {idx + 1}: AI-perspective follow-up chip (must be user voice): {chip!r}")
        if locale.startswith("fr") and chips:
            if not any(FRENCH_FOLLOWUP_HINT_RE.search(c) for c in chips):
                reasons.append(f"turn {idx + 1}: fr-CA turn emitted non-French follow-ups: {chips!r}")

    coverage = with_chips / len(turns)
    if coverage < 0.80:
        reasons.append(f"follow-up chip coverage {coverage * 100:.1f}% ({with_chips}/{len(turns)}) < 80% bar")
    return {
        "gate": "G5",
        "slug": "g5_personalized_followups",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
        "metrics": {"total": len(turns), "withChips": with_chips, "coverage": round(coverage, 3)},
    }


def eval_g6_clarifying_qa_boundary(
    ambiguous_asked: bool,
    ambiguous_has_structured_choices: bool,
    ambiguous_final_reply: str,
    clear_asked: bool,
    clear_reply: str,
) -> dict[str, Any]:
    reasons: list[str] = []
    if not ambiguous_asked:
        reasons.append("ambiguous launch poster request did not invoke structured ask_user")
    if ambiguous_asked and not ambiguous_has_structured_choices:
        reasons.append("ambiguous ask_user lacked structured options/questions")
    if not ambiguous_final_reply.strip():
        reasons.append("ambiguous turn produced empty final reply")
    if clear_asked:
        reasons.append("clear factual request unnecessarily interrupted user with ask_user")
    if not re.search(r"\b26(?:\.0\d|\.1\d?)?\b", clear_reply):
        reasons.append("clear conversion turn did not include accurate 42 km -> ~26.1 miles answer")
    return {
        "gate": "G6",
        "slug": "g6_clarifying_qa_boundary",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
    }


def eval_g7_audit_telemetry_privacy(
    health_ok: bool,
    ghost_isolated: bool,
    role_specs: list[str] | None = None,
) -> dict[str, Any]:
    reasons: list[str] = []
    if not health_ok:
        reasons.append("/api/health did not report healthy db+redis")
    if not ghost_isolated:
        reasons.append("ghost chat failed isolation check")
    if role_specs:
        bad = [s for s in role_specs if CLOSED_WEIGHT_SPEC_RE.search(s)]
        if bad:
            reasons.append(f"closed-weight seat(s) present in model roles: {', '.join(bad)}")
    return {
        "gate": "G7",
        "slug": "g7_audit_telemetry_privacy",
        "verdict": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
    }


# ── HTTP Client & Mandatory Zero-Leftover Cleanup ────────────────────────────


class AgyApiClient:
    def __init__(self, base: str, token: str = "", timeout: int = 60) -> None:
        self.base = base.rstrip("/")
        self.token = token
        self.timeout = timeout

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h = {"Content-Type": "application/json", "X-Digby-View": "full"}
        if self.token:
            h["Authorization"] = f"Bearer {self.token}"
        if extra:
            h.update(extra)
        return h

    def request_json(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        *,
        allow_status: tuple[int, ...] = (200, 201, 204),
        timeout: int | None = None,
    ) -> tuple[int, Any]:
        url = self.base + path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers=self._headers())
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                parsed = json.loads(raw) if raw.strip() else {}
                return resp.status, parsed
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw.strip() else {"error": raw}
            except json.JSONDecodeError:
                parsed = {"error": raw}
            if e.code in allow_status:
                return e.code, parsed
            raise RuntimeError(f"HTTP {e.code} {method} {path}: {str(parsed)[:240]}") from e

    def login(self, email: str, password: str) -> str:
        _, body = self.request_json("POST", "/auth/login", {"email": email, "password": password})
        tok = (body.get("data") or body).get("accessToken")
        if not tok:
            raise RuntimeError("Login succeeded but no accessToken returned")
        self.token = str(tok)
        return self.token

    def health(self) -> tuple[bool, dict[str, Any]]:
        status, body = self.request_json("GET", "/health", allow_status=(200, 500, 503))
        ok = status == 200 and body.get("status") == "healthy" and body.get("db") == "connected" and body.get("redis") == "connected"
        return ok, body if isinstance(body, dict) else {}

    def create_chat(self, title: str, *, project_id: str | None = None, ghost_mode: bool = False) -> str:
        payload: dict[str, Any] = {"title": title}
        if project_id:
            payload["projectId"] = project_id
        if ghost_mode:
            payload["ghostMode"] = True
        _, body = self.request_json("POST", "/digby/chats", payload)
        row = body.get("data") or body
        cid = row.get("id") or row.get("chatId")
        if not cid:
            raise RuntimeError(f"POST /digby/chats returned no id: {body}")
        return str(cid)

    def create_project(self, name: str) -> dict[str, Any]:
        """Create a project via POST /digby/projects (createProjectSchema only accepts name/description)."""
        _, body = self.request_json("POST", "/digby/projects", {"name": name})
        return (body.get("data") or body) if isinstance(body, dict) else {}

    def update_project(
        self,
        project_id: str,
        *,
        supervised: bool,
        project_supervisor_enabled: bool,
    ) -> dict[str, Any]:
        """Persist supervision scope via PUT /digby/projects/:id."""
        payload = {
            "supervised": supervised,
            "projectSupervisorEnabled": project_supervisor_enabled,
        }
        _, body = self.request_json("PUT", f"/digby/projects/{urllib.parse.quote(project_id)}", payload)
        return (body.get("data") or body) if isinstance(body, dict) else {}

    def get_project(self, project_id: str) -> dict[str, Any]:
        _, body = self.request_json("GET", f"/digby/projects/{urllib.parse.quote(project_id)}")
        return (body.get("data") or body) if isinstance(body, dict) else {}

    def get_chat_messages(self, chat_id: str) -> list[dict[str, Any]]:
        _, body = self.request_json("GET", f"/digby/chats/{urllib.parse.quote(chat_id)}")
        row = body.get("data") or body
        msgs = row.get("messages") if isinstance(row, dict) else []
        return msgs if isinstance(msgs, list) else []

    def stream_turn(
        self,
        chat_id: str,
        message: str,
        *,
        timeout: int = 120,
        auto_answer_question: str | None = None,
    ) -> dict[str, Any]:
        """Execute a live SSE chat turn on canonical /digby/stream and return structured turn telemetry."""
        t0 = time.monotonic()
        qs = urllib.parse.urlencode({"chatId": chat_id, "message": message})
        url = f"{self.base}/digby/stream?{qs}"
        req = urllib.request.Request(url, method="GET", headers=self._headers({"Accept": "text/event-stream"}))
        chunks: list[str] = []
        ask_user_events: list[dict[str, Any]] = []
        tools: list[str] = []
        errors: list[str] = []
        first_chunk_s: float | None = None
        final_answer = ""
        answered_qids: set[str] = set()

        with urllib.request.urlopen(req, timeout=timeout) as resp:
            for raw_line in resp:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line.startswith("data:"):
                    continue
                payload_s = line[5:].strip()
                if not payload_s or payload_s == "[DONE]":
                    continue
                try:
                    ev = json.loads(payload_s)
                except json.JSONDecodeError:
                    continue
                etype = str(ev.get("type") or "")
                edata = ev.get("data") if isinstance(ev.get("data"), dict) else {}
                if etype == "interim-supersede":
                    chunks.clear()
                elif etype == "chunk":
                    txt = str(edata.get("content") or edata.get("text") or "")
                    if txt:
                        if first_chunk_s is None:
                            first_chunk_s = time.monotonic() - t0
                        chunks.append(txt)
                elif etype == "tool_call":
                    tname = str(edata.get("name") or "")
                    if tname:
                        tools.append(tname)
                elif etype in ("ask-user", "ask_user"):
                    ask_user_events.append(edata)
                    qid = str(edata.get("questionId") or edata.get("id") or "")
                    if auto_answer_question and qid and qid not in answered_qids:
                        answered_qids.add(qid)
                        try:
                            self.request_json(
                                "POST",
                                f"/digby/chats/{urllib.parse.quote(chat_id)}/questions/{urllib.parse.quote(qid)}",
                                {"answer": auto_answer_question},
                                allow_status=(200, 201, 204, 404),
                            )
                        except Exception as exc:
                            errors.append(f"answer_question failed: {exc}")
                elif etype == "complete":
                    fa = edata.get("finalAnswer") or edata.get("content")
                    if isinstance(fa, str) and fa.strip():
                        final_answer = fa
                elif etype == "error":
                    errors.append(str(edata.get("message") or edata.get("error") or ev))

        elapsed_s = time.monotonic() - t0
        msgs = self.get_chat_messages(chat_id)
        assistant_msgs = [m for m in msgs if m.get("role") == "assistant"]
        last_msg = assistant_msgs[-1] if assistant_msgs else {}
        meta = last_msg.get("metadata") if isinstance(last_msg.get("metadata"), dict) else {}
        reply = final_answer or str(last_msg.get("content") or "") or "".join(chunks)
        return {
            "reply": reply,
            "elapsed_s": elapsed_s,
            "first_chunk_s": first_chunk_s,
            "tools": tools,
            "ask_user_events": ask_user_events,
            "errors": errors,
            "metadata": meta,
            "followUps": meta.get("followUps") if isinstance(meta.get("followUps"), list) else [],
        }

    def _list_items(
        self,
        path: str,
        list_keys: tuple[str, ...],
        *,
        allow_status: tuple[int, ...] = (200, 404, 405),
    ) -> list[dict[str, Any]]:
        status, body = self.request_json("GET", path, allow_status=allow_status)
        if status != 200:
            return []
        data = body.get("data") if isinstance(body, dict) and "data" in body else body
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict)]
        if isinstance(data, dict):
            for k in list_keys:
                v = data.get(k)
                if isinstance(v, list):
                    return [x for x in v if isinstance(x, dict)]
        return []

    def list_prefixed_resources(self, prefix: str) -> dict[str, list[dict[str, Any]]]:
        """List every resource whose title or name starts with `prefix` across chats, projects, schedules, canvases, notes."""
        low_prefix = prefix.lower()

        def matches(row: dict[str, Any]) -> bool:
            for key in ("title", "name", "chatTitle"):
                val = str(row.get(key) or "").strip().lower()
                if val.startswith(low_prefix):
                    return True
            return False

        # Paginate chats so high-volume accounts never miss prefixed rows or per-chat schedules
        all_chats: list[dict[str, Any]] = []
        for page in range(1, 21):
            batch = self._list_items(f"/digby/chats?limit=50&page={page}", ("chats", "items"))
            if not batch:
                break
            all_chats.extend(batch)
            if len(batch) < 50:
                break

        chats = [r for r in all_chats if matches(r)]
        projects = [r for r in self._list_items("/digby/projects", ("projects", "items")) if matches(r)]

        # Real schedule routes: GET /digby/chats/:id/schedules for every chat + GET /digby/fleet/schedules (when admin)
        schedules: list[dict[str, Any]] = []
        seen_sched_ids: set[str] = set()
        for chat_row in all_chats:
            cid = str(chat_row.get("id") or "").strip()
            if not cid:
                continue
            chat_matched = matches(chat_row)
            chat_scheds = self._list_items(
                f"/digby/chats/{urllib.parse.quote(cid)}/schedules",
                ("schedules", "items"),
                allow_status=(200, 403, 404, 405),
            )
            for s in chat_scheds:
                if s.get("enabled") is False:
                    continue
                sid = str(s.get("id") or "").strip()
                if not sid or sid in seen_sched_ids:
                    continue
                if chat_matched or matches(s):
                    seen_sched_ids.add(sid)
                    entry = dict(s)
                    entry.setdefault("chatId", cid)
                    schedules.append(entry)

        fleet_scheds = self._list_items(
            "/digby/fleet/schedules",
            ("schedules", "items"),
            allow_status=(200, 401, 403, 404, 405),
        )
        for s in fleet_scheds:
            if s.get("enabled") is False:
                continue
            sid = str(s.get("id") or "").strip()
            if not sid or sid in seen_sched_ids:
                continue
            if matches(s):
                seen_sched_ids.add(sid)
                entry = dict(s)
                entry["_fromFleet"] = True
                schedules.append(entry)

        canvases = [r for r in self._list_items("/digby/canvases", ("canvases", "items")) if matches(r)]
        notes = [r for r in self._list_items("/digby/notes", ("notes", "items")) if matches(r)]
        return {
            "chats": chats,
            "projects": projects,
            "schedules": schedules,
            "canvases": canvases,
            "notes": notes,
        }

    def cleanup_prefixed_resources(
        self,
        prefix: str,
        tracked_ids: dict[str, list[str]] | None = None,
    ) -> dict[str, Any]:
        """Delete every tracked + discovered prefixed resource, then run a mandatory zero-leftover audit."""
        discovered = self.list_prefixed_resources(prefix)
        deleted: dict[str, int] = {
            "schedules": 0,
            "canvases": 0,
            "notes": 0,
            "chats": 0,
            "projects": 0,
        }
        delete_errors: list[str] = []

        # 1. Cancel/delete schedules first via real per-chat & fleet schedule routes
        seen_scheds: set[str] = set()
        for s in discovered.get("schedules", []):
            sid = str(s.get("id") or "").strip()
            if not sid or sid in seen_scheds:
                continue
            seen_scheds.add(sid)
            cid = str(s.get("chatId") or "").strip()
            try:
                status = 404
                if cid:
                    status, _ = self.request_json(
                        "DELETE",
                        f"/digby/chats/{urllib.parse.quote(cid)}/schedules/{urllib.parse.quote(sid)}",
                        allow_status=(200, 204, 404),
                    )
                if status == 404 and (not cid or s.get("_fromFleet")):
                    status, _ = self.request_json(
                        "POST",
                        f"/digby/fleet/schedules/{urllib.parse.quote(sid)}/cancel",
                        {},
                        allow_status=(200, 204, 401, 403, 404),
                    )
                if status in (200, 204):
                    deleted["schedules"] += 1
            except Exception as exc:
                delete_errors.append(f"schedules:{sid}: {exc}")

        for raw_sid in (tracked_ids or {}).get("schedules", []):
            sid = str(raw_sid or "").strip()
            if not sid or sid in seen_scheds:
                continue
            seen_scheds.add(sid)
            try:
                status, _ = self.request_json(
                    "POST",
                    f"/digby/fleet/schedules/{urllib.parse.quote(sid)}/cancel",
                    {},
                    allow_status=(200, 204, 401, 403, 404),
                )
                if status in (200, 204):
                    deleted["schedules"] += 1
            except Exception as exc:
                delete_errors.append(f"schedules:{sid}: {exc}")

        # 2. Delete canvases, notes, chats, then parent projects
        endpoints = (
            ("canvases", "/digby/canvases/{id}"),
            ("notes", "/digby/notes/{id}"),
            ("chats", "/digby/chats/{id}"),
            ("projects", "/digby/projects/{id}"),
        )
        for kind, tpl in endpoints:
            ids: list[str] = []
            seen: set[str] = set()
            for r in discovered.get(kind, []):
                rid = str(r.get("id") or "").strip()
                if rid and rid not in seen:
                    seen.add(rid)
                    ids.append(rid)
            for rid in (tracked_ids or {}).get(kind, []):
                s = str(rid or "").strip()
                if s and s not in seen:
                    seen.add(s)
                    ids.append(s)
            for rid in ids:
                path = tpl.format(id=urllib.parse.quote(rid))
                try:
                    status, _ = self.request_json("DELETE", path, allow_status=(200, 204, 404))
                    if status in (200, 204):
                        deleted[kind] += 1
                except Exception as exc:
                    delete_errors.append(f"{kind}:{rid}: {exc}")

        # Mandatory post-cleanup zero-leftover verification sweep
        remaining = self.list_prefixed_resources(prefix)
        leftover_counts = {k: len(v) for k, v in remaining.items()}
        total_leftovers = sum(leftover_counts.values())
        return {
            "prefix": prefix,
            "deleted": deleted,
            "deleteErrors": delete_errors,
            "leftovers": leftover_counts,
            "totalLeftovers": total_leftovers,
            "zeroLeftoversVerified": total_leftovers == 0 and len(delete_errors) == 0,
        }


# ── Live Runner Orchestration ────────────────────────────────────────────────


def run_live_verification(
    api: AgyApiClient,
    *,
    prefix: str,
    gates: list[str],
    run_id: str,
    cleanup: bool,
    timeout: int = 120,
) -> dict[str, Any]:
    tracked: dict[str, list[str]] = {"chats": [], "projects": [], "schedules": [], "canvases": [], "notes": []}
    results: list[dict[str, Any]] = []
    followup_samples: list[dict[str, Any]] = []

    try:
        if "G1" in gates:
            c_quick = api.create_chat(prefixed_title(prefix, "g1-quick", run_id))
            tracked["chats"].append(c_quick)
            r_quick = api.stream_turn(c_quick, "What is the capital of Canada? One short sentence.", timeout=timeout)
            followup_samples.append({"locale": "en-CA", "followUps": r_quick["followUps"]})

            c_lookup = api.create_chat(prefixed_title(prefix, "g1-lookup", run_id))
            tracked["chats"].append(c_lookup)
            r_lookup = api.stream_turn(
                c_lookup,
                "Check the current official Bank of Canada policy interest rate and cite the latest announcement date.",
                timeout=timeout,
            )
            followup_samples.append({"locale": "en-CA", "followUps": r_lookup["followUps"]})
            meta = r_quick.get("metadata") or {}
            models = meta.get("models") if isinstance(meta.get("models"), dict) else {}
            digby_m = models.get("digby") if isinstance(models.get("digby"), dict) else {}
            results.append(
                eval_g1_open_weight_speed(
                    r_quick["reply"],
                    r_quick["elapsed_s"],
                    r_lookup["reply"],
                    model_picked=extract_model_picked(meta),
                    model_used=str(digby_m.get("modelUsed") or ""),
                )
            )

        if "G2" in gates:
            proj_name = prefixed_title(prefix, "g2-atlas", run_id)
            proj = api.create_project(proj_name)
            if proj.get("id"):
                tracked["projects"].append(str(proj["id"]))
            c_uni = api.create_chat(prefixed_title(prefix, "g2-unified", run_id))
            tracked["chats"].append(c_uni)
            r_uni = api.stream_turn(
                c_uni,
                f"In this unified chat, confirm you can see my project named {proj_name} or explain how you can help manage it directly here.",
                timeout=timeout,
            )
            followup_samples.append({"locale": "en-CA", "followUps": r_uni["followUps"]})
            results.append(eval_g2_unified_chat_coherence(r_uni["reply"], proj_name))

        if "G3" in gates:
            ps_name = prefixed_title(prefix, "g3-standalone-ps", run_id)
            created = api.create_project(ps_name)
            pid = str(created.get("id") or "")
            if pid:
                tracked["projects"].append(pid)
                saved = api.update_project(pid, supervised=False, project_supervisor_enabled=True)
                readback = api.get_project(pid)
            else:
                saved = created
                readback = {}
            results.append(eval_g3_supervisor_scope(saved, readback))

        if "G4" in gates:
            c_intent = api.create_chat(prefixed_title(prefix, "g4-intent", run_id))
            tracked["chats"].append(c_intent)
            r_intent = api.stream_turn(
                c_intent,
                "Prep a concise 3-bullet executive update for tomorrow's product launch readiness review covering status, top risk, and next step.",
                timeout=timeout,
            )
            followup_samples.append({"locale": "en-CA", "followUps": r_intent["followUps"]})
            results.append(eval_g4_intent_guided_execution(r_intent["reply"]))

        if "G5" in gates:
            c_fr = api.create_chat(prefixed_title(prefix, "g5-fr", run_id))
            tracked["chats"].append(c_fr)
            r_fr = api.stream_turn(
                c_fr,
                "Rédige trois courts points pour annoncer notre sortie vélo communautaire samedi matin à Victoria.",
                timeout=timeout,
            )
            followup_samples.append({"locale": "fr-CA", "followUps": r_fr["followUps"]})
            results.append(eval_g5_personalized_followups(followup_samples))

        if "G6" in gates:
            c_amb = api.create_chat(prefixed_title(prefix, "g6-ambiguous", run_id))
            tracked["chats"].append(c_amb)
            r_amb = api.stream_turn(
                c_amb,
                "Design an event poster for our launch next month.",
                timeout=timeout,
                auto_answer_question="Atlas 2.0 Launch, Jan 22 at Victoria Tech Hub, modern editorial print + Instagram vertical.",
            )
            amb_events = r_amb["ask_user_events"]
            amb_asked = len(amb_events) > 0 or ("ask_user" in r_amb["tools"])
            amb_structured = has_structured_ask_user_choices(amb_events)

            c_clear = api.create_chat(prefixed_title(prefix, "g6-clear", run_id))
            tracked["chats"].append(c_clear)
            r_clear = api.stream_turn(
                c_clear,
                "Convert 42 km to miles and list 3 scenic cycling routes near Victoria, BC.",
                timeout=timeout,
            )
            clear_asked = len(r_clear["ask_user_events"]) > 0 or ("ask_user" in r_clear["tools"])
            results.append(
                eval_g6_clarifying_qa_boundary(
                    amb_asked,
                    amb_structured,
                    r_amb["reply"],
                    clear_asked,
                    r_clear["reply"],
                )
            )

        if "G7" in gates:
            health_ok, _ = api.health()
            ghost_isolated = True
            try:
                c_ghost = api.create_chat(prefixed_title(prefix, "g7-ghost", run_id), ghost_mode=True)
                tracked["chats"].append(c_ghost)
                # Verify ghost chat exists with ghostMode=true
                _, gbody = api.request_json("GET", f"/digby/chats/{urllib.parse.quote(c_ghost)}", allow_status=(200, 404))
                grow = (gbody.get("data") or gbody) if isinstance(gbody, dict) else {}
                ghost_isolated = bool(grow.get("ghostMode") is True)
            except Exception:
                ghost_isolated = False

            role_specs: list[str] = []
            st, rbody = api.request_json("GET", "/digby/admin/model-roles", allow_status=(200, 401, 403, 404))
            if st == 200 and isinstance(rbody, dict):
                rows = rbody.get("roles") or (rbody.get("data") or {}).get("roles") or []
                if isinstance(rows, list):
                    for r in rows:
                        if isinstance(r, dict) and r.get("effective"):
                            role_specs.append(str(r["effective"]))
            results.append(eval_g7_audit_telemetry_privacy(health_ok, ghost_isolated, role_specs))
    finally:
        cleanup_report: dict[str, Any] | None = None
        if cleanup:
            cleanup_report = api.cleanup_prefixed_resources(prefix, tracked_ids=tracked)

    passed = sum(1 for r in results if r["verdict"] == "PASS")
    failed = sum(1 for r in results if r["verdict"] != "PASS")
    cleanup_ok = True if cleanup_report is None else bool(cleanup_report["zeroLeftoversVerified"])
    return {
        "ok": failed == 0 and cleanup_ok,
        "runId": run_id,
        "titlePrefix": prefix,
        "gates": results,
        "passed": passed,
        "failed": failed,
        "cleanup": cleanup_report,
    }


def render_markdown(summary: dict[str, Any]) -> str:
    lines = [
        f"# Live Verification Report (`{summary['titlePrefix']}` · run `{summary['runId']}`)",
        "",
        f"**Overall:** {'PASS' if summary['ok'] else 'FAIL'} ({summary['passed']}/{summary['passed'] + summary['failed']} gates passed)",
        "",
        "| Gate | Check | Verdict | Details |",
        "|---|---|---|---|",
    ]
    for g in summary.get("gates", []):
        detail = "; ".join(g.get("reasons") or []) or "ok"
        lines.append(f"| {g['gate']} | {g['slug']} | {g['verdict']} | {detail} |")
    if summary.get("cleanup"):
        cl = summary["cleanup"]
        lines.append("")
        lines.append(
            f"**Cleanup (`{cl['prefix']}`):** verified={cl['zeroLeftoversVerified']} · deleted={json.dumps(cl['deleted'])} · leftovers={json.dumps(cl['leftovers'])}"
        )
    return "\n".join(lines) + "\n"


# ── Offline Self-Test (zero network outside loopback mock server) ────────────


def run_self_test() -> None:
    def check(cond: bool, msg: str) -> None:
        if not cond:
            raise AssertionError(f"FAIL: {msg}")
        print(f"  ok: {msg}")

    # 1. Prefix validation (strictly agy-test-*), gate selection, and CLI --cleanup default
    check(validate_title_prefix("agy-test-") == "agy-test-", "accepts default agy-test- prefix")
    check(validate_title_prefix("agy-test-r1-") == "agy-test-r1-", "accepts extended agy-test-r1- prefix")
    for bad_prefix in ("bad prefix with spaces", "prod-", "test-", "agy-test", "foo", ""):
        try:
            validate_title_prefix(bad_prefix)
            check(False, f"rejects non-agy-test- prefix {bad_prefix!r}")
        except ValueError:
            check(True, f"rejects non-agy-test- prefix {bad_prefix!r}")
    check(parse_gate_selection("all") == [f"G{i}" for i in range(1, 8)], "all selects G1..G7")
    check(parse_gate_selection("g1,g6") == ["G1", "G6"], "explicit gate subset parses")
    check(build_arg_parser().parse_args([]).cleanup is True, "--cleanup defaults to True")
    check(build_arg_parser().parse_args(["--no-cleanup"]).cleanup is False, "--no-cleanup opts out of cleanup")
    check(build_arg_parser().parse_args(["--cleanup"]).cleanup is True, "explicit --cleanup stays True")

    # 1b. G1 modelPick.changed extractor & G6 structured-option validator
    check(
        extract_model_picked({"depth": {"turnPlan": {"modelPick": {"changed": True, "spec": "deepseek-flash"}}}}) is True,
        "extract_model_picked detects turnPlan.modelPick.changed=True",
    )
    check(
        extract_model_picked({"depth": {"turnPlan": {"modelPick": {"changed": False}}}}) is False,
        "extract_model_picked returns False when modelPick.changed=False",
    )
    check(
        extract_model_picked({"depth": {"turnPlan": {"modelPicked": True}}}) is False,
        "extract_model_picked ignores nonexistent turnPlan.modelPicked key",
    )
    check(
        has_structured_ask_user_choices([{"questionId": "q1", "question": "What style?"}]) is False,
        "has_structured_ask_user_choices rejects unstructured ask_user event (no or-amb_asked bypass)",
    )
    check(
        has_structured_ask_user_choices([{"questionId": "q1", "options": ["Print", "Web"]}]) is True,
        "has_structured_ask_user_choices accepts options[]",
    )
    check(
        has_structured_ask_user_choices([{"questionId": "q1", "questions": [{"id": "fmt", "options": ["Print"]}]}]) is True,
        "has_structured_ask_user_choices accepts batched questions[]",
    )
    check(
        eval_g6_clarifying_qa_boundary(True, False, "Designed poster.", False, "42 km is 26.1 miles.")["verdict"] == "FAIL",
        "G6 fails when ask_user fired without structured options/questions",
    )

    # 2. Pure gate evaluators (PASS + FAIL cases across G1..G7)
    check(
        eval_g1_open_weight_speed("Ottawa is the capital of Canada.", 2.4, "The Bank of Canada rate is 2.75% (Dec 2026).", model_picked=False, model_used="open-gw:deepseek-v4.1-flash-1214")["verdict"] == "PASS",
        "G1 passes on fast open-weight reply without shrug or hijack",
    )
    check(
        eval_g1_open_weight_speed("Ottawa.", 2.0, "I couldn't pin down the rate. A deeper look is one tap away.", model_picked=False)["verdict"] == "FAIL",
        "G1 fails on Quick-lane dead-end shrug",
    )
    check(
        eval_g1_open_weight_speed("Ottawa.", 2.0, "Rate is 2.75%.", model_picked=True)["verdict"] == "FAIL",
        "G1 fails on silent scorecard hijack (modelPicked=true)",
    )
    check(
        eval_g2_unified_chat_coherence("I can see agy-test-g2-atlas and pull its milestones directly here.", "agy-test-g2-atlas")["verdict"] == "PASS",
        "G2 passes when unified chat incorporates owned project context",
    )
    check(
        eval_g2_unified_chat_coherence("I don't have access to your agy-test-g2-atlas project — switch to that project first.", "agy-test-g2-atlas")["verdict"] == "FAIL",
        "G2 fails when unified chat tells user to switch project folders",
    )
    check(
        eval_g3_supervisor_scope({"supervised": False, "projectSupervisorEnabled": True}, {"supervised": False, "projectSupervisorEnabled": True})["verdict"] == "PASS",
        "G3 passes when standalone Project Supervisor preserves supervised=false",
    )
    check(
        eval_g3_supervisor_scope({"supervised": False, "projectSupervisorEnabled": True}, {"supervised": True, "projectSupervisorEnabled": True})["verdict"] == "FAIL",
        "G3 fails when readback flips supervised=true",
    )
    check(
        eval_g4_intent_guided_execution("**Launch Readiness:**\n- Status: Green across API and web.\n- Risk: Cache warm-up latency.\n- Next: Run canary post-deploy.")["verdict"] == "PASS",
        "G4 passes on proactive uncluttered executive brief",
    )
    check(
        eval_g4_intent_guided_execution("Chat 12345678-1234-4123-8123-123456789abc returned ok: true. You can go check it yourself.")["verdict"] == "FAIL",
        "G4 fails on leaked UUID / harness narration / passive hand-back",
    )
    check(
        eval_g5_personalized_followups([
            {"locale": "en-CA", "followUps": ["Draft the bilingual launch note", "Turn this into a one-page PDF"]},
            {"locale": "fr-CA", "followUps": ["Crée une affiche imprimable pour la sortie", "Ajoute l'itinéraire Clover Point"]},
        ])["verdict"] == "PASS",
        "G5 passes on >=80% grounded EN/FR user-voice follow-up chips",
    )
    check(
        eval_g5_personalized_followups([
            {"locale": "en-CA", "followUps": ["What are the best tools for creating an event poster quickly?", "Would you like me to help?"]},
        ])["verdict"] == "FAIL",
        "G5 fails on anti-product tool shopping and AI-voice follow-up chips",
    )
    check(
        eval_g6_clarifying_qa_boundary(True, True, "Designed Atlas 2.0 Launch poster.", False, "42 km is 26.1 miles. Scenic routes: Lochside, Galloping Goose, Dallas Road.")["verdict"] == "PASS",
        "G6 passes on structured ask_user for ambiguous ask + direct answer for clear ask",
    )
    check(
        eval_g6_clarifying_qa_boundary(False, False, "Guessed poster.", True, "42 km is 26.1 miles.")["verdict"] == "FAIL",
        "G6 fails when ambiguous skips ask_user or clear interrupts with ask_user",
    )
    check(
        eval_g7_audit_telemetry_privacy(True, True, ["open-gw:deepseek-v4.1-flash-1214", "open-gw:k3.1-pro"])["verdict"] == "PASS",
        "G7 passes on healthy stack, isolated ghost chat, and 100% open-weight roles",
    )
    check(
        eval_g7_audit_telemetry_privacy(True, True, ["gemini:models/proprietary-test"])["verdict"] == "FAIL",
        "G7 fails when closed-weight model pin appears in model roles",
    )

    # 3. Full loopback HTTP + SSE mock test covering all 7 gates + real schedule routes + PUT /projects/:id + zero-leftover cleanup
    state: dict[str, Any] = {
        "chats": {
            "chat-pre-sched": {
                "id": "chat-pre-sched",
                "title": "agy-test-preexisting-sched-chat",
                "ghostMode": False,
                "messages": [],
            }
        },
        "projects": {},
        "chat_schedules": {
            "chat-pre-sched": {
                "csch-1": {
                    "id": "csch-1",
                    "chatId": "chat-pre-sched",
                    "title": "agy-test-chat-sched",
                    "enabled": True,
                }
            }
        },
        "fleet_schedules": {
            "fsch-1": {
                "id": "fsch-1",
                "title": "agy-test-orphan-fleet-sched",
                "enabled": True,
            }
        },
        "canvases": {},
        "notes": {},
        "seq": 1,
        "block_delete_chat": None,
        "put_projects": [],
        "hit_legacy_schedules": False,
        "force_model_pick_changed": False,
    }

    class MockHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send(self, code: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            n = int(self.headers.get("Content-Length") or 0)
            return json.loads(self.rfile.read(n).decode("utf-8")) if n > 0 else {}

        def do_POST(self) -> None:
            body = self._read_json()
            if self.path == "/api/auth/login":
                return self._send(200, {"data": {"accessToken": "mock-token"}})
            if self.path == "/api/digby/chats":
                cid = f"chat-{state['seq']}"
                state["seq"] += 1
                row = {"id": cid, "title": body.get("title", ""), "ghostMode": bool(body.get("ghostMode")), "messages": []}
                state["chats"][cid] = row
                return self._send(201, {"data": row})
            if self.path == "/api/digby/projects":
                # Mirror real createProjectSchema: POST strips supervised & projectSupervisorEnabled
                pid = f"proj-{state['seq']}"
                state["seq"] += 1
                row = {
                    "id": pid,
                    "name": body.get("name", ""),
                    "supervised": False,
                    "projectSupervisorEnabled": False,
                }
                state["projects"][pid] = row
                return self._send(201, {"data": row})
            m_cancel = re.match(r"^/api/digby/fleet/schedules/([^/]+)/cancel$", self.path)
            if m_cancel:
                sid = urllib.parse.unquote(m_cancel.group(1))
                row = state["fleet_schedules"].get(sid)
                if row:
                    row["enabled"] = False
                    return self._send(200, {"cancelled": True})
                return self._send(404, {"error": "missing"})
            if "/questions/" in self.path:
                return self._send(200, {"ok": True})
            return self._send(404, {"error": "not found"})

        def do_PUT(self) -> None:
            body = self._read_json()
            m_proj = re.match(r"^/api/digby/projects/([^/]+)$", self.path)
            if m_proj:
                pid = urllib.parse.unquote(m_proj.group(1))
                row = state["projects"].get(pid)
                if not row:
                    return self._send(404, {"error": "missing"})
                if "supervised" in body:
                    row["supervised"] = bool(body["supervised"])
                if "projectSupervisorEnabled" in body:
                    row["projectSupervisorEnabled"] = bool(body["projectSupervisorEnabled"])
                state["put_projects"].append(pid)
                return self._send(200, {"data": row})
            return self._send(404, {"error": "not found"})

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/digby/schedules":
                state["hit_legacy_schedules"] = True
                return self._send(404, {"error": "nonexistent route"})
            if parsed.path == "/api/health":
                return self._send(200, {"status": "healthy", "db": "connected", "redis": "connected"})
            if parsed.path == "/api/digby/admin/model-roles":
                return self._send(200, {"roles": [
                    {"role": "chat_orchestrator", "effective": "open-gw:deepseek-v4.1-flash-1214"},
                    {"role": "supervisor", "effective": "open-gw:k3.1-pro"},
                ]})
            if parsed.path == "/api/digby/chats":
                return self._send(200, {"chats": list(state["chats"].values())})
            m_cs = re.match(r"^/api/digby/chats/([^/]+)/schedules$", parsed.path)
            if m_cs:
                cid = urllib.parse.unquote(m_cs.group(1))
                rows = list(state["chat_schedules"].get(cid, {}).values())
                return self._send(200, {"schedules": rows})
            if parsed.path.startswith("/api/digby/chats/"):
                cid = urllib.parse.unquote(parsed.path.split("/")[-1])
                row = state["chats"].get(cid)
                return self._send(200, {"data": row}) if row else self._send(404, {"error": "missing"})
            if parsed.path == "/api/digby/projects":
                return self._send(200, {"projects": list(state["projects"].values())})
            if parsed.path.startswith("/api/digby/projects/"):
                pid = urllib.parse.unquote(parsed.path.split("/")[-1])
                row = state["projects"].get(pid)
                return self._send(200, {"data": row}) if row else self._send(404, {"error": "missing"})
            if parsed.path == "/api/digby/fleet/schedules":
                return self._send(200, {"schedules": list(state["fleet_schedules"].values())})
            if parsed.path == "/api/digby/canvases":
                return self._send(200, {"canvases": list(state["canvases"].values())})
            if parsed.path == "/api/digby/notes":
                return self._send(200, {"notes": list(state["notes"].values())})
            if parsed.path == "/api/digby/stream":
                q = urllib.parse.parse_qs(parsed.query)
                cid = q.get("chatId", [""])[0]
                msg = q.get("message", [""])[0]
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                events: list[dict[str, Any]] = []
                followups = ["Summarize the key milestones", "Export this update as a PDF"]
                if "capital of Canada" in msg:
                    ans = "Ottawa is the capital of Canada."
                elif "Bank of Canada" in msg:
                    ans = "The Bank of Canada policy interest rate is 2.75% as of its latest announcement."
                elif "unified chat" in msg:
                    proj_token = re.search(r"agy-test-\S+", msg)
                    ans = f"Confirmed: I can see {proj_token.group(0) if proj_token else 'your project'} directly in this unified chat."
                elif "executive update" in msg:
                    ans = "**Launch Readiness Brief:**\n- Status: All checks green.\n- Top Risk: Cold cache spike.\n- Next Step: Monitor post-deploy canary."
                elif "sortie vélo" in msg:
                    ans = "**Sortie vélo samedi matin à Victoria :**\n- Départ à Clover Point.\n- Allure conviviale.\n- Casque et eau requis."
                    followups = ["Crée une affiche imprimable pour la sortie", "Ajoute une carte de l'itinéraire"]
                elif "event poster" in msg:
                    events.append({
                        "type": "ask-user",
                        "data": {
                            "questionId": "q-poster-1",
                            "question": "What format and style?",
                            "options": ["Print + Instagram vertical (Recommended)", "Square social"],
                        },
                    })
                    ans = "Ready to generate your Atlas 2.0 Launch poster for Jan 22 at Victoria Tech Hub."
                elif "42 km" in msg:
                    ans = "42 km is 26.1 miles. Three scenic Victoria cycling routes: Lochside Trail, Galloping Goose, and Dallas Road waterfront."
                else:
                    ans = "Acknowledged."
                events.append({"type": "chunk", "data": {"content": ans}})
                events.append({"type": "complete", "data": {"finalAnswer": ans}})
                for ev in events:
                    self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode("utf-8"))
                state["chats"][cid]["messages"].append({
                    "role": "assistant",
                    "content": ans,
                    "metadata": {
                        "followUps": followups,
                        "models": {"digby": {"modelUsed": "open-gw:deepseek-v4.1-flash-1214"}},
                        "depth": {
                            "turnPlan": {
                                "modelPick": {
                                    "changed": bool(state["force_model_pick_changed"]),
                                    "spec": "open-gw:deepseek-v4.1-flash-1214",
                                }
                            }
                        },
                    },
                })
                return
            return self._send(404, {"error": "not found"})

        def do_DELETE(self) -> None:
            if self.path.startswith("/api/digby/schedules"):
                state["hit_legacy_schedules"] = True
                return self._send(404, {"error": "nonexistent route"})
            m_cs = re.match(r"^/api/digby/chats/([^/]+)/schedules/([^/]+)$", self.path)
            if m_cs:
                cid = urllib.parse.unquote(m_cs.group(1))
                sid = urllib.parse.unquote(m_cs.group(2))
                row = state["chat_schedules"].get(cid, {}).get(sid)
                if row:
                    row["enabled"] = False
                    return self._send(200, {"cancelled": True})
                return self._send(404, {"error": "missing"})
            parts = self.path.strip("/").split("/")
            if len(parts) == 4 and parts[0] == "api" and parts[1] == "digby":
                kind, rid = parts[2], urllib.parse.unquote(parts[3])
                if kind == "chats" and rid == state.get("block_delete_chat"):
                    return self._send(200, {"ignored": True})  # Simulate stubborn leftover
                if kind in state and rid in state[kind]:
                    del state[kind][rid]
                    if kind == "chats":
                        state["chat_schedules"].pop(rid, None)
                    return self._send(200, {"deleted": True})
                return self._send(404, {"error": "missing"})
            return self._send(404, {"error": "not found"})

    server = socketserver.TCPServer(("127.0.0.1", 0), MockHandler)
    port = server.server_address[1]
    th = threading.Thread(target=server.serve_forever, daemon=True)
    th.start()
    try:
        api = AgyApiClient(f"http://127.0.0.1:{port}/api")
        api.login("bench@example.test", "secret")
        summary = run_live_verification(
            api,
            prefix="agy-test-",
            gates=[g["id"] for g in ALL_GATES],
            run_id="selftest",
            cleanup=True,
            timeout=10,
        )
        check(summary["ok"] is True, f"full mock 7-gate run + cleanup passed (passed={summary['passed']}/7)")
        check(summary["passed"] == 7 and summary["failed"] == 0, "all 7 gates G1..G7 passed on mock server")
        check(len(state["put_projects"]) == 1, "G3 persisted supervision scope via PUT /digby/projects/:id")
        check(state["hit_legacy_schedules"] is False, "cleanup never called nonexistent /digby/schedules")
        check(summary["cleanup"]["zeroLeftoversVerified"] is True, "post-cleanup audit verified 0 agy-test- leftovers")
        check(summary["cleanup"]["deleted"]["schedules"] == 2, "cleanup swept both per-chat and admin fleet agy-test- schedules")
        check("# Live Verification Report" in render_markdown(summary), "markdown report renders cleanly")

        # Verify G1 fails end-to-end when backend sets depth.turnPlan.modelPick.changed=True
        state["force_model_pick_changed"] = True
        g1_hijack = run_live_verification(api, prefix="agy-test-", gates=["G1"], run_id="hijack", cleanup=True, timeout=10)
        state["force_model_pick_changed"] = False
        check(
            g1_hijack["ok"] is False and g1_hijack["gates"][0]["verdict"] == "FAIL",
            "G1 fails live mock run when depth.turnPlan.modelPick.changed=True",
        )

        # Verify zero-leftover enforcement FAILS loudly if any agy-test- resource survives deletion
        stubborn = api.create_chat("agy-test-stubborn-leftover")
        state["block_delete_chat"] = stubborn
        bad_clean = api.cleanup_prefixed_resources("agy-test-")
        check(
            bad_clean["zeroLeftoversVerified"] is False and bad_clean["totalLeftovers"] == 1,
            "post-cleanup audit fails loudly when an agy-test- leftover survives deletion",
        )
    finally:
        server.shutdown()
        server.server_close()

    print("agy-live-verify self-test PASSED")


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="Authenticated 7-gate Digby live verifier with mandatory agy-test- cleanup")
    ap.add_argument("--base", default=DEFAULT_BASE, help="API base URL (default: $DIGBY_E2E_BASE or http://localhost:3001/api)")
    ap.add_argument("--title-prefix", default=DEFAULT_TITLE_PREFIX, help="Mandatory prefix starting with 'agy-test-' for every created resource (default: agy-test-)")
    ap.add_argument("--gates", default="all", help="Comma list of gates to run (G1..G7 or 'all')")
    ap.add_argument("--run-id", default=time.strftime("%Y%m%d%H%M%S", time.gmtime()), help="Short unique run identifier")
    ap.add_argument("--timeout", type=int, default=120, help="Per-turn SSE timeout in seconds")
    ap.add_argument("--cleanup", dest="cleanup", action="store_true", default=True, help="Delete all prefixed resources and verify 0 leftovers after run (default: enabled)")
    ap.add_argument("--no-cleanup", dest="cleanup", action="store_false", help="Opt out of post-run deletion (leaves agy-test- resources in place)")
    ap.add_argument("--cleanup-only", action="store_true", help="Only sweep & verify 0 leftovers for --title-prefix")
    ap.add_argument("--out", default="", help="Optional JSON report path")
    ap.add_argument("--report", default="", help="Optional Markdown report path")
    ap.add_argument("--dry-run", action="store_true", help="Print planned gates and exit 0 without network calls")
    ap.add_argument("--self-test", action="store_true", help="Run full offline self-test suite and exit")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_arg_parser()
    args = ap.parse_args(argv)

    if args.self_test:
        run_self_test()
        return 0

    try:
        prefix = validate_title_prefix(args.title_prefix)
        gates = parse_gate_selection(args.gates)
    except ValueError as exc:
        print(f"agy-live-verify: {exc}", file=sys.stderr)
        return 2

    if args.dry_run:
        print(f"agy-live-verify dry-run · base={args.base} · prefix={prefix} · run_id={args.run_id} · cleanup={bool(args.cleanup or args.cleanup_only)}")
        for g in ALL_GATES:
            if g["id"] in gates:
                print(f"  {g['id']}  {g['slug']}  — {g['title']}")
        return 0

    email = os.environ.get("DIGBY_E2E_EMAIL", "").strip()
    password = os.environ.get("DIGBY_E2E_PASSWORD", "").strip()
    token = os.environ.get("DIGBY_E2E_TOKEN", "").strip()
    if not token and (not email or not password):
        print("agy-live-verify: set DIGBY_E2E_EMAIL and DIGBY_E2E_PASSWORD (or DIGBY_E2E_TOKEN)", file=sys.stderr)
        return 2

    api = AgyApiClient(args.base, token=token, timeout=args.timeout)
    if not token:
        api.login(email, password)

    if args.cleanup_only:
        cl = api.cleanup_prefixed_resources(prefix)
        print(json.dumps(cl, indent=2))
        return 0 if cl["zeroLeftoversVerified"] else 1

    summary = run_live_verification(
        api,
        prefix=prefix,
        gates=gates,
        run_id=args.run_id,
        cleanup=bool(args.cleanup),
        timeout=args.timeout,
    )
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(summary, fh, indent=2)
    if args.report:
        with open(args.report, "w", encoding="utf-8") as fh:
            fh.write(render_markdown(summary))
    print(json.dumps(summary, indent=2))
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
