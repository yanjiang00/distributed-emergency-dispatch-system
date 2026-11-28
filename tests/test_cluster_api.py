"""Tests for ClusterAPI aggregation, proxy routing, static UI serving, and enriched status."""
import asyncio
import socket

import aiohttp
import pytest

from deds.cluster import DEFAULT_UI_DIR
from deds.log import setup_logger
from deds.node import build_node


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def wait_for(condition, timeout=5.0):
    for _ in range(int(timeout / 0.05)):
        result = await condition()
        if result:
            return result
        await asyncio.sleep(0.05)
    pytest.fail("condition not reached in time")


async def start_node(nid, nodes_cfg, tmp_path, ui_dir):
    peers = {p: f"http://{info['host']}:{info['port']}" for p, info in nodes_cfg.items() if p != nid}
    me = nodes_cfg[nid]
    logger = setup_logger(f"cluster_{nid}", tmp_path / "logs")
    transport, status_api = build_node(
        nid,
        peers,
        logger,
        data_dir=str(tmp_path / nid),
        election_timeout_range=(0.15, 0.3),
        heartbeat_interval=0.05,
        message_timeout=0.3,
        nodes_config=nodes_cfg,
        local_url=f"http://127.0.0.1:{me['port']}",
        ui_dir=ui_dir,
    )
    await transport.start("127.0.0.1", me["port"])
    await status_api.raft.start()
    return transport, status_api


@pytest.fixture
async def cluster(tmp_path):
    ui_dir = tmp_path / "frontend" / "dist"
    assets_dir = ui_dir / "assets"
    assets_dir.mkdir(parents=True)
    (ui_dir / "index.html").write_text("<html><body>DEDS Test Console</body></html>", encoding="utf-8")
    (ui_dir / "app.js").write_text("console.log('deds');", encoding="utf-8")
    (assets_dir / "index-abc123.js").write_text("console.log('bundle');", encoding="utf-8")
    (assets_dir / "index-abc123.css").write_text("body { color: #fff; }", encoding="utf-8")

    ids = ["helsinki", "tampere", "turku"]
    nodes_cfg = {nid: {"host": "127.0.0.1", "port": free_port()} for nid in ids}
    urls = {nid: f"http://{info['host']}:{info['port']}" for nid, info in nodes_cfg.items()}

    nodes = {}
    for nid in ids:
        nodes[nid] = await start_node(nid, nodes_cfg, tmp_path, ui_dir)

    async with aiohttp.ClientSession() as session:
        async def has_leader():
            async with session.get(f"{urls['helsinki']}/cluster/status") as resp:
                data = await resp.json()
                return data["leader_id"]

        leader = await wait_for(has_leader)
        yield nodes, urls, leader, session, tmp_path

    for transport, status_api in nodes.values():
        await status_api.raft.stop()
        await transport.close()


async def get_json(session, url):
    async with session.get(url) as resp:
        return resp.status, await resp.json(content_type=None)


async def post_json(session, url, body=None):
    async with session.post(url, json=body if body is not None else {}, allow_redirects=False) as resp:
        return resp.status, await resp.json(content_type=None), resp.headers


async def test_enriched_status_fields_and_cors_expose_location(cluster):
    _, urls, leader, session, _ = cluster
    async with session.get(f"{urls[leader]}/status") as resp:
        assert resp.status == 200
        assert resp.headers.get("Access-Control-Expose-Headers") == "Location"
        data = await resp.json()
    assert data["total_nodes"] == 3
    assert data["quorum_size"] == 2
    assert data["heartbeat_ms"] == 50
    assert data["election_timeout_range"] == [0.15, 0.3]
    assert isinstance(data["last_log_term"], int)
    assert isinstance(data["next_index"], dict) and len(data["next_index"]) == 2
    assert isinstance(data["match_index"], dict) and len(data["match_index"]) == 2
    assert isinstance(data["votes_received"], list)

    follower = next(n for n in urls if n != leader)
    code, fdata = await get_json(session, f"{urls[follower]}/status")
    assert code == 200
    assert fdata["next_index"] == {}
    assert fdata["match_index"] == {}


