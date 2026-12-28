#!/usr/bin/env python3
"""
queue-attachments-api-e2e.py — Live API end-to-end verification for mid-stream
message queueing, multi-image attachment durability, image-only sends, queue
cancellation, drain continuity, and authoritative settled `pendingMessages: []`.

Zero external dependencies (Python 3 stdlib only).

Scenario covered (11 live assertions):
  1. Upload 3 distinct synthetic RGB PNG swatches via `{api_prefix}/upload`.
  2. Start Turn 1 (streaming) in a temporary `agy-test-` chat.
  3. While Turn 1 is actively streaming:
     a) Queue Q1 with 2 images (red + blue) -> assert FIRST SSE frame is `queued`
        with ZERO preceding `routing` frame (`q1_no_routing_before_queued`).
     b) Immediately GET `{api_prefix}/chats/:id` -> assert `pendingMessages` has Q1
        with `metadata.attachments` carrying both images + resolved `fileId`s
        (`pending_has_both_images_with_fileIds`).
     c) Immediately GET `{api_prefix}/chats/:id/queue` -> assert Q1 has `attachments`
        carrying both images + resolved `fileId`s
        (`queue_endpoint_has_both_images_with_fileIds`).
     d) Queue Q2 with EMPTY text (`""`) + 1 image (green) -> assert HTTP 200 + `queued`
        with ZERO HTTP 400 (`q2_image_only_queued_no_400`).
     e) Cancel Q2 via POST `{api_prefix}/chats/:id/queue/:id/cancel` -> assert HTTP 200
        (`q2_cancelled_cleanly`).
  4. Wait for Turn 1 `complete` -> assert `queuedCount >= 1`
     (`turn1_complete_reported_queuedCount`).
  5. Poll GET `{api_prefix}/chats/:id` while Q1 drains and runs Turn 2 -> assert Q1
     never vanishes between `pendingMessages` and `messages`
     (`q1_never_vanished_during_drain`).
  6. Once settled:
     - Assert Q1's persisted user message carries both `metadata.attachments` with
       resolved `fileId`s (`q1_persisted_has_both_fileIds`).
     - Assert Turn 2's assistant reply identified both red and blue images and did
       not leak cancelled Q2's green swatch (`turn2_saw_red_and_blue_images`).
     - Assert cancelled Q2 was never executed (`q2_not_executed_after_cancel`).
     - Assert `GET /chats/:id` returns authoritative `"pendingMessages": []`
       (`settled_pending_messages_empty_array`).
  7. Always delete the temporary `agy-test-` chat in `finally` (unless `--keep`).

Usage:
  python3 scripts/e2e/queue-attachments-api-e2e.py [--base-url http://localhost:3000] [--api-prefix /api/digby]

Credentials (checked in order):
  1. DIGBY_TEST_EMAIL / DIGBY_TEST_PASSWORD
  2. DIGBY_E2E_EMAIL / DIGBY_E2E_PASSWORD
  3. ~/.config/digby-qa/digby-user.env (or --creds-file / DIGBY_QA_CREDS_FILE)
"""

import argparse
import json
import os
import re
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

DEFAULT_BASE_URL = "http://localhost:3000"
DEFAULT_API_PREFIX = "/api/digby"
DEFAULT_CREDS_PATH = Path.home() / ".config" / "digby-qa" / "digby-user.env"


def parse_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        match = re.match(r"^([A-Z0-9_]+)\s*=\s*(.*)$", line)
        if not match:
            continue
        key, val = match.group(1), match.group(2).strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        values[key] = val
    return values


def load_credentials(creds_file: Path) -> tuple[str, str]:
    email = os.environ.get("DIGBY_TEST_EMAIL") or os.environ.get("DIGBY_E2E_EMAIL") or ""
    password = os.environ.get("DIGBY_TEST_PASSWORD") or os.environ.get("DIGBY_E2E_PASSWORD") or ""
    if email and password:
        return email, password

    file_env = parse_env_file(creds_file)
    email = email or file_env.get("DIGBY_TEST_EMAIL") or file_env.get("DIGBY_E2E_EMAIL") or ""
    password = password or file_env.get("DIGBY_TEST_PASSWORD") or file_env.get("DIGBY_E2E_PASSWORD") or ""
    if not email or not password:
        raise RuntimeError(
            "Missing QA credentials. Set DIGBY_TEST_EMAIL/DIGBY_TEST_PASSWORD "
            "(or DIGBY_E2E_EMAIL/DIGBY_E2E_PASSWORD) or populate "
            f"{creds_file}."
        )
    return email, password


