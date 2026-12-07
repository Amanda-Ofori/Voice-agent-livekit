"""Records every conversation turn's latency metrics to SQLite, without changing agent.py.

`install()` wraps `AgentSession.start` so any session that starts in this process gets a
listener attached. The listener reads the metrics LiveKit already puts on each chat message
(the same numbers LiveKit Cloud shows) and writes one row per agent reply.

Database writes happen on a background thread so they never block the audio pipeline.
"""

from __future__ import annotations

import functools
import logging
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from livekit.agents import AgentSession

from . import store

logger = logging.getLogger("metrics-recorder")

_writer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="metrics-writer")

# LiveKit metric key (seconds) -> our column (ms)
_USER_KEYS = {
    "transcription_delay": "transcription_delay",
    "end_of_turn_delay": "end_of_turn_delay",
    "on_user_turn_completed_delay": "on_user_turn_completed_delay",
}
_AGENT_KEYS = {
    "llm_node_ttft": "llm_ttft",
    "llm_node_ttfs": "llm_ttfs",
    "tts_node_ttfb": "tts_ttfb",
    "playback_latency": "playback_latency",
    "e2e_latency": "e2e_latency",
}


def _submit(fn: Any, *args: Any) -> None:
    def run() -> None:
        try:
            fn(*args)
        except Exception:
            logger.exception("failed to write metrics")

    _writer.submit(run)


def _model_of(component: Any) -> str | None:
    if component is None:
        return None
    if isinstance(component, str):
        return component
    return getattr(component, "model", None)


def _meta_model(metrics: dict[str, Any], key: str) -> str | None:
    meta = metrics.get(key) or {}
    return meta.get("model_name")


def _room_name(session: AgentSession, kwargs: dict[str, Any]) -> str | None:
    room = kwargs.get("room")
    if room is not None and hasattr(room, "name"):
        return room.name
    try:
        from livekit.agents import get_job_context

        return get_job_context().room.name
    except Exception:
        return None


def _attach(session: AgentSession, room: str | None) -> None:
    session_id = uuid.uuid4().hex[:12]
    stt_model = _model_of(session.stt)
    llm_model = _model_of(session.llm)
    tts_model = _model_of(session.tts)
    _submit(
        functools.partial(
            store.start_session,
            session_id,
            room=room,
            started_at=time.time(),
            stt_model=stt_model,
            llm_model=llm_model,
            tts_model=tts_model,
        )
    )
    logger.info(
        "recording metrics",
        extra={"session_id": session_id, "room": room, "db": str(store.DB_PATH)},
    )

    # The user's turn arrives first, the agent's reply later. Hold the user side until then.
    pending_user: dict[str, Any] = {"texts": [], "metrics": {}}

    @session.on("conversation_item_added")
    def _on_item(ev: Any) -> None:
        try:
            item = ev.item
            if getattr(item, "type", None) != "message":
                return
            m: dict[str, Any] = dict(getattr(item, "metrics", None) or {})

            if item.role == "user":
                if item.text_content:
                    pending_user["texts"].append(item.text_content)
                pending_user["metrics"] = m
                return
            if item.role != "assistant":
                return

            um = pending_user["metrics"]
            row: dict[str, Any] = {
                "session_id": session_id,
                "created_at": time.time(),
                "user_text": " ".join(pending_user["texts"]) or None,
                "agent_text": item.text_content,
                "interrupted": int(bool(item.interrupted)),
                "llm_tps": m.get("llm_node_tps"),
                "stt_model": _meta_model(um, "stt_metadata") or stt_model,
                "llm_model": _meta_model(m, "llm_metadata") or llm_model,
                "tts_model": _meta_model(m, "tts_metadata") or tts_model,
            }
            for src, col in _USER_KEYS.items():
                row[col] = um[src] * 1000 if src in um else None
            for src, col in _AGENT_KEYS.items():
                row[col] = m[src] * 1000 if src in m else None

            pending_user["texts"] = []
            pending_user["metrics"] = {}
            _submit(store.insert_turn, row)
        except Exception:
            logger.exception("failed to record turn metrics")

    @session.on("close")
    def _on_close(_ev: Any) -> None:
        _submit(store.end_session, session_id, time.time())


def install() -> None:
    """Patch AgentSession.start once per process. Safe to call more than once."""
    if getattr(AgentSession, "_metrics_recorder_installed", False):
        return

    original_start = AgentSession.start

    @functools.wraps(original_start)
    async def start(self: AgentSession, *args: Any, **kwargs: Any) -> Any:
        try:
            _attach(self, _room_name(self, kwargs))
        except Exception:
            logger.exception("metrics recorder failed to attach; the call will continue")
        return await original_start(self, *args, **kwargs)

    AgentSession.start = start  # type: ignore[method-assign]
    AgentSession._metrics_recorder_installed = True  # type: ignore[attr-defined]
