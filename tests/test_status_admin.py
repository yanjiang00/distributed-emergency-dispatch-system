"""Status/event stream (M7) and fault injection (M8) against a real 3-node cluster on localhost."""
import asyncio
import socket

import aiohttp
import pytest

from deds.log import setup_logger
from deds.node import build_node


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def start_node(nid, urls, tmp_path):
    peers = {p: u for p, u in urls.items() if p != nid}
    logger = setup_logger(f"m78_{nid}", tmp_path / "logs")
    transport, status_api = build_node(
        nid,
        peers,
        logger,
        data_dir=str(tmp_path / nid),
        election_timeout_range=(0.15, 0.3),
        heartbeat_interval=0.05,
        message_timeout=0.3,
    )
    await transport.start("127.0.0.1", int(urls[nid].rsplit(":", 1)[1]))
    await status_api.raft.start()
    return transport, status_api


async def wait_for(condition, timeout=5.0):
    """Poll condition() until it returns something truthy, or fail the test."""
    for _ in range(int(timeout / 0.05)):
        result = await condition()
        if result:
            return result
        await asyncio.sleep(0.05)
    pytest.fail("condition not reached in time")


@pytest.fixture
async def cluster(tmp_path):
    ids = ["helsinki", "tampere", "turku"]
    urls = {nid: f"http://127.0.0.1:{free_port()}" for nid in ids}
    nodes = {}
    for nid in ids:
        nodes[nid] = await start_node(nid, urls, tmp_path)
    async with aiohttp.ClientSession() as session:
        yield nodes, urls, session
    for transport, status_api in nodes.values():
        await status_api.raft.stop()
        await transport.close()


async def get(session, url):
    async with session.get(url) as resp:
        return resp.status, await resp.json()


async def post(session, url, body=None):
    async with session.post(url, json=body or {}, allow_redirects=False) as resp:
        return resp.status, await resp.json(content_type=None)


async def find_leader(session, urls, exclude=()):
    """Return the ID of the single node that reports itself leader, or None."""
    leaders = []
    for nid, url in urls.items():
        if nid in exclude:
            continue
        _, status = await get(session, url + "/status")
        if status["role"] == "LEADER" and not status["crashed"]:
            leaders.append(nid)
    return leaders[0] if len(leaders) == 1 else None


def dispatch_body(rid, inc, location="HEL", priority="low"):
    return {"request_id": rid, "incident_id": inc, "location": location, "priority": priority}


# ---------------------------------------------------------------- M7: status and events


async def test_status_reports_one_leader_and_raft_fields(cluster):
    nodes, urls, session = cluster
    leader = await wait_for(lambda: find_leader(session, urls))

    statuses = {}
    for nid, url in urls.items():
        code, statuses[nid] = await get(session, url + "/status")
        assert code == 200
    for nid, status in statuses.items():
        assert status["node_id"] == nid
        assert status["crashed"] is False
        assert len(status["units"]) == 9
        assert set(status["peers"]) == set(urls) - {nid}
    assert statuses[leader]["election_timer"] is None
    follower = next(nid for nid in urls if nid != leader)
    assert statuses[follower]["role"] == "FOLLOWER"
    assert statuses[follower]["leader_id"] == leader
    assert isinstance(statuses[follower]["election_timer"], float)


async def test_status_shows_committed_dispatch_in_log_and_fleet(cluster):
    nodes, urls, session = cluster
    leader = await wait_for(lambda: find_leader(session, urls))
    code, result = await post(session, urls[leader] + "/dispatch", dispatch_body("r1", "INC-1"))
    assert code == 200

    async def all_nodes_applied():
        for url in urls.values():
            _, status = await get(session, url + "/status")
            if "INC-1" not in status["incidents"]:
                return False
        return True

    await wait_for(all_nodes_applied)
    _, status = await get(session, urls[leader] + "/status")
    assert any(entry["command"].get("request_id") == "r1" for entry in status["log"])
    assert status["units"][result["unit_id"]]["status"] == "BUSY"


async def test_events_are_numbered_and_filtered_by_since(cluster):
    nodes, urls, session = cluster
    leader = await wait_for(lambda: find_leader(session, urls))
    code, first = await get(session, urls[leader] + "/events")
    assert code == 200
    names = [e["event"] for e in first["events"]]
    assert "elected_leader" in names
    assert "msg_sent" not in names  # heartbeat noise is kept out of the buffer
    seqs = [e["seq"] for e in first["events"]]
    assert seqs == sorted(seqs)

    await post(session, urls[leader] + "/dispatch", dispatch_body("r1", "INC-1"))
    _, newer = await get(session, urls[leader] + f"/events?since={first['last_seq']}")
    assert newer["events"]
    assert all(e["seq"] > first["last_seq"] for e in newer["events"])
    assert "command_applied" in [e["event"] for e in newer["events"]]

    code, _ = await get(session, urls[leader] + "/events?since=abc")
    assert code == 400