def make_solid_png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    """Create a valid minimal RGB PNG with zero external dependencies."""
    r, g, b = rgb
    raw = bytearray()
    row = bytes([r, g, b]) * width
    for _ in range(height):
        raw.append(0)
        raw.extend(row)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw)))
        + chunk(b"IEND", b"")
    )


def normalize_api_prefix(prefix: str) -> str:
    cleaned = prefix.strip().rstrip("/")
    if not cleaned.startswith("/"):
        cleaned = "/" + cleaned
    if cleaned in ("/digby", "/crossmodel"):
        cleaned = "/api" + cleaned
    return cleaned


def http_json(
    base_url: str,
    method: str,
    full_path: str,
    token: str | None = None,
    body: dict | None = None,
    timeout: int = 30,
) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"{base_url}{full_path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return resp.status, (json.loads(raw) if raw else {})


def detect_api_prefix(base_url: str, token: str, requested: str | None) -> str:
    if requested and requested.lower() != "auto":
        return normalize_api_prefix(requested)

    candidates = [DEFAULT_API_PREFIX, "/api/crossmodel"]
    for candidate in candidates:
        try:
            status, _ = http_json(base_url, "GET", f"{candidate}/chats?limit=1", token=token, timeout=15)
            if status == 200:
                return candidate
        except urllib.error.HTTPError as err:
            if err.code == 404:
                continue
            return candidate
        except Exception:
            return candidate
    return DEFAULT_API_PREFIX


