"""Tests for Module 2: Raft Leader Election, Terms, Votes, and Heartbeats."""
import asyncio
from pathlib import Path
from typing import Dict, List, Optional
import pytest

from deds.log import setup_logger
from deds.messaging import Message
from deds.raft import RaftNode, Role
from deds.storage import MetadataStorage


class MockTransport:
    """In-memory transport for lightning-fast and deterministic Raft unit tests."""

    def __init__(self, node_id: str, peers: Dict[str, str]):
        self.node_id = node_id
        self.peers = peers
        self.handlers = {}
        self.sent_messages: List[Message] = []
        self.custom_replies: Dict[str, Message] = {}

    def on(self, msg_type: str, handler):
        self.handlers[msg_type] = handler

    def message(self, msg_type: str, dst: str, payload: Optional[dict] = None) -> Message:
        return Message(msg_type, self.node_id, dst, payload or {})

    async def send(self, msg: Message) -> Optional[Message]:
        self.sent_messages.append(msg)
        if msg.dst in self.custom_replies:
            return self.custom_replies[msg.dst]
        return None


@pytest.fixture
def make_raft_node(tmp_path: Path):
    nodes = []

    def _make(
        node_id: str = "helsinki",
        peers: Optional[Dict[str, str]] = None,
        initial_term: int = 0,
        initial_voted_for: Optional[str] = None,
        election_timeout_range: tuple = (0.05, 0.1),
        heartbeat_interval: float = 0.02,
    ) -> tuple[RaftNode, MockTransport, MetadataStorage]:
        storage = MetadataStorage(tmp_path / node_id, node_id)
        if initial_term > 0 or initial_voted_for is not None:
            storage.save(initial_term, initial_voted_for)

        peers_dict = peers if peers is not None else {"tampere": "http://mock:8002", "turku": "http://mock:8003"}
        transport = MockTransport(node_id, peers_dict)
        logger = setup_logger(f"test_{node_id}")

        node = RaftNode(
            node_id=node_id,
            peers=peers_dict,
            transport=transport,
            storage=storage,
            logger=logger,
            election_timeout_range=election_timeout_range,
            heartbeat_interval=heartbeat_interval,
        )
        nodes.append(node)
        return node, transport, storage

    yield _make

    # Synchronous cleanup of tasks
    for n in nodes:
        n._running = False
        if n._election_timer_task and not n._election_timer_task.done():
            n._election_timer_task.cancel()
        if n._heartbeat_task and not n._heartbeat_task.done():
            n._heartbeat_task.cancel()


async def test_initial_state_loads_from_storage(make_raft_node):
    node, _, storage = make_raft_node("helsinki", initial_term=5, initial_voted_for="tampere")
    assert node.current_term == 5
    assert node.voted_for == "tampere"
    assert node.role == Role.FOLLOWER


async def test_request_vote_stale_term_rejected(make_raft_node):
    node, transport, _ = make_raft_node("helsinki", initial_term=3)
    await node.start()

    # Candidate with term 2 sends RequestVote to node at term 3
    req = transport.message("RequestVote", "helsinki", {"term": 2, "candidateId": "tampere"})
    reply = await node.handle_request_vote(req)

    assert reply.payload["term"] == 3
    assert reply.payload["voteGranted"] is False
    assert node.voted_for is None
    await node.stop()


async def test_request_vote_granted_and_persisted(make_raft_node):
    node, transport, storage = make_raft_node("helsinki", initial_term=1)
    await node.start()

    # Candidate with term 2 sends RequestVote
    req = transport.message("RequestVote", "helsinki", {"term": 2, "candidateId": "tampere"})
    reply = await node.handle_request_vote(req)

    assert reply.payload["term"] == 2
    assert reply.payload["voteGranted"] is True
    assert node.current_term == 2
    assert node.voted_for == "tampere"

    # Verify persisted to disk
    term, voted_for = storage.load()
    assert term == 2
    assert voted_for == "tampere"
    await node.stop()


async def test_request_vote_only_once_per_term(make_raft_node):
    node, transport, _ = make_raft_node("helsinki", initial_term=1)
    await node.start()

    # Vote for tampere in term 2
    req1 = transport.message("RequestVote", "helsinki", {"term": 2, "candidateId": "tampere"})
    reply1 = await node.handle_request_vote(req1)
    assert reply1.payload["voteGranted"] is True

    # Turku also asks for vote in term 2 -> must be rejected
    req2 = transport.message("RequestVote", "helsinki", {"term": 2, "candidateId": "turku"})
    reply2 = await node.handle_request_vote(req2)
    assert reply2.payload["voteGranted"] is False

    # But if tampere asks again in term 2 -> granted (idempotent)
    reply1_retry = await node.handle_request_vote(req1)
    assert reply1_retry.payload["voteGranted"] is True
    await node.stop()


async def test_append_entries_stale_term_rejected(make_raft_node):
    node, transport, _ = make_raft_node("helsinki", initial_term=4)
    await node.start()

    heartbeat = transport.message("AppendEntries", "helsinki", {"term": 3, "leaderId": "tampere"})
    reply = await node.handle_append_entries(heartbeat)

    assert reply.payload["term"] == 4
    assert reply.payload["success"] is False
    await node.stop()


async def test_append_entries_heartbeat_accepted(make_raft_node):
    node, transport, _ = make_raft_node("helsinki", initial_term=1)
    await node.start()

    heartbeat = transport.message("AppendEntries", "helsinki", {"term": 2, "leaderId": "turku"})
    reply = await node.handle_append_entries(heartbeat)

    assert reply.payload["term"] == 2
    assert reply.payload["success"] is True
    assert node.leader_id == "turku"
    assert node.role == Role.FOLLOWER
    await node.stop()


async def test_candidate_wins_election_with_majority(make_raft_node):
    node, transport, storage = make_raft_node("helsinki", initial_term=0, election_timeout_range=(0.02, 0.04))

    # Peer "tampere" will grant vote, peer "turku" will not reply
    transport.custom_replies["tampere"] = Message("VoteReply", "tampere", "helsinki", {"term": 1, "voteGranted": True})

    await node.start()
    # Wait for election timeout to fire and process replies
    await asyncio.sleep(0.08)

    # Node voted for self (1) + tampere granted vote (1) = 2 out of 3 (majority!)
    assert node.role == Role.LEADER
    assert node.leader_id == "helsinki"
    assert node.current_term == 1

    # Check that disk stored term 1 and voted_for helsinki
    term, voted_for = storage.load()
    assert term == 1
    assert voted_for == "helsinki"
    await node.stop()


async def test_leader_steps_down_on_higher_term_heartbeat(make_raft_node):
    node, transport, storage = make_raft_node("helsinki", initial_term=1)
    await node.start()

    # Force node to be leader
    async with node._lock:
        await node._become_leader_locked()
    assert node.role == Role.LEADER

    # A heartbeat arrives from a new leader with higher term 3
    hb = transport.message("AppendEntries", "helsinki", {"term": 3, "leaderId": "turku"})
    reply = await node.handle_append_entries(hb)

    assert reply.payload["success"] is True
    assert node.role == Role.FOLLOWER
    assert node.current_term == 3
    assert node.leader_id == "turku"

    term, _ = storage.load()
    assert term == 3
    await node.stop()