async def test_cors_headers_and_preflight(cluster):
    nodes, urls, session = cluster
    async with session.get(urls["helsinki"] + "/status") as resp:
        assert resp.headers["Access-Control-Allow-Origin"] == "*"
    async with session.options(urls["helsinki"] + "/dispatch") as resp:
        assert resp.status == 200
        assert "POST" in resp.headers["Access-Control-Allow-Methods"]


# ---------------------------------------------------------------- M8: fault injection


async def test_crashed_follower_rejects_requests_and_catches_up_after_restart(cluster):
    nodes, urls, session = cluster
    leader = await wait_for(lambda: find_leader(session, urls))
    follower = next(nid for nid in urls if nid != leader)

    code, _ = await post(session, urls[follower] + "/admin/crash")
    assert code == 200
    code, _ = await post(session, urls[follower] + "/admin/crash")
    assert code == 409
    code, _ = await post(session, urls[follower] + "/dispatch", dispatch_body("r0", "INC-0"))
    assert code == 503
    _, status = await get(session, urls[follower] + "/status")
    assert status["crashed"] is True

    # The other two nodes are still a majority, so the cluster keeps committing
    code, _ = await post(session, urls[leader] + "/dispatch", dispatch_body("r1", "INC-1"))
    assert code == 200

    code, _ = await post(session, urls[follower] + "/admin/restart")
    assert code == 200

    async def follower_caught_up():
        _, status = await get(session, urls[follower] + "/status")
        return "INC-1" in status["incidents"]

    await wait_for(follower_caught_up)


async def test_leader_crash_elects_new_leader_with_higher_term(cluster):
    nodes, urls, session = cluster
    old_leader = await wait_for(lambda: find_leader(session, urls))
    _, before = await get(session, urls[old_leader] + "/status")

    await post(session, urls[old_leader] + "/admin/crash")
    new_leader = await wait_for(lambda: find_leader(session, urls, exclude=[old_leader]))
    assert new_leader != old_leader
    _, after = await get(session, urls[new_leader] + "/status")
    assert after["term"] > before["term"]

    # The restarted old leader rejoins as a follower of the new leader
    await post(session, urls[old_leader] + "/admin/restart")

    async def old_leader_follows():
        _, status = await get(session, urls[old_leader] + "/status")
        return status["role"] == "FOLLOWER" and status["leader_id"] == new_leader

    await wait_for(old_leader_follows)


async def test_isolated_leader_cannot_commit_and_steps_down_after_heal(cluster):
    nodes, urls, session = cluster
    old_leader = await wait_for(lambda: find_leader(session, urls))
    others = [nid for nid in urls if nid != old_leader]

    # Partition: cut both links of the leader (one call per link is enough)
    for peer in others:
        code, _ = await post(session, urls[old_leader] + "/admin/link", {"peer": peer, "blocked": True})
        assert code == 200

    # The majority side elects a new leader and keeps working
    new_leader = await wait_for(lambda: find_leader(session, urls, exclude=[old_leader]))
    code, _ = await post(session, urls[new_leader] + "/dispatch", dispatch_body("r1", "INC-1"))
    assert code == 200

    # The isolated old leader cannot reach a majority: outcome unknown, nothing committed
    code, _ = await post(session, urls[old_leader] + "/dispatch", dispatch_body("r2", "INC-2", location="TUR"))
    assert code == 504

    # Heal: the old leader sees the higher term, steps down, and its log converges
    for peer in others:
        await post(session, urls[old_leader] + "/admin/link", {"peer": peer, "blocked": False})

    async def converged():
        _, status = await get(session, urls[old_leader] + "/status")
        return status["role"] == "FOLLOWER" and "INC-1" in status["incidents"] and "INC-2" not in status["incidents"]

    await wait_for(converged)


async def test_admin_input_validation_and_delay(cluster):
    nodes, urls, session = cluster
    url = urls["helsinki"]
    code, _ = await post(session, url + "/admin/link", {"peer": "nowhere", "blocked": True})
    assert code == 400
    code, _ = await post(session, url + "/admin/link", {"peer": "tampere", "blocked": "yes"})
    assert code == 400
    code, _ = await post(session, url + "/admin/delay", {"ms": -5})
    assert code == 400
    code, _ = await post(session, url + "/admin/restart")
    assert code == 409  # not crashed

    code, _ = await post(session, url + "/admin/delay", {"ms": 50})
    assert code == 200
    _, status = await get(session, url + "/status")
    assert status["delay_ms"] == 50