async def test_static_ui_serving_and_traversal_protection(cluster):
    nodes, urls, leader, session, tmp_path = cluster
    assert DEFAULT_UI_DIR.parts[-2:] == ("frontend", "dist")

    async with session.get(f"{urls[leader]}/") as resp:
        assert resp.status == 200
        assert resp.headers.get("Cache-Control") == "no-cache"
        assert "DEDS Test Console" in await resp.text()
    async with session.get(f"{urls[leader]}/assets/index-abc123.js") as resp:
        assert resp.status == 200
        assert resp.headers.get("Cache-Control") == "no-cache"
        assert "console.log('bundle')" in await resp.text()
    async with session.get(f"{urls[leader]}/assets/index-abc123.css") as resp:
        assert resp.status == 200
        assert resp.headers.get("Cache-Control") == "no-cache"
        assert "body { color: #fff; }" in await resp.text()
    async with session.get(f"{urls[leader]}/assets/missing.js") as resp:
        assert resp.status == 404
    # Backward-compatible /static route
    async with session.get(f"{urls[leader]}/static/app.js") as resp:
        assert resp.status == 200
        assert "console.log('deds')" in await resp.text()
    async with session.get(f"{urls[leader]}/static/missing.js") as resp:
        assert resp.status == 404
    # Traversal outside ui_dir / assets must be rejected
    async with session.get(f"{urls[leader]}/assets/..%2F..%2Fetc%2Fpasswd") as resp:
        assert resp.status in (403, 404)
    async with session.get(f"{urls[leader]}/assets/..%2Findex.html") as resp:
        assert resp.status in (403, 404)
    async with session.get(f"{urls[leader]}/static/..%2F..%2Fetc%2Fpasswd") as resp:
        assert resp.status in (403, 404)

    # Missing index.html returns helpful 503 build instructions
    index_path = tmp_path / "frontend" / "dist" / "index.html"
    index_path.unlink()
    async with session.get(f"{urls[leader]}/") as resp:
        assert resp.status == 503
        body = await resp.json()
        assert body["ok"] is False
        assert "frontend/dist" in body["error"]
        assert "cd frontend && npm ci && npm run build" in body["error"]


async def test_cluster_status_aggregation_and_bidirectional_links(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)
    other = next(n for n in urls if n not in (leader, follower))

    code, snap = await get_json(session, f"{urls[follower]}/cluster/status")
    assert code == 200
    assert snap["observed_by"] == follower
    assert snap["cluster_size"] == 3
    assert snap["quorum_size"] == 2
    assert snap["heartbeat_ms"] == 50
    assert snap["reachable_count"] == 3
    assert snap["active_count"] == 3
    assert snap["quorum_available"] is True
    assert snap["leader_id"] == leader
    assert snap["leaders"] == [leader]
    assert snap["max_term"] >= 1
    assert [n["id"] for n in snap["nodes"]] == ["helsinki", "tampere", "turku"]
    assert all(n["reachable"] and n["error"] is None and n["status"] is not None for n in snap["nodes"])
    assert len(snap["links"]) == 3
    assert all(not link["blocked"] and link["blocked_by"] == [] for link in snap["links"])

    # Block one side of a link via proxy; third node sees merged blocked link
    code, body, _ = await post_json(
        session,
        f"{urls[other]}/cluster/admin/{leader}/link",
        {"peer": follower, "blocked": True},
    )
    assert code == 200 and body["ok"] is True

    _, snap2 = await get_json(session, f"{urls[other]}/cluster/status")
    pair = {leader, follower}
    matching = [lnk for lnk in snap2["links"] if {lnk["a"], lnk["b"]} == pair]
    assert len(matching) == 1
    assert matching[0]["blocked"] is True
    assert matching[0]["blocked_by"] == [leader]

    # Heal all links via cluster heal
    code, heal, _ = await post_json(session, f"{urls[other]}/cluster/admin/heal")
    assert code == 200 and heal["ok"] is True
    assert follower in heal["results"][leader]["unblocked"]

    _, snap3 = await get_json(session, f"{urls[other]}/cluster/status")
    assert all(not lnk["blocked"] for lnk in snap3["links"])


