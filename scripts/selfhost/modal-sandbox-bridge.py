#!/usr/bin/env python3
"""
Reference Modal Sandbox Bridge for Digby (`CODING_EXECUTION_BACKEND=modal`).

Deploy once to your Modal workspace:
    pip install modal
    modal secret create digby-sandbox-auth \
      MODAL_BRIDGE_TOKEN_ID=<your-token-id> \
      MODAL_BRIDGE_TOKEN_SECRET=<your-token-secret>
    modal deploy scripts/selfhost/modal-sandbox-bridge.py

Then configure your self-hosted Digby instance:
    CODING_EXECUTION_BACKEND=modal
    MODAL_SANDBOX_ENDPOINT=https://<org>--digby-sandbox-bridge.modal.run
    MODAL_TOKEN_ID=<your-token-id>
    MODAL_TOKEN_SECRET=<your-token-secret>
"""

import hmac
import os
from typing import Any, Dict

import modal
from fastapi import FastAPI, Header, HTTPException, Request

APP_NAME = os.environ.get("MODAL_APP_NAME", "digby-sandbox")
app = modal.App(APP_NAME)
sandbox_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git", "curl", "ripgrep", "jq", "ca-certificates", "build-essential")
)
web_app = FastAPI(title="Digby Modal Sandbox Bridge")
_SANDBOXES: Dict[str, Any] = {}


def _verify_auth(token_id: str | None, token_secret: str | None) -> None:
    expected_id = os.environ.get("MODAL_BRIDGE_TOKEN_ID", "")
    expected_secret = os.environ.get("MODAL_BRIDGE_TOKEN_SECRET", "")
    if not expected_id or not expected_secret:
        raise HTTPException(status_code=503, detail="Bridge auth secrets not configured")
    if not hmac.compare_digest(token_id or "", expected_id) or not hmac.compare_digest(
        token_secret or "", expected_secret
    ):
        raise HTTPException(status_code=401, detail="Unauthorized")


def _get_or_create_sandbox(session_id: str, idle_timeout_sec: int) -> Any:
    sb = _SANDBOXES.get(session_id)
    if sb is not None and sb.poll() is None:
        return sb
    sb = modal.Sandbox.create(
        image=sandbox_image,
        app=app,
        idle_timeout=max(60, min(int(idle_timeout_sec or 900), 86400)),
        timeout=3600,
    )
    _SANDBOXES[session_id] = sb
    return sb


@web_app.post("/ensure")
async def ensure_sandbox(
    req: Request,
    x_modal_token_id: str | None = Header(default=None),
    x_modal_token_secret: str | None = Header(default=None),
) -> Dict[str, Any]:
    _verify_auth(x_modal_token_id, x_modal_token_secret)
    body = await req.json()
    session_id = str(body.get("sessionId") or "session")[:64]
    idle = int(body.get("idleTimeoutSec") or 900)
    sb = _get_or_create_sandbox(session_id, idle)
    return {"ok": True, "sandboxId": getattr(sb, "object_id", session_id)}


@web_app.post("/exec")
async def exec_command(
    req: Request,
    x_modal_token_id: str | None = Header(default=None),
    x_modal_token_secret: str | None = Header(default=None),
) -> Dict[str, Any]:
    _verify_auth(x_modal_token_id, x_modal_token_secret)
    body = await req.json()
    session_id = str(body.get("sessionId") or "session")[:64]
    command = str(body.get("command") or "")
    timeout_sec = max(1, min(int(body.get("timeoutSec") or 120), 600))
    sb = _get_or_create_sandbox(session_id, 900)
    proc = sb.exec("bash", "-lc", command, timeout=timeout_sec)
    stdout = proc.stdout.read()
    stderr = proc.stderr.read()
    exit_code = proc.wait()
    return {"stdout": stdout, "stderr": stderr, "exitCode": exit_code, "timedOut": False}


@web_app.post("/hibernate")
@web_app.post("/stop")
async def stop_sandbox(
    req: Request,
    x_modal_token_id: str | None = Header(default=None),
    x_modal_token_secret: str | None = Header(default=None),
) -> Dict[str, Any]:
    _verify_auth(x_modal_token_id, x_modal_token_secret)
    body = await req.json()
    session_id = str(body.get("sessionId") or "session")[:64]
    sb = _SANDBOXES.pop(session_id, None)
    if sb is not None:
        sb.terminate()
    return {"ok": True}


@app.function(
    image=modal.Image.debian_slim(python_version="3.12").pip_install("fastapi[standard]"),
    secrets=[modal.Secret.from_name("digby-sandbox-auth")],
)
@modal.asgi_app(label="digby-sandbox-bridge")
def bridge():
    return web_app
