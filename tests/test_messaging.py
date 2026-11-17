import json
import socket

import aiohttp
import pytest

from deds.log import setup_logger
from deds.messaging import Message, Transport


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
async def pair(tmp_path):
    pa, pb = free_port(), free_port()
    a = Transport("a", {"b": f"http://127.0.0.1:{pb}"}, setup_logger("a", tmp_path), timeout=0.5)
    b = Transport("b", {"a": f"http://127.0.0.1:{pa}"}, setup_logger("b", tmp_path), timeout=0.5)

    async def echo(msg):
        return b.message("HelloReply", msg.src, msg.payload)

    b.on("Hello", echo)
    await a.start("127.0.0.1", pa)
    await b.start("127.0.0.1", pb)
    yield a, b, pb
    await a.close()
    await b.close()


async def test_request_reply_and_log(pair, tmp_path):
    a, _, _ = pair
    reply = await a.send(a.message("Hello", "b", {"seq": 7}))
    assert reply == Message("HelloReply", "b", "a", {"seq": 7})
    events = [json.loads(line) for line in (tmp_path / "b.jsonl").read_text().splitlines()]
    received = [e for e in events if e["event"] == "msg_received"]
    assert received[0]["from"] == "a" and received[0]["type"] == "Hello" and "ts" in received[0]


async def test_unreachable_peer_returns_none(tmp_path):
    t = Transport("a", {"b": f"http://127.0.0.1:{free_port()}"}, setup_logger("x", tmp_path), timeout=0.5)
    await t.start("127.0.0.1", free_port())
    assert await t.send(t.message("Hello", "b")) is None
    await t.close()


@pytest.mark.parametrize("body", [
    "not json",
    {"type": "Hello", "from": "a"},                                  # missing "to"
    {"type": "Hello", "from": "a", "to": "b", "payload": []},        # payload not an object
    {"type": "Hello", "from": "stranger", "to": "b"},                # unknown sender
    {"type": "Hello", "from": "a", "to": "c"},                       # wrong recipient
    {"type": "Nope", "from": "a", "to": "b"},                        # no handler
])
async def test_invalid_messages_rejected(pair, body):
    _, _, pb = pair
    data = body if isinstance(body, str) else json.dumps(body)
    async with aiohttp.ClientSession() as s:
        async with s.post(f"http://127.0.0.1:{pb}/message", data=data) as resp:
            assert resp.status == 400
