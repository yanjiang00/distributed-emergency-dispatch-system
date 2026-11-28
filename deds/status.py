"""Status and event stream (M7): every node reports its own state to the console.

GET /status            this node's Raft state, peer links, recent log entries, fleet and incidents
GET /events?since=N    events from the in-memory buffer with seq > N (poll with the last seq you saw)

All responses carry CORS headers, so the browser console can call any node directly.
"""
from __future__ import annotations

import time

from aiohttp import web

from deds.log import EventBuffer
from deds.messaging import Transport
from deds.raft import RaftNode, Role
from deds.state import StateMachine

LOG_TAIL = 20  # how many of the newest log entries /status returns


class StatusAPI:
    def __init__(self, raft: RaftNode, state: StateMachine, transport: Transport, events: EventBuffer):
        self.raft = raft
        self.state = state
        self.transport = transport
        self.events = events

    def register(self, app: web.Application) -> None:
        app.router.add_get("/status", self.get_status)
        app.router.add_get("/events", self.get_events)
        app.middlewares.append(cors_middleware)

    async def get_status(self, request: web.Request) -> web.Response:
        return web.json_response(self.snapshot())

    def snapshot(self) -> dict:
        raft = self.raft
        now = time.monotonic()

        # Seconds left before this node starts an election; a leader has no election timer
        election_timer = None
        if not self.transport.crashed and raft.role != Role.LEADER and raft.election_deadline is not None:
            election_timer = round(max(0.0, raft.election_deadline - now), 2)

        peers = {}
        for peer in sorted(raft.peers):
            last = self.transport.last_reply.get(peer)
            peers[peer] = {
                "blocked": peer in self.transport.blocked_peers,
                "seconds_since_reply": None if last is None else round(now - last, 2),
            }

        log_tail = [entry.to_dict() for entry in raft.log[-LOG_TAIL:] if entry.index > 0]
        is_leader = raft.role == Role.LEADER

        return {
            "node_id": raft.node_id,
            "crashed": self.transport.crashed,
            "role": raft.role.value,
            "term": raft.current_term,
            "voted_for": raft.voted_for,
            "leader_id": raft.leader_id,
            "commit_index": raft.commit_index,
            "last_applied": raft.last_applied,
            "last_log_index": raft.last_log_index,
            "last_log_term": raft.last_log_term,
            "total_nodes": raft.total_nodes,
            "quorum_size": raft.majority,
            "heartbeat_ms": int(round(raft.heartbeat_interval * 1000)),
            "election_timeout_range": [raft.election_timeout_range[0], raft.election_timeout_range[1]],
            "election_timer": election_timer,
            "delay_ms": int(self.transport.delay * 1000),
            "next_index": dict(raft.next_index) if is_leader else {},
            "match_index": dict(raft.match_index) if is_leader else {},
            "votes_received": sorted(raft.votes_received),
            "peers": peers,
            "log": log_tail,
            **self.state.snapshot(),
        }

    async def get_events(self, request: web.Request) -> web.Response:
        try:
            since = int(request.query.get("since", "0"))
        except ValueError:
            return web.json_response({"ok": False, "error": "since must be an integer"}, status=400)
        return web.json_response({
            "node_id": self.raft.node_id,
            "last_seq": self.events.last_seq,
            "events": self.events.since(since),
        })


def add_cors_headers(headers) -> None:
    headers["Access-Control-Allow-Origin"] = "*"
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    headers["Access-Control-Allow-Headers"] = "Content-Type"
    headers["Access-Control-Expose-Headers"] = "Location"


@web.middleware
async def cors_middleware(request: web.Request, handler):
    # The browser sends OPTIONS before a JSON POST to ask whether it is allowed
    if request.method == "OPTIONS":
        response = web.Response()
        add_cors_headers(response.headers)
        return response
    try:
        response = await handler(request)
    except web.HTTPException as e:  # e.g. the 307 redirect from a follower to the leader
        add_cors_headers(e.headers)
        raise
    add_cors_headers(response.headers)
    return response
