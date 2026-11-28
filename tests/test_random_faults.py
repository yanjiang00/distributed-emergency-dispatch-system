"""Randomized fault testing (M10): random crashes, restarts and link cuts while clients keep writing.

Each run starts an in-process cluster on localhost and repeats, for a fixed number of steps:
  1. inject one random fault (crash, restart, block a link, unblock a link),
  2. send a batch of concurrent dispatch/release requests to random nodes,
  3. check the safety properties that must hold at ALL times:
     - Election Safety: at most one leader per term
     - Log Matching:    committed log prefixes are identical on every node

At the end the cluster is healed (all nodes restarted, all links restored) and we check:
  - every node has the same log, fleet and incidents (convergence)
  - no unit is assigned to two incidents, and units and incidents point at each other
  - every request that got a 200 reply is still in the state (acknowledged writes are not lost)

The random choices come from a fixed seed, so a failing run can be repeated.
"""
import asyncio
import json
import random
import socket

import aiohttp
import pytest

from deds.log import setup_logger
from deds.node import build_node

ALL_NODE_IDS = ["helsinki", "tampere", "turku", "oulu", "espoo"]
ZONES = ["HEL", "TAM", "TUR"]
PRIORITIES = ["low", "medium", "high"]
UNITS = [f"{zone}-AMB-{k}" for zone in ZONES for k in (1, 2, 3)]

STEPS = 12              # faults injected per run
REQUESTS_PER_STEP = 6   # concurrent client requests after each fault


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Cluster:
    """An in-process cluster plus the bookkeeping the checks need."""

    def __init__(self, size, tmp_path, seed):
        self.ids = ALL_NODE_IDS[:size]
        self.urls = {nid: f"http://127.0.0.1:{free_port()}" for nid in self.ids}
        self.tmp_path = tmp_path
        self.seed = seed
        self.nodes = {}  # node ID -> (transport, status_api)

    async def start(self):
        for nid in self.ids:
            peers = {p: u for p, u in self.urls.items() if p != nid}
            logger = setup_logger(f"rf{self.seed}_{nid}", self.tmp_path / "logs")
            transport, status_api = build_node(
                nid,
                peers,
                logger,
                data_dir=str(self.tmp_path / nid),
                election_timeout_range=(0.15, 0.3),
                heartbeat_interval=0.05,
                message_timeout=0.3,
            )
            await transport.start("127.0.0.1", int(self.urls[nid].rsplit(":", 1)[1]))
            await status_api.raft.start()
            self.nodes[nid] = (transport, status_api)

    async def stop(self):
        for transport, status_api in self.nodes.values():
            await status_api.raft.stop()
            await transport.close()

    def raft(self, nid):
        return self.nodes[nid][1].raft  # always the current RaftNode, also after a restart

    def transport(self, nid):
        return self.nodes[nid][0]


# ---------------------------------------------------------------- client requests


async def send_request(session, cluster, rng, counter):
    """Send one random dispatch or release to a random node. Returns (request_id, HTTP status or None)."""
    nid = rng.choice(cluster.ids)
    request_id = f"s{cluster.seed}-r{counter}"
    if rng.random() < 0.7:
        path = "/dispatch"
        body = {
            "request_id": request_id,
            "incident_id": f"INC-{cluster.seed}-{counter}",
            "location": rng.choice(ZONES),
            "priority": rng.choice(PRIORITIES),
        }
    else:
        path = "/release"
        body = {"request_id": request_id, "unit_id": rng.choice(UNITS)}
    try:
        async with session.post(cluster.urls[nid] + path, json=body) as resp:  # follows the 307 to the leader
            return request_id, resp.status
    except (aiohttp.ClientError, asyncio.TimeoutError):
        return request_id, None


# ---------------------------------------------------------------- faults


async def inject_random_fault(session, cluster, rng):
    running = [nid for nid in cluster.ids if not cluster.transport(nid).crashed]
    crashed = [nid for nid in cluster.ids if cluster.transport(nid).crashed]
    blocked = [(nid, peer) for nid in cluster.ids for peer in cluster.transport(nid).blocked_peers]
    leaders = [nid for nid in running if cluster.raft(nid).role.value == "LEADER"]

    # Crashes stay within what the cluster tolerates (1 of 3, 2 of 5), otherwise it spends
    # most of the run without a majority and few writes get tested. Link cuts can still
    # leave a node or a group in the minority.
    choices = []
    if len(crashed) < (len(cluster.ids) - 1) // 2:
        choices.append("crash")
    if crashed:
        choices.append("restart")
    if len(blocked) < 2:
        choices.append("block")
    if blocked:
        choices.append("unblock")
    fault = rng.choice(choices)

    if fault == "crash":
        # Half of the crashes hit the leader, so leader changes happen often
        nid = leaders[0] if leaders and rng.random() < 0.5 else rng.choice(running)
        await session.post(cluster.urls[nid] + "/admin/crash")
    elif fault == "restart":
        nid = rng.choice(crashed)
        await session.post(cluster.urls[nid] + "/admin/restart")
    elif fault == "block":
        nid, peer = rng.sample(cluster.ids, 2)
        await session.post(cluster.urls[nid] + "/admin/link", json={"peer": peer, "blocked": True})
    else:
        nid, peer = rng.choice(blocked)
        await session.post(cluster.urls[nid] + "/admin/link", json={"peer": peer, "blocked": False})
    return fault


