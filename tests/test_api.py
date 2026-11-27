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


async def start_node(nid, urls, tmp_path):
    peers = {p: u for p, u in urls.items() if p != nid}
    logger = setup_logger(f"api_{nid}", tmp_path / "logs")
    transport = Transport(nid, peers, logger, timeout=0.3)
    state = StateMachine()
    raft = RaftNode(
        nid,
        peers,
        transport,
        MetadataStorage(tmp_path / nid, nid),
        logger,
        election_timeout_range=(0.15, 0.3),
        heartbeat_interval=0.05,
        apply_fn=state.apply,
    )
    ClientAPI(raft, state, peers, logger).register(transport.app)
    await transport.start("127.0.0.1", int(urls[nid].rsplit(":", 1)[1]))
    await raft.start()
    return raft, state, transport


@pytest.fixture
async def cluster(tmp_path):
    ids = ["helsinki", "tampere", "turku"]
    urls = {nid: f"http://127.0.0.1:{free_port()}" for nid in ids}
    nodes = {}
    for nid in ids:
        nodes[nid] = await start_node(nid, urls, tmp_path)
    for _ in range(100):
        leaders = [nid for nid, (r, _, _) in nodes.items() if r.role == Role.LEADER]
        if len(leaders) == 1:
            break
        await asyncio.sleep(0.05)
    else:
        pytest.fail("no leader elected")
    async with aiohttp.ClientSession() as session:
        yield nodes, urls, leaders[0], session, tmp_path
    for raft, _, transport in nodes.values():
        await raft.stop()
        await transport.close()


def dispatch_body(rid, inc, location="TUR", priority="low", **extra):
    return {"request_id": rid, "incident_id": inc, "location": location, "priority": priority, **extra}


async def post(session, url, body):
    async with session.post(url, json=body) as resp:
        return resp.status, await resp.json()


async def test_follower_redirects_to_leader(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)
    body_req = dispatch_body("r1", "INC-1", location="HEL", priority="low")
    async with session.post(f"{urls[follower]}/dispatch", json=body_req, allow_redirects=False) as resp:
        assert resp.status == 307
        assert resp.headers["Location"] == f"{urls[leader]}/dispatch"
    # aiohttp follows 307 with the same method and body
    status, body = await post(session, f"{urls[follower]}/dispatch", body_req)
    assert status == 200 and body["ok"] is True
    assert body["unit_id"] == "HEL-AMB-1"
    assert body["eta_minutes"] == 5.0
    assert "HEL-AMB-1" in body["reason"]


async def test_concurrent_dispatch_competing_for_nearest_and_last_eligible_unit(cluster):
    nodes, urls, leader, session, _ = cluster
    url = f"{urls[leader]}/dispatch"

    # 1. Two concurrent incidents in HEL should receive distinct nearest units
    results = await asyncio.gather(
        post(session, url, dispatch_body("a", "INC-A", location="HEL", priority="low")),
        post(session, url, dispatch_body("b", "INC-B", location="HEL", priority="low")),
    )
    assert [status for status, _ in results] == [200, 200]
    assigned_units = {body["unit_id"] for _, body in results}
    assert assigned_units == {"HEL-AMB-1", "HEL-AMB-2"}

    # 2. Occupy 2 of the 3 ALS units so only 1 ALS unit remains eligible for high priority
    s1, b1 = await post(session, url, dispatch_body("als1", "INC-ALS-1", location="HEL", priority="high"))
    s2, b2 = await post(session, url, dispatch_body("als2", "INC-ALS-2", location="TAM", priority="high"))
    assert s1 == 200 and b1["unit_id"] == "HEL-AMB-3"
    assert s2 == 200 and b2["unit_id"] == "TAM-AMB-3"

    # Race two high-priority incidents for the last eligible ALS unit (TUR-AMB-3)
    race = await asyncio.gather(
        post(session, url, dispatch_body("race1", "INC-RACE-1", location="TUR", priority="high")),
        post(session, url, dispatch_body("race2", "INC-RACE-2", location="TUR", priority="high")),
    )
    assert sorted(status for status, _ in race) == [200, 409]
    winner = "INC-RACE-1" if race[0][0] == 200 else "INC-RACE-2"
    winner_body = race[0][1] if race[0][0] == 200 else race[1][1]
    assert winner_body["unit_id"] == "TUR-AMB-3"

    for _ in range(40):  # followers apply after the next heartbeat carries leaderCommit
        if all(s.units["TUR-AMB-3"]["incident"] == winner for _, s, _ in nodes.values()):
            break
        await asyncio.sleep(0.05)
    snapshots = [s.snapshot() for _, s, _ in nodes.values()]
    assert snapshots[0]["units"]["TUR-AMB-3"]["incident"] == winner
    assert snapshots[0] == snapshots[1] == snapshots[2]


