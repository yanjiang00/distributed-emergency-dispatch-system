"""Client API against a real 3-node cluster over HTTP on localhost."""
import asyncio
import socket

import aiohttp
import pytest

from deds.api import ClientAPI
from deds.log import setup_logger
from deds.messaging import Transport
from deds.raft import RaftNode, Role
from deds.state import StateMachine
from deds.storage import MetadataStorage


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
async def cluster(tmp_path):
    ids = ["helsinki", "tampere", "turku"]
    urls = {nid: f"http://127.0.0.1:{free_port()}" for nid in ids}
    nodes = {}
    for nid in ids:
        peers = {p: u for p, u in urls.items() if p != nid}
        logger = setup_logger(f"api_{nid}", tmp_path / "logs")
        transport = Transport(nid, peers, logger, timeout=0.3)
        state = StateMachine()
        raft = RaftNode(nid, peers, transport, MetadataStorage(tmp_path / nid, nid), logger,
                        election_timeout_range=(0.15, 0.3), heartbeat_interval=0.05, apply_fn=state.apply)
        ClientAPI(raft, state, peers, logger).register(transport.app)
        await transport.start("127.0.0.1", int(urls[nid].rsplit(":", 1)[1]))
        await raft.start()
        nodes[nid] = (raft, state, transport)
    for _ in range(100):
        leaders = [nid for nid, (r, _, _) in nodes.items() if r.role == Role.LEADER]
        if len(leaders) == 1:
            break
        await asyncio.sleep(0.05)
    else:
        pytest.fail("no leader elected")
    async with aiohttp.ClientSession() as session:
        yield nodes, urls, leaders[0], session
    for raft, _, transport in nodes.values():
        await raft.stop()
        await transport.close()


def dispatch_body(rid, unit, inc):
    return {"request_id": rid, "unit_id": unit, "incident_id": inc, "incident_type": "Fall", "location": "Kupittaa, Turku"}


async def post(session, url, body):
    async with session.post(url, json=body) as resp:
        return resp.status, await resp.json()


async def test_follower_redirects_to_leader(cluster):
    _, urls, leader, session = cluster
    follower = next(n for n in urls if n != leader)
    async with session.post(f"{urls[follower]}/dispatch", json=dispatch_body("r1", "HEL-AMB-1", "INC-1"),
                            allow_redirects=False) as resp:
        assert resp.status == 307
        assert resp.headers["Location"] == f"{urls[leader]}/dispatch"
    # aiohttp follows 307 with the same method and body
    status, body = await post(session, f"{urls[follower]}/dispatch", dispatch_body("r1", "HEL-AMB-1", "INC-1"))
    assert status == 200 and body["ok"] is True


async def test_concurrent_dispatch_same_unit_one_wins_and_nodes_converge(cluster):
    nodes, urls, leader, session = cluster
    results = await asyncio.gather(
        post(session, f"{urls[leader]}/dispatch", dispatch_body("a", "TAM-AMB-2", "INC-A")),
        post(session, f"{urls[leader]}/dispatch", dispatch_body("b", "TAM-AMB-2", "INC-B")),
    )
    assert sorted(status for status, _ in results) == [200, 409]
    winner = "INC-A" if results[0][0] == 200 else "INC-B"
    for _ in range(40):  # followers apply after the next heartbeat carries leaderCommit
        if all(s.units["TAM-AMB-2"]["incident"] == winner for _, s, _ in nodes.values()):
            break
        await asyncio.sleep(0.05)
    snapshots = [s.snapshot() for _, s, _ in nodes.values()]
    assert snapshots[0]["units"]["TAM-AMB-2"] == {"type": "BLS", "status": "BUSY", "incident": winner}
    assert snapshots[0] == snapshots[1] == snapshots[2]


async def test_retry_and_request_id_reuse(cluster):
    _, urls, leader, session = cluster
    url = f"{urls[leader]}/dispatch"
    assert (await post(session, url, dispatch_body("r1", "TUR-AMB-1", "INC-1")))[0] == 200
    status, _ = await post(session, f"{urls[leader]}/release", {"request_id": "r2", "unit_id": "TUR-AMB-1"})
    assert status == 200
    # Retrying r1 returns the original success but does not assign the unit again
    status, body = await post(session, url, dispatch_body("r1", "TUR-AMB-1", "INC-1"))
    assert status == 200 and body["ok"] is True
    status, state = 0, None
    async with session.get(f"{urls[leader]}/state") as resp:
        status, state = resp.status, await resp.json()
    assert status == 200 and state["consistency"] == "leader-confirmed"
    assert state["units"]["TUR-AMB-1"]["status"] == "AVAILABLE"
    assert state["incidents"]["INC-1"]["status"] == "RESOLVED"
    # Same request_id with different contents is refused
    status, body = await post(session, url, dispatch_body("r1", "TUR-AMB-2", "INC-2"))
    assert status == 409 and "different command" in body["error"]


async def test_local_state_and_bad_requests(cluster):
    _, urls, leader, session = cluster
    follower = next(n for n in urls if n != leader)
    async with session.get(f"{urls[follower]}/state?local=1") as resp:
        body = await resp.json()
        assert resp.status == 200 and body["node"] == follower and "may lag" in body["consistency"]
    for bad in ({"unit_id": "HEL-AMB-1", "incident_id": "INC-1"}, {"request_id": "", "unit_id": "x", "incident_id": "y"},
                {"request_id": "r", "unit_id": "HEL-AMB-1", "incident_id": "INC-1", "location": 5}, [1, 2]):
        status, _ = await post(session, f"{urls[leader]}/dispatch", bad)
        assert status == 400
    async with session.post(f"{urls[leader]}/release", data="not json") as resp:
        assert resp.status == 400


async def test_write_without_majority_fails_safely(cluster):
    nodes, urls, leader, session = cluster
    for nid, (raft, _, transport) in nodes.items():
        if nid != leader:
            await raft.stop()
            await transport.close()
    status, body = await post(session, f"{urls[leader]}/dispatch", dispatch_body("r1", "HEL-AMB-3", "INC-1"))
    assert status == 504 and "retry with the same request_id" in body["error"]
    assert nodes[leader][1].units["HEL-AMB-3"]["status"] == "AVAILABLE"