async def test_cluster_events_cursor_merge(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)

    code, first = await get_json(session, f"{urls[follower]}/cluster/events")
    assert code == 200
    assert first["unreachable"] == []
    assert set(first["cursors"]) == set(urls)
    assert first["events"]
    # Verify chronological ordering
    keys = [(e["ts"], e["node"], e["seq"]) for e in first["events"]]
    assert keys == sorted(keys)

    # Dispatch a new incident and poll with returned cursors
    cursors_qs = ",".join(f"{nid}:{seq}" for nid, seq in first["cursors"].items())
    dcode, _, _ = await post_json(
        session,
        f"{urls[follower]}/cluster/dispatch",
        {"request_id": "ev-r1", "incident_id": "INC-EV-1", "location": "HEL", "priority": "low"},
    )
    assert dcode == 200

    async def got_command_applied():
        _, nxt = await get_json(session, f"{urls[follower]}/cluster/events?cursors={cursors_qs}")
        return nxt if any(e["event"] == "command_applied" for e in nxt["events"]) else None

    nxt = await wait_for(got_command_applied)
    for ev in nxt["events"]:
        assert ev["seq"] > first["cursors"][ev["node"]]

    bad_code, _ = await get_json(session, f"{urls[follower]}/cluster/events?cursors=helsinki:notanint")
    assert bad_code == 400


async def test_dispatch_release_and_state_routing_with_redirect_trace(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)

    # 1. Explicit follower with follow_redirects=False returns 307 + metadata
    code, body, headers = await post_json(
        session,
        f"{urls[follower]}/cluster/dispatch",
        {
            "request_id": "rt-1",
            "incident_id": "INC-RT-1",
            "location": "HEL",
            "priority": "low",
            "target_node": follower,
            "follow_redirects": False,
        },
    )
    assert code == 307
    assert "Location" in headers
    assert body["target_node"] == follower
    assert body["handled_by"] == follower

    # 2. Explicit follower with follow_redirects=True traces redirect to leader
    code, body, _ = await post_json(
        session,
        f"{urls[follower]}/cluster/dispatch",
        {
            "request_id": "rt-1",
            "incident_id": "INC-RT-1",
            "location": "HEL",
            "priority": "low",
            "target_node": follower,
            "follow_redirects": True,
        },
    )
    assert code == 200 and body["ok"] is True
    assert body["target_node"] == follower
    assert body["redirected_from"] == follower
    assert body["handled_by"] == leader
    unit_id = body["unit_id"]

    # 3. GET /cluster/state proxies leader-confirmed state
    scode, state = await get_json(session, f"{urls[follower]}/cluster/state")
    assert scode == 200
    assert state["consistency"] == "leader-confirmed"
    assert state["handled_by"] == leader
    assert state["units"][unit_id]["status"] == "BUSY"

    # 4. Release via follower with redirect trace
    rcode, rbody, _ = await post_json(
        session,
        f"{urls[follower]}/cluster/release",
        {
            "request_id": "rt-rel-1",
            "unit_id": unit_id,
            "target_node": follower,
            "follow_redirects": True,
        },
    )
    assert rcode == 200 and rbody["ok"] is True
    assert rbody["redirected_from"] == follower
    assert rbody["handled_by"] == leader


async def test_simulated_crash_keeps_ui_and_cluster_api_alive_during_failover(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)

    # Crash leader via follower proxy
    code, body, _ = await post_json(session, f"{urls[follower]}/cluster/admin/{leader}/crash")
    assert code == 200 and body["crashed"] is True

    # Crashed leader MUST still serve UI, Vite assets, and /cluster/status
    async with session.get(f"{urls[leader]}/") as resp:
        assert resp.status == 200
    async with session.get(f"{urls[leader]}/assets/index-abc123.js") as resp:
        assert resp.status == 200
        assert "console.log('bundle')" in await resp.text()
    async with session.get(f"{urls[leader]}/assets/index-abc123.css") as resp:
        assert resp.status == 200

    async def new_leader_seen_by_crashed_node():
        c, snap = await get_json(session, f"{urls[leader]}/cluster/status")
        if c == 200 and snap["leader_id"] and snap["leader_id"] != leader:
            return snap
        return None

    snap = await wait_for(new_leader_seen_by_crashed_node)
    new_leader = snap["leader_id"]
    assert new_leader != leader
    assert snap["active_count"] == 2
    assert snap["quorum_available"] is True

    # Auto-routed dispatch sent to the crashed node still routes cleanly to the new leader!
    dcode, dbody, _ = await post_json(
        session,
        f"{urls[leader]}/cluster/dispatch",
        {"request_id": "failover-1", "incident_id": "INC-FAIL-1", "location": "TAM", "priority": "low"},
    )
    assert dcode == 200 and dbody["ok"] is True
    assert dbody["handled_by"] == new_leader


