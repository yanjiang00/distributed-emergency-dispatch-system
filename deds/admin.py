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
from typing import Callable, Tuple

from aiohttp import web

from deds.log import log_event
from deds.messaging import Transport
from deds.raft import RaftNode
from deds.state import StateMachine

# Paths that keep working while the node is crashed, so we can still watch and restart it
ALWAYS_ON_PATHS = ("/status", "/events", "/admin/")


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

    def register(self, app: web.Application) -> None:
        app.router.add_post("/admin/crash", self.crash)
        app.router.add_post("/admin/restart", self.restart)
        app.router.add_post("/admin/link", self.link)
        app.router.add_post("/admin/delay", self.delay)
        app.middlewares.append(self.reject_while_crashed)

    @web.middleware
    async def reject_while_crashed(self, request: web.Request, handler):
        if self.transport.crashed and not request.path.startswith(ALWAYS_ON_PATHS):
            return error_response(503, "node is crashed (fault injection)")
        return await handler(request)

    async def crash(self, request: web.Request) -> web.Response:
        if self.transport.crashed:
            return error_response(409, "node is already crashed")
        self.transport.crashed = True
        await self.raft.stop()
        log_event(self.logger, "admin_crash", term=self.raft.current_term)
        return web.json_response({"ok": True, "crashed": True})

    async def restart(self, request: web.Request) -> web.Response:
        if not self.transport.crashed:
            return error_response(409, "node is not crashed")
        # Like a real restart: term, vote and log come back from disk; the state machine
        # starts empty and is rebuilt by re-applying entries as they become committed again
        raft, state = self.make_node()
        self.raft = raft
        for api in self.apis:
            api.raft = raft
            api.state = state
        self.transport.crashed = False
        await raft.start()
        log_event(self.logger, "admin_restart", term=raft.current_term, last_log_index=raft.last_log_index)
        return web.json_response({"ok": True, "crashed": False, "term": raft.current_term})

    async def link(self, request: web.Request) -> web.Response:
        body = await read_body(request)
        peer = body.get("peer")
        blocked = body.get("blocked")
        if peer not in self.transport.peers:
            return error_response(400, f"unknown peer {peer}; expected one of {sorted(self.transport.peers)}")
        if not isinstance(blocked, bool):
            return error_response(400, "field 'blocked' must be true or false")
        if blocked:
            self.transport.blocked_peers.add(peer)
        else:
            self.transport.blocked_peers.discard(peer)
        log_event(self.logger, "admin_link", peer=peer, blocked=blocked)
        return web.json_response({"ok": True, "blocked_peers": sorted(self.transport.blocked_peers)})

    async def delay(self, request: web.Request) -> web.Response:
        body = await read_body(request)
        ms = body.get("ms")
        if not isinstance(ms, int) or isinstance(ms, bool) or ms < 0:
            return error_response(400, "field 'ms' must be a non-negative integer")
        self.transport.delay = ms / 1000
        log_event(self.logger, "admin_delay", ms=ms)
        return web.json_response({"ok": True, "delay_ms": ms})


async def read_body(request: web.Request) -> dict:
    """Return the JSON body as a dict, or {} if it is missing or not an object."""
    try:
        body = await request.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def error_response(status: int, error: str) -> web.Response:
    return web.json_response({"ok": False, "error": error}, status=status)