async def heal(session, cluster):
    for nid in cluster.ids:
        for peer in list(cluster.transport(nid).blocked_peers):
            await session.post(cluster.urls[nid] + "/admin/link", json={"peer": peer, "blocked": False})
        if cluster.transport(nid).crashed:
            await session.post(cluster.urls[nid] + "/admin/restart")


# ---------------------------------------------------------------- safety checks


def leaders_per_term(cluster):
    """Read every elected_leader event from the node log files: term -> set of node IDs."""
    result = {}
    for nid in cluster.ids:
        with open(cluster.tmp_path / "logs" / f"rf{cluster.seed}_{nid}.jsonl") as f:
            for line in f:
                event = json.loads(line)
                if event["event"] == "elected_leader":
                    result.setdefault(event["term"], set()).add(nid)
    return result


def check_election_safety(cluster):
    for term, leaders in leaders_per_term(cluster).items():
        assert len(leaders) == 1, f"term {term} had more than one leader: {sorted(leaders)}"


def check_log_matching(cluster):
    """Every pair of nodes must agree on all entries that both have committed."""
    for a in cluster.ids:
        for b in cluster.ids:
            raft_a, raft_b = cluster.raft(a), cluster.raft(b)
            upto = min(raft_a.commit_index, raft_b.commit_index)
            for i in range(1, upto + 1):
                entry_a, entry_b = raft_a.log[i], raft_b.log[i]
                assert (entry_a.term, entry_a.command) == (entry_b.term, entry_b.command), (
                    f"committed entry {i} differs between {a} and {b}"
                )


def check_no_double_assignment(units, incidents):
    assigned = {}  # unit ID -> incident ID, from the incident side
    for incident_id, incident in incidents.items():
        if incident["status"] == "ASSIGNED":
            unit_id = incident["unit"]
            assert unit_id not in assigned, f"{unit_id} assigned to {assigned.get(unit_id)} and {incident_id}"
            assigned[unit_id] = incident_id
    for unit_id, unit in units.items():
        if unit["status"] == "BUSY":
            assert assigned.get(unit_id) == unit["incident"], f"{unit_id} and its incident disagree"
        else:
            assert unit_id not in assigned, f"{unit_id} is AVAILABLE but still has an ASSIGNED incident"


async def wait_until_converged(cluster, timeout=10.0):
    """After healing: one leader that has committed its whole log, and every node has applied it.

    Right after a restart every node has commit index 0, so "all equal" alone is not enough:
    the leader must have committed an entry of its own term (its NOOP) and everything before it.
    """
    for _ in range(int(timeout / 0.1)):
        rafts = [cluster.raft(nid) for nid in cluster.ids]
        leaders = [r for r in rafts if r.role.value == "LEADER"]
        if len(leaders) == 1:
            leader = leaders[0]
            target = leader.commit_index
            leader_done = target == leader.last_log_index and leader.log[target].term == leader.current_term
            if leader_done and all(r.commit_index == target and r.last_applied == target for r in rafts):
                return
        await asyncio.sleep(0.1)
    pytest.fail("cluster did not converge after healing")


# ---------------------------------------------------------------- the test


@pytest.mark.parametrize("size,seed", [(3, 1), (3, 2), (3, 3), (5, 4), (5, 5)])
async def test_safety_under_random_faults(tmp_path, size, seed):
    rng = random.Random(seed)
    cluster = Cluster(size, tmp_path, seed)
    await cluster.start()
    acknowledged = []  # request IDs that got 200: these must never be lost
    counter = 0
    timeout = aiohttp.ClientTimeout(total=3.0)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            await asyncio.sleep(0.5)  # let the first leader get elected
            for _ in range(STEPS):
                await inject_random_fault(session, cluster, rng)
                # Random pause: some requests arrive during an election, some after it
                await asyncio.sleep(rng.uniform(0.0, 0.6))
                batch = []
                for _ in range(REQUESTS_PER_STEP):
                    counter += 1
                    batch.append(send_request(session, cluster, rng, counter))
                for request_id, status in await asyncio.gather(*batch):
                    if status == 200:
                        acknowledged.append(request_id)
                check_election_safety(cluster)
                check_log_matching(cluster)

            await heal(session, cluster)
            await wait_until_converged(cluster)

        check_election_safety(cluster)
        check_log_matching(cluster)
        first = cluster.nodes[cluster.ids[0]][1].state
        for nid in cluster.ids:
            raft, state = cluster.raft(nid), cluster.nodes[nid][1].state
            assert [(e.term, e.command) for e in raft.log] == [(e.term, e.command) for e in cluster.raft(cluster.ids[0]).log]
            assert state.units == first.units and state.incidents == first.incidents
            check_no_double_assignment(state.units, state.incidents)
            for request_id in acknowledged:
                assert request_id in state.requests, f"acknowledged request {request_id} lost on {nid}"
        assert acknowledged, "no request succeeded at all; the run did not test anything"
    finally:
        await cluster.stop()
