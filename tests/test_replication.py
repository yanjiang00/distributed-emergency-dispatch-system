"""Tests for Module 3: Raft Log Replication, Consistency Checks, and Commit Quorum."""
import asyncio
from pathlib import Path
from typing import Dict, List, Optional
import pytest

from deds.log import setup_logger
from deds.messaging import Message
from deds.raft import LogEntry, RaftNode, Role
from deds.storage import MetadataStorage


class ClusterNetwork:
    """Simulates a cluster network with controllable links for partition testing."""

    def __init__(self):
        self.transports: Dict[str, DirectTransport] = {}
        # Set of disabled directed links: (src, dst)
        self.blocked_links: set[tuple[str, str]] = set()

    def register(self, transport: "DirectTransport") -> None:
        self.transports[transport.node_id] = transport

    def block_link(self, src: str, dst: str) -> None:
        self.blocked_links.add((src, dst))

    def unblock_link(self, src: str, dst: str) -> None:
        self.blocked_links.discard((src, dst))

    async def deliver(self, msg: Message) -> Optional[Message]:
        if (msg.src, msg.dst) in self.blocked_links or (msg.dst, msg.src) in self.blocked_links:
            return None
        dst_transport = self.transports.get(msg.dst)
        if not dst_transport or not dst_transport.online:
            return None
        handler = dst_transport.handlers.get(msg.type)
        if not handler:
            return None
        return await handler(msg)


class DirectTransport:
    def __init__(self, node_id: str, peers: List[str], network: ClusterNetwork):
        self.node_id = node_id
        self.peers = {p: f"direct://{p}" for p in peers}
        self.network = network
        self.handlers = {}
        self.online = True
        self.network.register(self)

    def on(self, msg_type: str, handler):
        self.handlers[msg_type] = handler

    def message(self, msg_type: str, dst: str, payload: Optional[dict] = None) -> Message:
        return Message(msg_type, self.node_id, dst, payload or {})

    async def send(self, msg: Message) -> Optional[Message]:
        if not self.online:
            return None
        return await self.network.deliver(msg)


@pytest.fixture
def make_cluster(tmp_path: Path):
    nodes: Dict[str, RaftNode] = {}
    transports: Dict[str, DirectTransport] = {}
    network = ClusterNetwork()
    node_ids = ["helsinki", "tampere", "turku"]

    for nid in node_ids:
        peers = [p for p in node_ids if p != nid]
        transport = DirectTransport(nid, peers, network)
        storage = MetadataStorage(tmp_path / nid, nid)
        logger = setup_logger(f"m3_{nid}")

        # Helsinki gets the shortest timeout so it reliably wins election first
        if nid == "helsinki":
            timer_range = (0.04, 0.08)
        elif nid == "tampere":
            timer_range = (0.10, 0.14)
        else:
            timer_range = (0.16, 0.20)

        node = RaftNode(
            node_id=nid,
            peers=transport.peers,
            transport=transport,
            storage=storage,
            logger=logger,
            election_timeout_range=timer_range,
            heartbeat_interval=0.02,
        )
        nodes[nid] = node
        transports[nid] = transport

    yield nodes, transports, network

    for n in nodes.values():
        n._running = False
        if n._election_timer_task and not n._election_timer_task.done():
            n._election_timer_task.cancel()
        if n._heartbeat_task and not n._heartbeat_task.done():
            n._heartbeat_task.cancel()


@pytest.mark.asyncio
async def test_leader_replicates_command_to_majority_and_commits(make_cluster):
    nodes, _, _ = make_cluster

    # Start all 3 nodes
    for node in nodes.values():
        await node.start()

    # Wait for leader election
    await asyncio.sleep(0.12)
    leader = next(n for n in nodes.values() if n.role == Role.LEADER)
    assert leader.node_id == "helsinki"

    # Propose an ambulance dispatch command
    command = {"type": "ASSIGN", "unit": "HEL-AMB-1", "incident": "INC-101"}
    success, commit_idx, _ = await leader.propose(command, timeout=0.5)

    assert success is True
    assert commit_idx >= 2  # index 1 was NOOP, index 2 is ASSIGN
    assert leader.commit_index >= commit_idx

    # Give followers a tick to catch commit index
    await asyncio.sleep(0.05)

    # Verify that all 3 nodes have the identical log entry
    for nid, node in nodes.items():
        assert len(node.log) > commit_idx
        entry = node.log[commit_idx]
        assert entry.command == command
        assert entry.term == leader.current_term
        assert node.commit_index == commit_idx


