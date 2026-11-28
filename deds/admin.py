"""Fault injection (M8): admin commands that simulate failures for the demo scenarios.

POST /admin/crash                              stop Raft and drop all peer messages and client requests
POST /admin/restart                            rebuild Raft and the state machine from disk, then rejoin
POST /admin/link  {"peer": "tampere", "blocked": true}   cut (or restore) the link to one peer
POST /admin/delay {"ms": 200}                  add a delay before every outgoing peer message

A "crash" is simulated inside the process (the HTTP server keeps running), so the
console can restart the node with a button. What matters for Raft is the same as
a real crash: everything in memory is thrown away and only the disk files survive.

Blocking a link on one node cuts it in both directions (see Transport.send and
Transport._receive), so a partition needs only one call per link.
"""
from __future__ import annotations

import logging
import uuid
from typing import Callable, Tuple

from aiohttp import web

from deds.log import log_event
from deds.messaging import Transport
from deds.raft import RaftNode
from deds.state import StateMachine

# Paths that keep working while the node is crashed, so we can still watch, serve UI, and restart it
ALWAYS_ON_PREFIXES = ("/status", "/events", "/admin/", "/cluster/", "/static/", "/assets/")


def is_always_on_path(path: str) -> bool:
    return path == "/" or path.startswith(ALWAYS_ON_PREFIXES)


class AdminAPI:
    def __init__(
        self,
        transport: Transport,
        make_node: Callable[[], Tuple[RaftNode, StateMachine]],
        apis: list,
        logger: logging.Logger,
    ):
        """make_node builds a fresh RaftNode and StateMachine from the files on disk.
        apis are the objects (ClientAPI, StatusAPI) whose raft and state are replaced on restart."""
        self.transport = transport
        self.make_node = make_node
        self.apis = apis
        self.logger = logger
        self.raft = apis[0].raft
        self.state = apis[0].state

    def register(self, app: web.Application) -> None:
        app.router.add_post("/admin/crash", self.crash)
        app.router.add_post("/admin/restart", self.restart)
        app.router.add_post("/admin/link", self.link)
        app.router.add_post("/admin/delay", self.delay)
        app.router.add_post("/admin/reset_state", self.reset_state)
        app.middlewares.append(self.reject_while_crashed)

    @web.middleware
    async def reject_while_crashed(self, request: web.Request, handler):
        if self.transport.crashed and not is_always_on_path(request.path):
            return error_response(503, "node is crashed (fault injection)")
        return await handler(request)

    async def do_crash(self) -> Tuple[int, dict]:
        if self.transport.crashed:
            return 409, {"ok": False, "error": "node is already crashed"}
        self.transport.crashed = True
        await self.raft.stop()
        log_event(self.logger, "admin_crash", term=self.raft.current_term)
        return 200, {"ok": True, "crashed": True}

    async def do_restart(self) -> Tuple[int, dict]:
        if not self.transport.crashed:
            return 409, {"ok": False, "error": "node is not crashed"}
        # Like a real restart: term, vote and log come back from disk; the state machine
        # starts empty and is rebuilt by re-applying entries as they become committed again
        raft, state = self.make_node()
        self.raft = raft
        self.state = state
        for api in self.apis:
            api.raft = raft
            api.state = state
        self.transport.crashed = False
        await raft.start()
        log_event(self.logger, "admin_restart", term=raft.current_term, last_log_index=raft.last_log_index)
        return 200, {"ok": True, "crashed": False, "term": raft.current_term}

    def do_link(self, peer: object, blocked: object) -> Tuple[int, dict]:
        if peer not in self.transport.peers:
            return 400, {"ok": False, "error": f"unknown peer {peer}; expected one of {sorted(self.transport.peers)}"}
        if not isinstance(blocked, bool):
            return 400, {"ok": False, "error": "field 'blocked' must be true or false"}
        if blocked:
            self.transport.blocked_peers.add(peer)
        else:
            self.transport.blocked_peers.discard(peer)
        log_event(self.logger, "admin_link", peer=peer, blocked=blocked)
        return 200, {"ok": True, "blocked_peers": sorted(self.transport.blocked_peers)}

    def do_delay(self, ms: object) -> Tuple[int, dict]:
        if not isinstance(ms, int) or isinstance(ms, bool) or ms < 0:
            return 400, {"ok": False, "error": "field 'ms' must be a non-negative integer"}
        self.transport.delay = ms / 1000
        log_event(self.logger, "admin_delay", ms=ms)
        return 200, {"ok": True, "delay_ms": ms}

    async def crash(self, request: web.Request) -> web.Response:
        status, payload = await self.do_crash()
        return web.json_response(payload, status=status)

    async def restart(self, request: web.Request) -> web.Response:
        status, payload = await self.do_restart()
        return web.json_response(payload, status=status)

    async def link(self, request: web.Request) -> web.Response:
        body = await read_body(request)
        status, payload = self.do_link(body.get("peer"), body.get("blocked"))
        return web.json_response(payload, status=status)

    async def delay(self, request: web.Request) -> web.Response:
        body = await read_body(request)
        status, payload = self.do_delay(body.get("ms"))
        return web.json_response(payload, status=status)

    async def reset_state(self, request: web.Request) -> web.Response:
        if self.transport.crashed:
            return error_response(503, "node is crashed (fault injection)")

        raw = await request.read()
        if not raw.strip():
            body = {}
        else:
            try:
                body = await request.json()
            except ValueError:
                return error_response(400, "body must be JSON")
            if not isinstance(body, dict):
                return error_response(400, "body must be a JSON object")

        req_id = body.get("request_id")
        if req_id is None:
            req_id = f"reset-{uuid.uuid4().hex}"
        elif not isinstance(req_id, str) or not req_id:
            return error_response(400, "field 'request_id' must be a non-empty string")

        command = {"type": "RESET", "request_id": req_id}
        ok, index, leader = await self.raft.propose(command)
        if not ok:
            if index == 0:
                if leader in self.transport.peers:
                    raise web.HTTPTemporaryRedirect(self.transport.peers[leader] + request.path_qs)
                return error_response(503, "no leader known; retry later")
            log_event(self.logger, "admin_reset_state_unknown", logging.WARNING, index=index)
            return error_response(504, "not committed in time; outcome unknown, retry with the same request_id")

        record = self.state.requests.get(req_id)
        if record is None:
            result = {"ok": True, "reset": True, "cleared_incidents": 0, "released_units": []}
        elif record["command"] == command:
            result = record["result"]
        else:
            result = {"ok": False, "error": f"request_id {req_id} was already used for a different command"}
        log_event(self.logger, "admin_reset_state", request_id=req_id, index=index, result=result)
        return web.json_response({**result, "index": index}, status=200 if result["ok"] else 409)


async def read_body(request: web.Request) -> dict:
    """Return the JSON body as a dict, or {} if it is missing or not an object."""
    try:
        body = await request.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def error_response(status: int, error: str) -> web.Response:
    return web.json_response({"ok": False, "error": error}, status=status)
