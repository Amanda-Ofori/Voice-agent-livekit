"""Local web UI for the voice agent: talk to it and browse its latency metrics.

    python ui/server.py            # cloud agent; then open http://localhost:8080
    python ui/server.py --local    # fully local agent (self-hosted LiveKit server)
    python ui/server.py --port 9000

Cloud mode needs LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env (the same ones
the agent uses). Local mode uses .env.local / local/settings.py.
"""

from __future__ import annotations

import argparse
import os
import secrets
import sys
from datetime import timedelta
from pathlib import Path

from aiohttp import web
from dotenv import load_dotenv
from livekit import api

ROOT = Path(__file__).resolve().parent.parent
STATIC = Path(__file__).resolve().parent / "static"
sys.path.insert(0, str(ROOT))

from monitoring import store  # noqa: E402

load_dotenv(ROOT / ".env")


async def index(_req: web.Request) -> web.FileResponse:
    return web.FileResponse(STATIC / "index.html")


async def token(_req: web.Request) -> web.Response:
    url = os.environ.get("LIVEKIT_URL")
    key = os.environ.get("LIVEKIT_API_KEY")
    secret = os.environ.get("LIVEKIT_API_SECRET")
    if not (url and key and secret):
        return web.json_response(
            {"error": "LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET missing from .env"},
            status=500,
        )
    # A fresh room per call; the agent is dispatched to new rooms automatically.
    room = f"voice-ui-{secrets.token_hex(4)}"
    identity = f"user-{secrets.token_hex(3)}"
    jwt = (
        api.AccessToken(key, secret)
        .with_identity(identity)
        .with_name("You")
        .with_ttl(timedelta(hours=1))
        .with_grants(api.VideoGrants(room_join=True, room=room))
        .to_jwt()
    )
    return web.json_response({"url": url, "token": jwt, "room": room, "identity": identity})


async def turns(req: web.Request) -> web.Response:
    room = req.query.get("room") or None
    limit = min(int(req.query.get("limit", 500)), 5000)
    return web.json_response({"turns": store.list_turns(room=room, limit=limit)})


async def summary(_req: web.Request) -> web.Response:
    return web.json_response(
        {
            "fields": store.LATENCY_FIELDS,
            "overall": store.summarize(store.list_turns(limit=100_000)),
            "by_setup": store.summary_by_setup(),
        }
    )


async def config(req: web.Request) -> web.Response:
    local = req.app["local"]
    return web.json_response(
        {
            "mode": "local" if local else "cloud",
            "livekit_url": os.environ.get("LIVEKIT_URL"),
            "agent_command": "python run_agent.py dev" + (" --local" if local else ""),
            # the agent's own noise filter: RNNoise (or off) locally, LiveKit's BVC in the cloud
            "noise_filter": os.environ.get("LOCAL_NOISE_FILTER", "off").lower() if local else "bvc",
        }
    )


async def sessions(_req: web.Request) -> web.Response:
    return web.json_response({"sessions": store.list_sessions()})


@web.middleware
async def no_cache(req: web.Request, handler):  # type: ignore[no-untyped-def]
    resp = await handler(req)
    resp.headers["Cache-Control"] = "no-store"
    return resp


def make_app(*, local: bool = False) -> web.Application:
    app = web.Application(middlewares=[no_cache])
    app["local"] = local
    app.router.add_get("/api/config", config)
    app.router.add_get("/", index)
    app.router.add_post("/api/token", token)
    app.router.add_get("/api/turns", turns)
    app.router.add_get("/api/summary", summary)
    app.router.add_get("/api/sessions", sessions)
    app.router.add_static("/static", STATIC)
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--local", action="store_true", help="use the self-hosted LiveKit server (.env.local)")
    args = parser.parse_args()
    if args.local:
        import warnings

        from local.settings import apply_local_env

        apply_local_env()
        # the dev server's built-in key "secret" is short on purpose; fine on your own machine
        warnings.filterwarnings("ignore", message="The HMAC key")
    print(f"LiveKit server: {os.environ.get('LIVEKIT_URL', '(not set)')}")
    store.connect().close()  # create the database if this is the first run
    print(f"Voice agent UI → http://localhost:{args.port}")
    web.run_app(make_app(local=args.local), host=args.host, port=args.port, print=None)