@pytest.mark.asyncio
async def test_lagging_node_catches_up(make_cluster):
    nodes, transports, network = make_cluster

    for node in nodes.values():
        await node.start()

    await asyncio.sleep(0.12)
    leader = next(n for n in nodes.values() if n.role == Role.LEADER)

    # Disconnect Turku completely (lagging node)
    transports["turku"].online = False

    # Submit 2 commands with Turku offline (Helsinki + Tampere = majority)
    cmd1 = {"type": "ASSIGN", "unit": "HEL-AMB-1", "incident": "INC-1"}
    cmd2 = {"type": "ASSIGN", "unit": "HEL-AMB-2", "incident": "INC-2"}

    s1, idx1, _ = await leader.propose(cmd1, timeout=0.5)
    s2, idx2, _ = await leader.propose(cmd2, timeout=0.5)

    assert s1 is True
    assert s2 is True

    # Give followers a moment to receive the commit index via heartbeat
    await asyncio.sleep(0.05)
    assert nodes["tampere"].commit_index == idx2
    assert nodes["turku"].commit_index < idx2  # Turku is lagging behind

    # Now bring Turku back online
    transports["turku"].online = True

    # Allow leader's heartbeats and replication to catch Turku up
    await asyncio.sleep(0.15)

    # Verify Turku caught up and logs are now identical
    assert nodes["turku"].commit_index == idx2
    assert nodes["turku"].log[idx1].command == cmd1
    assert nodes["turku"].log[idx2].command == cmd2
    assert len(nodes["turku"].log) == len(leader.log)


@pytest.mark.asyncio
async def test_minority_partition_cannot_commit(make_cluster):
    nodes, _, network = make_cluster

    for node in nodes.values():
        await node.start()

    await asyncio.sleep(0.12)
    leader = next(n for n in nodes.values() if n.role == Role.LEADER)

    # Isolate leader: cut links between leader and all other nodes
    network.block_link(leader.node_id, "tampere")
    network.block_link(leader.node_id, "turku")

    # Propose command to isolated leader
    cmd = {"type": "ASSIGN", "unit": "TAM-AMB-1", "incident": "INC-999"}
    # Because quorum (2/3) is impossible, propose MUST timeout and not commit
    success, idx, _ = await leader.propose(cmd, timeout=0.15)

    assert success is False
    # The entry exists in uncommitted leader log, but commit_index did NOT advance
    assert leader.commit_index < idx


@pytest.mark.asyncio
async def test_candidate_with_stale_log_rejected(make_cluster):
    nodes, transports, _ = make_cluster

    helsinki = nodes["helsinki"]
    # Helsinki has committed entries up to index 3 in term 2
    helsinki.log.append(LogEntry(index=1, term=1, command={"type": "NOOP"}))
    helsinki.log.append(LogEntry(index=2, term=2, command={"type": "ASSIGN"}))
    helsinki.log.append(LogEntry(index=3, term=2, command={"type": "RELEASE"}))
    helsinki.current_term = 2
    await helsinki.start()

    # Candidate Tampere only has entries up to index 1, but higher term 3
    # Candidate lastLogIndex = 1, lastLogTerm = 1
    # Even though candidate has higher term, its log is strictly less complete than Helsinki's term 2 log!
    req = transports["helsinki"].message(
        "RequestVote",
        "helsinki",
        {
            "term": 3,
            "candidateId": "tampere",
            "lastLogIndex": 1,
            "lastLogTerm": 1,
        },
    )
    reply = await helsinki.handle_request_vote(req)

    # Helsinki must DENY vote because candidate's log is stale (§5.4.1)
    assert reply.payload["voteGranted"] is False
