"""Client API (M6): dispatch, release and state endpoints on every node.

POST /dispatch {"request_id", "incident_id", "location", "priority", "required_capability"?, "incident_type"?}
POST /release  {"request_id", "unit_id"}
GET  /state            leader-confirmed read of fleet and incidents
GET  /state?local=1    this node's applied state, may lag behind the leader

Responses:
  200 {"ok": true, "unit_id"?, "eta_minutes"?, "reason"?, "index"}   committed and applied
  409 {"ok": false, "error", "index"}                                committed but rejected by the state machine
  307 Location: <leader URL>         this node is a follower; resend there
  503 {"ok": false, "error"}         no leader known (e.g. during an election); retry later
  504 {"ok": false, "error"}         not committed in time (e.g. no majority); outcome unknown,
                                     retry with the same request_id
  400 {"ok": false, "error"}         malformed request
"""
from __future__ import annotations

import logging
from typing import Dict, Optional, Tuple

from aiohttp import web

from deds.log import log_event
from deds.raft import RaftNode
from deds.state import StateMachine

DISPATCH_FIELDS = (
    ("request_id", "incident_id", "location", "priority"),
    ("required_capability", "incident_type"),
)
RELEASE_FIELDS = (("request_id", "unit_id"), ())


class ClientAPI:
    def __init__(self, raft: RaftNode, state: StateMachine, peers: Dict[str, str], logger: logging.Logger):
        self.raft = raft
        self.state = state
        self.peers = peers
        self.logger = logger

    def register(self, app: web.Application) -> None:
        app.router.add_post("/dispatch", self.dispatch)
        app.router.add_post("/release", self.release)
        app.router.add_get("/state", self.get_state)

    async def dispatch(self, request: web.Request) -> web.Response:
        command, error = await read_command(request, "ASSIGN", DISPATCH_FIELDS)
        return error or await self._submit(request, command)

    async def release(self, request: web.Request) -> web.Response:
        command, error = await read_command(request, "RELEASE", RELEASE_FIELDS)
        return error or await self._submit(request, command)

    async def get_state(self, request: web.Request) -> web.Response:
        if request.query.get("local"):
            return web.json_response({
                "consistency": "local, may lag behind the leader",
                "node": self.raft.node_id,
                "last_applied": self.raft.last_applied,
                **self.state.snapshot(),
            })
        # shortcut: each read appends a NOOP to the log; switch to ReadIndex if reads become frequent
        ok, index, leader = await self.raft.propose({"type": "NOOP"})
        if not ok:
            return self._failed(request, index, leader)
        return web.json_response({"consistency": "leader-confirmed", "index": index, **self.state.snapshot()})

    async def _submit(self, request: web.Request, command: dict) -> web.Response:
        ok, index, leader = await self.raft.propose(command)
        if not ok:
            return self._failed(request, index, leader)
        # Our entry is committed and applied, so the request record exists
        record = self.state.requests[command["request_id"]]
        if record["command"] == command:
            result = record["result"]
        else:
            result = {"ok": False, "error": f"request_id {command['request_id']} was already used for a different command"}
        log_event(self.logger, "client_request", request_id=command["request_id"], index=index, result=result)
        return web.json_response({**result, "index": index}, status=200 if result["ok"] else 409)

    def _failed(self, request: web.Request, index: int, leader: Optional[str]) -> web.Response:
        if index == 0:  # propose() was refused because this node is not the leader
            if leader in self.peers:
                raise web.HTTPTemporaryRedirect(self.peers[leader] + request.path_qs)
            return error_response(503, "no leader known; retry later")
        log_event(self.logger, "client_request_unknown", logging.WARNING, index=index)
        return error_response(504, "not committed in time; outcome unknown, retry with the same request_id")


async def read_command(request: web.Request, command_type: str, fields) -> Tuple[dict, Optional[web.Response]]:
    """Build a canonical command from the request body, so retries compare equal."""
    required, optional = fields
    try:
        body = await request.json()
    except ValueError:
        return {}, error_response(400, "body must be JSON")
    if not isinstance(body, dict):
        return {}, error_response(400, "body must be a JSON object")
    command = {"type": command_type}
    for name in required:
        value = body.get(name)
        if not isinstance(value, str) or not value:
            return {}, error_response(400, f"field '{name}' must be a non-empty string")
        command[name] = value
    for name in optional:
        value = body.get(name)
        if value is not None and not isinstance(value, str):
            return {}, error_response(400, f"field '{name}' must be a string")
        command[name] = value
    return command, None


def error_response(status: int, error: str) -> web.Response:
    return web.json_response({"ok": False, "error": error}, status=status)
