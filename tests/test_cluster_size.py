"""Cluster size scaling tests (M9): 3, 4, and 5 node Raft clusters on localhost."""
import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import socket

import aiohttp
import pytest

from deds.log import setup_logger
from deds.node import build_node

ALL_NODE_IDS = ["helsinki", "tampere", "turku", "oulu", "espoo"]
REPO_ROOT = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@asynccontextmanager
async def start_cluster(node_ids, tmp_path, tag):
    """Start a localhost Raft cluster for the given node_ids and stop all nodes on exit."""
    urls = {nid: f"http://127.0.0.1:{free_port()}" for nid in node_ids}
    nodes = {}
    try:
        for nid in node_ids:
            peers = {p: u for p, u in urls.items() if p != nid}
            logger = setup_logger(f"m9_{tag}_{nid}", tmp_path / "logs")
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
            nodes[nid] = (transport, status_api)
        yield nodes, urls
    finally:
        for transport, status_api in nodes.values():
            await status_api.raft.stop()
            await transport.close()


async def wait_for(condition, timeout=6.0):
    """Poll condition() until it returns something truthy, or fail the test."""
    for _ in range(int(timeout / 0.05)):
        result = await condition()
        if result:
            return result
        await asyncio.sleep(0.05)
    pytest.fail("condition not reached in time")


async def get(session, url):
    async with session.get(url) as resp:
        return resp.status, await resp.json()


async def post(session, url, body=None, allow_redirects=False):
    async with session.post(url, json=body if body is not None else {}, allow_redirects=allow_redirects) as resp:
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


@pytest.mark.parametrize("size,expected_majority", [(3, 2), (4, 3), (5, 3)])
async def test_election_and_replication_at_3_4_and_5_nodes(tmp_path, size, expected_majority):
    node_ids = ALL_NODE_IDS[:size]
    async with start_cluster(node_ids, tmp_path, f"rep_{size}") as (nodes, urls):
        async with aiohttp.ClientSession() as session:
            leader = await wait_for(lambda: find_leader(session, urls))

            for transport, status_api in nodes.values():
                assert status_api.raft.total_nodes == size
                assert status_api.raft.majority == expected_majority
                assert len(status_api.raft.peers) == size - 1

            follower = next(nid for nid in node_ids if nid != leader)
            code, body = await post(
                session,
                urls[follower] + "/dispatch",
                dispatch_body("r1", "INC-1"),
                allow_redirects=True,
            )
            assert code == 200 and body["ok"] is True

            async def all_converged():
                statuses = []
                for url in urls.values():
                    _, st = await get(session, url + "/status")
                    if "INC-1" not in st["incidents"]:
                        return None
                    statuses.append(st)
                return statuses

            statuses = await wait_for(all_converged)
            first = statuses[0]
            for st in statuses[1:]:
                assert st["units"] == first["units"]
                assert st["incidents"] == first["incidents"]
                assert st["commit_index"] == first["commit_index"]
                assert st["last_applied"] == first["last_applied"]


@pytest.mark.parametrize("size", [4, 5])
async def test_leader_failover_and_rejoin_in_4_and_5_node_clusters(tmp_path, size):
    node_ids = ALL_NODE_IDS[:size]
    async with start_cluster(node_ids, tmp_path, f"failover_{size}") as (_, urls):
        async with aiohttp.ClientSession() as session:
            old_leader = await wait_for(lambda: find_leader(session, urls))
            _, before = await get(session, urls[old_leader] + "/status")

            code, _ = await post(session, urls[old_leader] + "/admin/crash")
            assert code == 200

            new_leader = await wait_for(lambda: find_leader(session, urls, exclude=[old_leader]))
            assert new_leader != old_leader
            _, after = await get(session, urls[new_leader] + "/status")
            assert after["term"] > before["term"]

            code, body = await post(session, urls[new_leader] + "/dispatch", dispatch_body("r-failover", "INC-FO"))
            assert code == 200 and body["ok"] is True

            code, _ = await post(session, urls[old_leader] + "/admin/restart")
            assert code == 200

            async def old_leader_rejoined():
                _, st = await get(session, urls[old_leader] + "/status")
                return st["role"] == "FOLLOWER" and st["leader_id"] == new_leader and "INC-FO" in st["incidents"]

            await wait_for(old_leader_rejoined)


@pytest.mark.parametrize("size,tolerable_failures", [(3, 1), (4, 1), (5, 2)])
async def test_quorum_fault_tolerance_boundary(tmp_path, size, tolerable_failures):
    node_ids = ALL_NODE_IDS[:size]
    async with start_cluster(node_ids, tmp_path, f"quorum_{size}") as (_, urls):
        async with aiohttp.ClientSession() as session:
            leader = await wait_for(lambda: find_leader(session, urls))
            followers = [nid for nid in node_ids if nid != leader]

            # Crash up to tolerable_failures followers: quorum still holds
            for nid in followers[:tolerable_failures]:
                code, _ = await post(session, urls[nid] + "/admin/crash")
                assert code == 200

            code, body = await post(session, urls[leader] + "/dispatch", dispatch_body("req-ok", "INC-OK"))
            assert code == 200 and body["ok"] is True

            # Crash one more follower: cluster loses quorum (1/3, 2/4, 2/5)
            extra = followers[tolerable_failures]
            code, _ = await post(session, urls[extra] + "/admin/crash")
            assert code == 200

            code, body = await post(
                session,
                urls[leader] + "/dispatch",
                dispatch_body("req-noq", "INC-NOQ", location="TAM"),
            )
            assert code == 504
            _, st = await get(session, urls[leader] + "/status")
            assert "INC-NOQ" not in st["incidents"]

            # Restore quorum by restarting the last crashed follower and retry with the same request_id
            code, _ = await post(session, urls[extra] + "/admin/restart")
            assert code == 200

            live_nodes = [nid for nid in node_ids if nid not in followers[:tolerable_failures]]
            await wait_for(lambda: find_leader(session, {nid: urls[nid] for nid in live_nodes}))

            code, body = await post(
                session,
                urls[leader] + "/dispatch",
                dispatch_body("req-noq", "INC-NOQ", location="TAM"),
                allow_redirects=True,
            )
            assert code == 200 and body["ok"] is True

            async def live_converged():
                for nid in live_nodes:
                    _, node_st = await get(session, urls[nid] + "/status")
                    if "INC-NOQ" not in node_st["incidents"]:
                        return False
                return True

            await wait_for(live_converged)


@pytest.mark.parametrize(
    "filename,expected_count",
    [
        ("config.local.json", 3),
        ("config.local.4.json", 4),
        ("config.local.5.json", 5),
        ("config.vm.json", 3),
        ("config.vm.4.json", 4),
        ("config.vm.5.json", 5),
    ],
)
def test_cluster_config_files_are_valid(filename, expected_count):
    data = json.loads((REPO_ROOT / filename).read_text())
    nodes = data["nodes"]
    assert len(nodes) == expected_count
    endpoints = set()
    for nid, cfg in nodes.items():
        assert isinstance(nid, str) and nid
        assert isinstance(cfg["host"], str) and cfg["host"]
        assert isinstance(cfg["port"], int) and not isinstance(cfg["port"], bool)
        endpoint = (cfg["host"], cfg["port"])
        assert endpoint not in endpoints
        endpoints.add(endpoint)
