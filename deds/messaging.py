"""Peer messaging: JSON messages over HTTP POST, request/reply with timeouts.

Every message is {"type", "from", "to", "payload"}. A sender POSTs a message to
the peer's /message endpoint and the peer answers with a reply message in the
HTTP response body, so each RPC (e.g. RequestVote -> VoteReply) is one round trip.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Dict, Optional, Set

import aiohttp
from aiohttp import web

from deds.log import log_event


@dataclass
class Message:
    type: str
    src: str
    dst: str
    payload: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {"type": self.type, "from": self.src, "to": self.dst, "payload": self.payload}

    @classmethod
    def from_dict(cls, data: object) -> "Message":
        if not isinstance(data, dict):
            raise ValueError("message must be a JSON object")
        for key in ("type", "from", "to"):
            if not isinstance(data.get(key), str):
                raise ValueError(f"field '{key}' must be a string")
        payload = data.get("payload", {})
        if not isinstance(payload, dict):
            raise ValueError("field 'payload' must be an object")
        return cls(data["type"], data["from"], data["to"], payload)


Handler = Callable[[Message], Awaitable[Message]]


class Transport:
    def __init__(self, node_id: str, peers: Dict[str, str], logger: logging.Logger, timeout: float = 1.0):
        """peers maps peer node ID to its base URL, e.g. {"tampere": "http://10.0.0.2:8002"}."""
        self.node_id = node_id
        self.peers = peers
        self.logger = logger
        self.timeout = timeout
        self.handlers: Dict[str, Handler] = {}
        # other modules (client API, status) add their routes here before start()
        self.app = web.Application()
        self.app.router.add_post("/message", self._receive)
        # fault injection (M8), changed by the /admin endpoints
        self.crashed = False
        self.blocked_peers: Set[str] = set()
        self.delay = 0.0  # seconds added before every outgoing message
        # peer ID -> time.monotonic() of the last reply from it, shown by GET /status
        self.last_reply: Dict[str, float] = {}
        self._session: Optional[aiohttp.ClientSession] = None
        self._runner: Optional[web.AppRunner] = None

    def on(self, msg_type: str, handler: Handler) -> None:
        self.handlers[msg_type] = handler

    def message(self, msg_type: str, dst: str, payload: Optional[dict] = None) -> Message:
        return Message(msg_type, self.node_id, dst, payload or {})

    async def start(self, host: str, port: int) -> None:
        self._runner = web.AppRunner(self.app, access_log=None)
        await self._runner.setup()
        await web.TCPSite(self._runner, host, port).start()
        self._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=self.timeout))
        log_event(self.logger, "transport_started", host=host, port=port, peers=sorted(self.peers))

    async def close(self) -> None:
        if self._session:
            await self._session.close()
        if self._runner:
            await self._runner.cleanup()

    async def send(self, msg: Message) -> Optional[Message]:
        """Send msg to its peer and return the reply, or None on timeout/network/protocol error."""
        url = self.peers.get(msg.dst)
        if url is None:
            raise ValueError(f"unknown peer '{msg.dst}'")
        # A blocked link behaves like a lost message: the caller sees the same None as on a timeout
        if self.crashed or msg.dst in self.blocked_peers:
            log_event(self.logger, "msg_dropped", type=msg.type, to=msg.dst)
            return None
        if self.delay > 0:
            await asyncio.sleep(self.delay)
        log_event(self.logger, "msg_sent", type=msg.type, to=msg.dst)
        try:
            async with self._session.post(f"{url}/message", json=msg.to_dict()) as resp:
                body = await resp.json(content_type=None)
                if resp.status != 200:
                    raise ValueError(f"HTTP {resp.status}: {body}")
                reply = Message.from_dict(body)
        except asyncio.TimeoutError:
            log_event(self.logger, "msg_failed", logging.WARNING, type=msg.type, to=msg.dst, error="timeout")
            return None
        except (aiohttp.ClientError, ValueError) as e:
            log_event(self.logger, "msg_failed", logging.WARNING, type=msg.type, to=msg.dst, error=str(e))
            return None
        log_event(self.logger, "reply_received", type=reply.type, **{"from": reply.src})
        self.last_reply[msg.dst] = time.monotonic()
        return reply

    async def _receive(self, request: web.Request) -> web.Response:
        # trust boundary: validate everything that arrives from the network
        try:
            msg = Message.from_dict(await request.json())
        except ValueError as e:  # includes malformed JSON
            log_event(self.logger, "msg_rejected", logging.WARNING, error=str(e))
            return web.json_response({"error": str(e)}, status=400)
        if msg.dst != self.node_id or msg.src not in self.peers:
            error = f"bad addressing: from={msg.src} to={msg.dst}"
            log_event(self.logger, "msg_rejected", logging.WARNING, type=msg.type, error=error)
            return web.json_response({"error": error}, status=400)
        # Also refuse incoming messages, so blocking a link on one node cuts both directions
        if self.crashed or msg.src in self.blocked_peers:
            log_event(self.logger, "msg_dropped", type=msg.type, **{"from": msg.src})
            return web.json_response({"error": "link blocked by fault injection"}, status=503)
        handler = self.handlers.get(msg.type)
        if handler is None:
            log_event(self.logger, "msg_rejected", logging.WARNING, type=msg.type, error="no handler")
            return web.json_response({"error": f"unknown message type '{msg.type}'"}, status=400)
        log_event(self.logger, "msg_received", type=msg.type, **{"from": msg.src})
        reply = await handler(msg)
        return web.json_response(reply.to_dict())