def upload_png(base_url: str, api_prefix: str, token: str, filename: str, png_bytes: bytes) -> str:
    boundary = f"----DigbyQueueE2E{int(time.time() * 1000)}"
    parts = [
        f"--{boundary}\r\n".encode("utf-8"),
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode("utf-8"),
        b"Content-Type: image/png\r\n\r\n",
        png_bytes,
        f"\r\n--{boundary}--\r\n".encode("utf-8"),
    ]
    body = b"".join(parts)
    req = urllib.request.Request(
        f"{base_url}{api_prefix}/upload",
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        uid = data.get("uploadId") or data.get("id") or (data.get("data") or {}).get("uploadId")
        if not uid:
            raise RuntimeError(f"Upload missing uploadId: {data}")
        return uid


def open_sse(
    base_url: str,
    api_prefix: str,
    token: str,
    chat_id: str,
    message: str,
    upload_ids: list[str] | None = None,
    mode: str = "auto",
    timeout: int = 90,
) -> list[dict]:
    reg_body: dict = {"chatId": chat_id, "message": message, "mode": mode}
    if upload_ids:
        reg_body["uploadId"] = upload_ids
    status, reg = http_json(base_url, "POST", f"{api_prefix}/stream/register", token=token, body=reg_body)
    if status != 200 or not reg.get("streamToken"):
        raise RuntimeError(f"stream/register failed ({status}): {reg}")
    qs = urllib.parse.urlencode({"streamToken": reg["streamToken"]})
    req = urllib.request.Request(
        f"{base_url}{api_prefix}/stream?{qs}",
        headers={"Authorization": f"Bearer {token}", "Accept": "text/event-stream"},
        method="GET",
    )
    events: list[dict] = []
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        for raw_line in resp:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line or line.startswith(":"):
                continue
            if line.startswith("data:"):
                payload = line[5:].strip()
                if not payload or payload == "[DONE]":
                    continue
                try:
                    ev = json.loads(payload)
                except Exception:
                    continue
                events.append(ev)
                if ev.get("type") in ("complete", "error", "queued", "question_answered"):
                    break
    return events


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Live API E2E verification for queued messages, attachments, cancellation, and settled pendingMessages."
    )
    parser.add_argument(
        "--base-url",
        default=os.environ.get("DIGBY_E2E_BASE_URL", DEFAULT_BASE_URL),
        help=f"Target instance base URL (default: $DIGBY_E2E_BASE_URL or {DEFAULT_BASE_URL}).",
    )
    parser.add_argument(
        "--api-prefix",
        default=os.environ.get("DIGBY_E2E_API_PREFIX", "auto"),
        help=f"Chat API prefix: auto, {DEFAULT_API_PREFIX}, or /api/crossmodel (default: auto, prefers {DEFAULT_API_PREFIX}).",
    )
    parser.add_argument(
        "--creds-file",
        default=os.environ.get("DIGBY_QA_CREDS_FILE", str(DEFAULT_CREDS_PATH)),
        help=f"Fallback credentials env file (default: {DEFAULT_CREDS_PATH}).",
    )
    parser.add_argument(
        "--keep",
        action="store_true",
        help="Do not delete the temporary agy-test- chat after the run (for debugging).",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    base_url = args.base_url.rstrip("/")
    email, password = load_credentials(Path(args.creds_file).expanduser())

    _, login = http_json(base_url, "POST", "/api/auth/login", body={"email": email, "password": password})
    token = login.get("accessToken") or (login.get("data") or {}).get("accessToken")
    if not token:
        raise RuntimeError("Login succeeded without an accessToken.")

    api_prefix = detect_api_prefix(base_url, token, args.api_prefix)
    ts = int(time.time())
    _, created = http_json(
        base_url,
        "POST",
        f"{api_prefix}/chats",
        token=token,
        body={"title": f"agy-test-queue-e2e-{ts}"},
    )
    chat_id = created.get("id") or (created.get("chat") or {}).get("id") or (created.get("data") or {}).get("id")
    if not chat_id:
        raise RuntimeError(f"Chat create failed: {created}")

    report: dict = {
        "baseUrl": base_url,
        "apiPrefix": api_prefix,
        "chatId": chat_id,
        "assertions": {},
    }
    try:
        # Prepare 3 distinct colored PNGs (64x64)
        red_png = make_solid_png(64, 64, (220, 30, 30))
        blue_png = make_solid_png(64, 64, (30, 90, 230))
        green_png = make_solid_png(64, 64, (30, 190, 60))

        u1 = upload_png(base_url, api_prefix, token, "red-swatch.png", red_png)
        u2 = upload_png(base_url, api_prefix, token, "blue-swatch.png", blue_png)
        u3 = upload_png(base_url, api_prefix, token, "green-swatch.png", green_png)
        report["uploadIds"] = [u1, u2, u3]

        # Start Turn 1 in a background thread (long enough to queue behind)
        turn1_events: list[dict] = []
        turn1_started = threading.Event()
        turn1_err: list[str] = []

        def run_turn1() -> None:
            try:
                reg_body = {
                    "chatId": chat_id,
                    "message": "Write a detailed 200-word explanation of how lithium-ion electric toothbrush inductive charging coils work.",
                    "mode": "auto",
                }
                _, reg = http_json(base_url, "POST", f"{api_prefix}/stream/register", token=token, body=reg_body)
                qs = urllib.parse.urlencode({"streamToken": reg["streamToken"]})
                req = urllib.request.Request(
                    f"{base_url}{api_prefix}/stream?{qs}",
                    headers={"Authorization": f"Bearer {token}", "Accept": "text/event-stream"},
                    method="GET",
                )
                with urllib.request.urlopen(req, timeout=120) as resp:
                    for raw_line in resp:
                        line = raw_line.decode("utf-8", errors="replace").strip()
                        if not line.startswith("data:"):
                            continue
                        payload = line[5:].strip()
                        if not payload or payload == "[DONE]":
                            continue
                        try:
                            ev = json.loads(payload)
                        except Exception:
                            continue
                        turn1_events.append(ev)
                        if ev.get("type") in ("init", "routing", "progress", "chunk", "thinking-summary"):
                            turn1_started.set()
                        if ev.get("type") in ("complete", "error"):
                            break
            except Exception as exc:
                turn1_err.append(str(exc))
            finally:
                turn1_started.set()

        t1 = threading.Thread(target=run_turn1, daemon=True)
        t1.start()
        turn1_started.wait(timeout=20)
        time.sleep(0.3)

        # 1. Queue Q1 WITH 2 images (red + blue) while Turn 1 is live
        q1_events = open_sse(
            base_url,
            api_prefix,
            token,
            chat_id,
            "What two colors are shown in these two attached swatch images? Answer in one sentence.",
            upload_ids=[u1, u2],
            mode="auto",
        )
        q1_types = [e.get("type") for e in q1_events]
        q1_queued = next((e for e in q1_events if e.get("type") == "queued"), None)
        q1_errors = [e.get("data") or e for e in q1_events if e.get("type") == "error"]
        report["q1_event_types"] = q1_types
        report["q1_queued"] = q1_queued
        if q1_errors:
            report["q1_errors"] = q1_errors
        report["assertions"]["q1_no_routing_before_queued"] = ("routing" not in q1_types) and (q1_queued is not None)

        # 2. Immediately check GET /chats/:id (pendingMessages WITH resolved attachments) and GET /chats/:id/queue
        _, chat_mid_raw = http_json(base_url, "GET", f"{api_prefix}/chats/{chat_id}", token=token)
        chat_mid = chat_mid_raw.get("data") if isinstance(chat_mid_raw.get("data"), dict) else chat_mid_raw
        pending_msgs = chat_mid.get("pendingMessages") or []
        _, queue_mid_raw = http_json(base_url, "GET", f"{api_prefix}/chats/{chat_id}/queue", token=token)
        queue_mid = queue_mid_raw.get("data") if isinstance(queue_mid_raw.get("data"), dict) else queue_mid_raw
        queue_items = (
            queue_mid.get("items")
            or queue_mid.get("queue")
            or (queue_mid if isinstance(queue_mid, list) else [])
        )
        report["pendingMessages_mid"] = pending_msgs
        report["queue_mid"] = queue_items

        q1_pending = pending_msgs[0] if pending_msgs else {}
        q1_pending_atts = ((q1_pending.get("metadata") or {}).get("attachments")) or []
        q1_queue_item = queue_items[0] if queue_items else {}
        q1_queue_atts = q1_queue_item.get("attachments") or []
        report["assertions"]["pending_has_both_images_with_fileIds"] = (
            len(q1_pending_atts) == 2 and all(bool(a.get("fileId")) for a in q1_pending_atts)
        )
        report["assertions"]["queue_endpoint_has_both_images_with_fileIds"] = (
            len(q1_queue_atts) == 2 and all(bool(a.get("fileId")) for a in q1_queue_atts)
        )

        # 3. Queue Q2 with EMPTY text ("") + 1 image (green) — verifies attachment-only sends succeed (no HTTP 400)
        q2_events = open_sse(base_url, api_prefix, token, chat_id, "", upload_ids=[u3], mode="auto")
        q2_types = [e.get("type") for e in q2_events]
        q2_queued = next((e for e in q2_events if e.get("type") == "queued"), None)
        q2_errors = [e.get("data") or e for e in q2_events if e.get("type") == "error"]
        q2_data = (
            q2_queued.get("data")
            if isinstance(q2_queued, dict) and isinstance(q2_queued.get("data"), dict)
            else q2_queued
        ) or {}
        report["q2_event_types"] = q2_types
        report["q2_queued"] = q2_queued
        if q2_errors:
            report["q2_errors"] = q2_errors
        report["assertions"]["q2_image_only_queued_no_400"] = ("routing" not in q2_types) and (q2_queued is not None)

        # 4. Cancel Q2 while queued
        q2_id = q2_data.get("id")
        if q2_id:
            st_c, cancel_res = http_json(
                base_url,
                "POST",
                f"{api_prefix}/chats/{chat_id}/queue/{q2_id}/cancel",
                token=token,
                body={},
            )
            report["q2_cancel"] = {"status": st_c, "body": cancel_res}
            report["assertions"]["q2_cancelled_cleanly"] = st_c == 200
        else:
            report["assertions"]["q2_cancelled_cleanly"] = False

        # 5. Wait for Turn 1 to complete
        t1.join(timeout=90)
        t1_complete = next((e for e in turn1_events if e.get("type") == "complete"), None)
        t1_errors = [e.get("data") or e for e in turn1_events if e.get("type") == "error"]
        t1_complete_data = (
            t1_complete.get("data")
            if isinstance(t1_complete, dict) and isinstance(t1_complete.get("data"), dict)
            else t1_complete
        ) or {}
        t1_qcount = t1_complete_data.get("queuedCount")
        report["turn1_err"] = turn1_err
        if t1_errors:
            report["turn1_errors"] = t1_errors
        report["turn1_complete_queuedCount"] = t1_qcount
        report["assertions"]["turn1_complete_reported_queuedCount"] = (
            t1_complete is not None and (t1_qcount or 0) >= 1
        )

        # 6. Wait for Turn 2 (Q1) to drain and complete, polling GET /chats/:id (asserting Q1 never vanishes)
        vanished = False
        final_chat: dict | None = None
        for _ in range(45):
            _, snap_raw = http_json(base_url, "GET", f"{api_prefix}/chats/{chat_id}", token=token)
            snap = snap_raw.get("data") if isinstance(snap_raw.get("data"), dict) else snap_raw
            msgs = snap.get("messages") or []
            pend = snap.get("pendingMessages") or []
            has_q1_in_msgs = any(
                "two colors" in (m.get("content") or "").lower()
                for m in msgs
                if m.get("role") == "user"
            )
            has_q1_in_pend = any("two colors" in (m.get("content") or "").lower() for m in pend)
            if not has_q1_in_msgs and not has_q1_in_pend:
                vanished = True
            asst_msgs = [m for m in msgs if m.get("role") == "assistant"]
            if has_q1_in_msgs and len(asst_msgs) >= 2 and not snap.get("running"):
                final_chat = snap
                break
            time.sleep(1.5)

        report["assertions"]["q1_never_vanished_during_drain"] = not vanished
        if final_chat is not None:
            msgs = final_chat.get("messages") or []
            q1_persisted = next(
                (m for m in msgs if m.get("role") == "user" and "two colors" in (m.get("content") or "").lower()),
                None,
            )
            q1_atts = ((q1_persisted or {}).get("metadata") or {}).get("attachments") or []
            t2_reply = msgs[-1].get("content") if msgs and msgs[-1].get("role") == "assistant" else ""
            report["q1_persisted_atts"] = q1_atts
            report["turn2_reply_preview"] = (t2_reply or "")[:320]
            report["settled_pendingMessages"] = final_chat.get("pendingMessages", "<missing>")
            report["assertions"]["q1_persisted_has_both_fileIds"] = (
                len(q1_atts) == 2 and all(bool(a.get("fileId")) for a in q1_atts)
            )
            report["assertions"]["turn2_saw_red_and_blue_images"] = (
                "red" in (t2_reply or "").lower()
                and "blue" in (t2_reply or "").lower()
                and "green" not in (t2_reply or "").lower()
            )
            report["assertions"]["q2_not_executed_after_cancel"] = (
                len([m for m in msgs if m.get("role") == "user"]) == 2
            )
            report["assertions"]["settled_pending_messages_empty_array"] = (
                "pendingMessages" in final_chat and final_chat["pendingMessages"] == []
            )
        else:
            report["assertions"]["q1_persisted_has_both_fileIds"] = False
            report["assertions"]["turn2_saw_red_and_blue_images"] = False
            report["assertions"]["q2_not_executed_after_cancel"] = False
            report["assertions"]["settled_pending_messages_empty_array"] = False

        all_ok = all(report["assertions"].values())
        report["allAssertionsPassed"] = all_ok
        print(json.dumps(report, indent=2))
        sys.exit(0 if all_ok else 1)
    finally:
        if not args.keep:
            try:
                http_json(base_url, "DELETE", f"{api_prefix}/chats/{chat_id}", token=token)
            except Exception:
                pass


if __name__ == "__main__":
    main()