async def test_retry_and_request_id_reuse(cluster):
    _, urls, leader, session, _ = cluster
    url = f"{urls[leader]}/dispatch"
    req = dispatch_body("r1", "INC-1", location="TUR", priority="low")
    status, first = await post(session, url, req)
    assert status == 200 and first["unit_id"] == "TUR-AMB-1"

    status, rel = await post(session, f"{urls[leader]}/release", {"request_id": "r2", "unit_id": "TUR-AMB-1"})
    assert status == 200 and rel["returned_to"] == "TUR"

    # Retrying r1 returns the original success (including chosen unit) without assigning again
    status, body = await post(session, url, req)
    assert status == 200 and body["ok"] is True and body["unit_id"] == "TUR-AMB-1"

    async with session.get(f"{urls[leader]}/state") as resp:
        status, state = resp.status, await resp.json()
    assert status == 200 and state["consistency"] == "leader-confirmed"
    assert state["units"]["TUR-AMB-1"]["status"] == "AVAILABLE"
    assert state["incidents"]["INC-1"]["status"] == "RESOLVED"

    # Same request_id with different contents is refused
    status, body = await post(session, url, dispatch_body("r1", "INC-2", location="HEL", priority="high"))
    assert status == 409 and "different command" in body["error"]


async def test_state_rebuild_after_restart_from_wal(cluster):
    nodes, urls, leader, session, tmp_path = cluster
    follower = next(n for n in urls if n != leader)
    url = f"{urls[leader]}/dispatch"

    # Perform a mix of dispatch, release, and rejected requests
    s1, b1 = await post(session, url, dispatch_body("w1", "INC-W1", location="HEL", priority="low"))
    assert s1 == 200 and b1["unit_id"] == "HEL-AMB-1"
    s2, _ = await post(session, f"{urls[leader]}/release", {"request_id": "w2", "unit_id": "HEL-AMB-1"})
    assert s2 == 200
    s3, b3 = await post(session, url, dispatch_body("w3", "INC-W2", location="HEL", priority="low"))
    assert s3 == 200 and b3["unit_id"] == "HEL-AMB-2"  # idle-time tie-breaking preserved
    s4, _ = await post(session, url, dispatch_body("w4", "INC-W2", location="HEL", priority="low"))
    assert s4 == 409  # duplicate incident_id rejection recorded in dedupe table

    leader_raft, leader_state, _ = nodes[leader]
    target_applied = leader_raft.last_applied
    for _ in range(40):
        if nodes[follower][0].last_applied >= target_applied:
            break
        await asyncio.sleep(0.05)

    # Stop the follower and restart it with a fresh empty StateMachine using the same disk WAL
    old_raft, _, old_transport = nodes[follower]
    await old_raft.stop()
    await old_transport.close()

    nodes[follower] = await start_node(follower, urls, tmp_path)
    new_raft, new_state, _ = nodes[follower]
    for _ in range(60):
        if new_raft.last_applied >= target_applied:
            break
        await asyncio.sleep(0.05)

    assert new_state.snapshot() == leader_state.snapshot()
    assert new_state.requests == leader_state.requests


async def test_local_state_and_bad_requests(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)
    async with session.get(f"{urls[follower]}/state?local=1") as resp:
        body = await resp.json()
        assert resp.status == 200 and body["node"] == follower and "may lag" in body["consistency"]
    for bad in (
        {"incident_id": "INC-1", "location": "HEL", "priority": "low"},
        {"request_id": "", "incident_id": "INC-1", "location": "HEL", "priority": "low"},
        {"request_id": "r", "incident_id": "INC-1", "location": "HEL"},
        {"request_id": "r", "incident_id": "INC-1", "location": 5, "priority": "low"},
        [1, 2],
    ):
        status, _ = await post(session, f"{urls[leader]}/dispatch", bad)
        assert status == 400
    async with session.post(f"{urls[leader]}/release", data="not json") as resp:
        assert resp.status == 400


async def test_write_without_majority_fails_safely(cluster):
    nodes, urls, leader, session, _ = cluster
    for nid, (raft, _, transport) in nodes.items():
        if nid != leader:
            await raft.stop()
            await transport.close()
    status, body = await post(session, f"{urls[leader]}/dispatch", dispatch_body("r1", "INC-1", location="HEL", priority="high"))
    assert status == 504 and "retry with the same request_id" in body["error"]
    assert nodes[leader][1].units["HEL-AMB-3"]["status"] == "AVAILABLE"