async def test_partition_minority_504_and_majority_auto_route(cluster):
    _, urls, old_leader, session, _ = cluster
    others = [nid for nid in urls if nid != old_leader]

    # Cut both links of old_leader
    for peer in others:
        code, _, _ = await post_json(
            session,
            f"{urls[others[0]]}/cluster/admin/{old_leader}/link",
            {"peer": peer, "blocked": True},
        )
        assert code == 200

    # Wait for majority side to elect a new leader
    async def majority_elected():
        _, snap = await get_json(session, f"{urls[others[0]]}/cluster/status")
        new_leaders = [nid for nid in snap["leaders"] if nid != old_leader]
        return new_leaders[0] if new_leaders else None

    new_leader = await wait_for(majority_elected)

    # Targeted write directly to isolated old_leader returns 504
    code, body, _ = await post_json(
        session,
        f"{urls[others[0]]}/cluster/dispatch",
        {
            "request_id": "min-1",
            "incident_id": "INC-MIN-1",
            "location": "HEL",
            "priority": "low",
            "target_node": old_leader,
            "follow_redirects": False,
        },
    )
    assert code == 504
    assert body["handled_by"] == old_leader

    # Auto-routed write picks the higher-term majority leader and succeeds
    mcode, mbody, _ = await post_json(
        session,
        f"{urls[others[0]]}/cluster/dispatch",
        {"request_id": "maj-1", "incident_id": "INC-MAJ-1", "location": "TUR", "priority": "low"},
    )
    assert mcode == 200 and mbody["ok"] is True
    assert mbody["handled_by"] == new_leader


async def test_cluster_delay_and_operational_reset(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)
    other = next(n for n in urls if n not in (leader, follower))

    # Dispatch one unit, add global delay, block a link, crash a follower
    dcode, dbody, _ = await post_json(
        session,
        f"{urls[leader]}/cluster/dispatch",
        {"request_id": "rst-1", "incident_id": "INC-RST-1", "location": "HEL", "priority": "high"},
    )
    assert dcode == 200
    busy_uid = dbody["unit_id"]

    code, dly, _ = await post_json(session, f"{urls[leader]}/cluster/admin/delay", {"ms": 100})
    assert code == 200 and dly["ms"] == 100
    assert all(res["ok"] and res["delay_ms"] == 100 for res in dly["results"].values())

    await post_json(session, f"{urls[leader]}/cluster/admin/{leader}/link", {"peer": other, "blocked": True})
    await post_json(session, f"{urls[leader]}/cluster/admin/{follower}/crash")

    # Operational reset restores everything, clears incidents and releases busy units via Raft RESET
    rcode, rbody, _ = await post_json(session, f"{urls[leader]}/cluster/admin/reset")
    assert rcode == 200
    assert rbody["ok"] is True
    assert follower in rbody["restarted"]
    assert f"{leader}->{other}" in rbody["healed"]
    assert set(rbody["delay_reset"]) == set(urls)
    assert busy_uid in rbody["released"]
    assert rbody["cleared_incidents"] == 1
    assert isinstance(rbody["reset_index"], int) and rbody["reset_index"] > 0
    assert rbody["errors"] == []

    _, snap = await get_json(session, f"{urls[leader]}/cluster/status")
    assert snap["active_count"] == 3
    assert all(not lnk["blocked"] for lnk in snap["links"])
    assert all(n["status"]["delay_ms"] == 0 for n in snap["nodes"])
    assert snap["nodes"][0]["status"]["last_log_index"] > 0  # WAL preserved
    for n in snap["nodes"]:
        assert n["status"]["incidents"] == {}
        assert all(u["status"] == "AVAILABLE" for u in n["status"]["units"].values())

    _, st = await get_json(session, f"{urls[leader]}/cluster/state")
    assert st["incidents"] == {}
    assert all(u["status"] == "AVAILABLE" for u in st["units"].values())


