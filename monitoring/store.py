"""SQLite storage for per-turn latency metrics.

One row per agent reply, holding the user turn that triggered it and the timings of every
stage between them. All latencies are stored in milliseconds.

The database lives at data/metrics.db. Open it with any SQLite viewer if you want to dig in.
"""

from __future__ import annotations

import os
import sqlite3
import statistics
from collections.abc import Iterable
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = Path(os.environ.get("VOICE_METRICS_DB", ROOT / "data" / "metrics.db"))

# Latency columns (ms), in pipeline order. The UI and the summary both read this list.
LATENCY_FIELDS = [
    "transcription_delay",  # user stops talking -> final STT text
    "end_of_turn_delay",  # user stops talking -> agent decides the turn is over
    "on_user_turn_completed_delay",  # time spent in Agent.on_user_turn_completed
    "llm_ttft",  # LLM request -> first token
    "llm_ttfs",  # LLM request -> first sentence handed to TTS
    "tts_ttfb",  # first text to TTS -> first audio back
    "playback_latency",  # first audio frame -> playback started
    "e2e_latency",  # user stops talking -> agent audio starts (what you hear)
]

_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    room        TEXT,
    started_at  REAL NOT NULL,
    ended_at    REAL,
    stt_model   TEXT,
    llm_model   TEXT,
    tts_model   TEXT
);

CREATE TABLE IF NOT EXISTS turns (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   TEXT NOT NULL REFERENCES sessions(id),
    created_at   REAL NOT NULL,
    user_text    TEXT,
    agent_text   TEXT,
    interrupted  INTEGER NOT NULL DEFAULT 0,
    llm_tps      REAL,
    stt_model    TEXT,
    llm_model    TEXT,
    tts_model    TEXT,
    {", ".join(f"{f} REAL" for f in LATENCY_FIELDS)}
);

CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS turns_created ON turns(created_at);
"""


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    # WAL lets the UI read while the agent writes
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(_SCHEMA)
    return conn


# --------------------------------------------------------------------------- writes


def start_session(
    session_id: str,
    *,
    room: str | None,
    started_at: float,
    stt_model: str | None,
    llm_model: str | None,
    tts_model: str | None,
) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO sessions (id, room, started_at, stt_model, llm_model, tts_model)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (session_id, room, started_at, stt_model, llm_model, tts_model),
        )


def end_session(session_id: str, ended_at: float) -> None:
    with connect() as conn:
        conn.execute("UPDATE sessions SET ended_at = ? WHERE id = ?", (ended_at, session_id))


def insert_turn(row: dict[str, Any]) -> None:
    cols = list(row)
    with connect() as conn:
        conn.execute(
            f"INSERT INTO turns ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
            [row[c] for c in cols],
        )


# --------------------------------------------------------------------------- reads


def setup_label(stt: str | None, llm: str | None, tts: str | None) -> str:
    return " · ".join(m or "?" for m in (stt, llm, tts))


def list_turns(*, room: str | None = None, limit: int = 500) -> list[dict[str, Any]]:
    sql = (
        "SELECT t.*, s.room FROM turns t JOIN sessions s ON s.id = t.session_id"
        + (" WHERE s.room = ?" if room else "")
        + " ORDER BY t.created_at DESC LIMIT ?"
    )
    args: list[Any] = [room] if room else []
    with connect() as conn:
        rows = [dict(r) for r in conn.execute(sql, [*args, limit])]
    for r in rows:
        r["setup"] = setup_label(r["stt_model"], r["llm_model"], r["tts_model"])
    rows.reverse()  # oldest first, for charts
    return rows


def list_sessions(limit: int = 100) -> list[dict[str, Any]]:
    with connect() as conn:
        return [
            dict(r)
            for r in conn.execute(
                "SELECT s.*, COUNT(t.id) AS turns FROM sessions s"
                " LEFT JOIN turns t ON t.session_id = s.id"
                " GROUP BY s.id ORDER BY s.started_at DESC LIMIT ?",
                (limit,),
            )
        ]


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    if len(values) == 1:
        return values[0]
    return statistics.quantiles(values, n=100, method="inclusive")[int(pct) - 1]


def summarize(rows: Iterable[dict[str, Any]]) -> dict[str, Any]:
    rows = list(rows)
    out: dict[str, Any] = {"turns": len(rows)}
    for f in LATENCY_FIELDS:
        vals = [r[f] for r in rows if r.get(f) is not None]
        out[f] = {
            "median": statistics.median(vals) if vals else None,
            "p90": _percentile(vals, 90),
            "n": len(vals),
        }
    return out


def summary_by_setup() -> list[dict[str, Any]]:
    """Latency stats grouped by the STT · LLM · TTS combination that served each turn."""
    groups: dict[str, list[dict[str, Any]]] = {}
    first_seen: dict[str, float] = {}
    last_seen: dict[str, float] = {}
    for r in list_turns(limit=100_000):
        key = r["setup"]
        groups.setdefault(key, []).append(r)
        first_seen.setdefault(key, r["created_at"])
        last_seen[key] = r["created_at"]
    result = []
    for key, rows in groups.items():
        s = summarize(rows)
        s.update(
            setup=key,
            stt_model=rows[-1]["stt_model"],
            llm_model=rows[-1]["llm_model"],
            tts_model=rows[-1]["tts_model"],
            first_seen=first_seen[key],
            last_seen=last_seen[key],
        )
        result.append(s)
    result.sort(key=lambda s: s["last_seen"], reverse=True)
    return result