async def test_global_reset_admin_route_and_wal_replay(cluster):
    _, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)

    # Direct /admin/reset_state on follower returns 307 to leader
    async with session.post(f"{urls[follower]}/admin/reset_state", json={}, allow_redirects=False) as resp:
        assert resp.status == 307
        assert resp.headers["Location"] == f"{urls[leader]}/admin/reset_state"

    # Dispatch two incidents (release one, keep one busy)
    c1, d1, _ = await post_json(
        session,
        f"{urls[leader]}/cluster/dispatch",
        {"request_id": "gr-1", "incident_id": "INC-GR-1", "location": "HEL", "priority": "low"},
    )
    c2, d2, _ = await post_json(
        session,
        f"{urls[leader]}/cluster/dispatch",
        {"request_id": "gr-2", "incident_id": "INC-GR-2", "location": "TAM", "priority": "high"},
    )
    assert c1 == 200 and c2 == 200
    crel, _, _ = await post_json(
        session,
        f"{urls[leader]}/cluster/release",
        {"request_id": "gr-rel-1", "unit_id": d1["unit_id"]},
    )
    assert crel == 200

    # Global reset via follower proxy clears incidents & busy units across all 3 nodes
    rcode, rbody, _ = await post_json(session, f"{urls[follower]}/cluster/admin/reset")
    assert rcode == 200
    assert rbody["ok"] is True
    assert rbody["cleared_incidents"] == 2
    assert rbody["released"] == [d2["unit_id"]]
    assert isinstance(rbody["reset_index"], int) and rbody["reset_index"] > 0
    assert rbody["errors"] == []

    _, snap = await get_json(session, f"{urls[leader]}/cluster/status")
    for n in snap["nodes"]:
        assert n["status"]["incidents"] == {}
        assert all(
            u["status"] == "AVAILABLE" and u["zone"] == u["base_zone"] and u["idle_since"] == 0
            for u in n["status"]["units"].values()
        )

    # Crashed node rejects /admin/reset_state with 503
    ccode, _, _ = await post_json(session, f"{urls[follower]}/cluster/admin/{follower}/crash")
    assert ccode == 200
    crashed_code, crashed_body, _ = await post_json(session, f"{urls[follower]}/admin/reset_state")
    assert crashed_code == 503
    assert crashed_body["ok"] is False

    # Restart node and verify WAL replay preserves empty incidents and clean fleet
    restart_code, _, _ = await post_json(session, f"{urls[leader]}/cluster/admin/{follower}/restart")
    assert restart_code == 200

    async def restarted_caught_up():
        _, st = await get_json(session, f"{urls[follower]}/status")
        return not st["crashed"] and st["last_applied"] >= rbody["reset_index"]

    await wait_for(restarted_caught_up)
    _, fstatus = await get_json(session, f"{urls[follower]}/status")
    assert fstatus["incidents"] == {}
    assert all(u["status"] == "AVAILABLE" for u in fstatus["units"].values())

    # Old incident_id and request_id can be reused after reset
    reuse_code, reuse_body, _ = await post_json(
        session,
        f"{urls[leader]}/cluster/dispatch",
        {"request_id": "gr-1", "incident_id": "INC-GR-1", "location": "HEL", "priority": "low"},
    )
    assert reuse_code == 200 and reuse_body["ok"] is True


async def test_unreachable_real_dead_peer_handling(cluster):
    nodes, urls, leader, session, _ = cluster
    follower = next(n for n in urls if n != leader)

    # Completely stop the follower process (real server crash)
    f_transport, f_status = nodes[follower]
    await f_status.raft.stop()
    await f_transport.close()

    code, snap = await get_json(session, f"{urls[leader]}/cluster/status")
    assert code == 200
    assert snap["reachable_count"] == 2
    assert snap["active_count"] == 2
    assert snap["quorum_available"] is True
    dead = next(n for n in snap["nodes"] if n["id"] == follower)
    assert dead["reachable"] is False
    assert dead["status"] is None
    assert dead["error"]

    ecode, evs = await get_json(session, f"{urls[leader]}/cluster/events")
    assert ecode == 200
    assert follower in evs["unreachable"]

    acode, abody, _ = await post_json(session, f"{urls[leader]}/cluster/admin/{follower}/crash")
    assert acode == 502 and abody["ok"] is False
