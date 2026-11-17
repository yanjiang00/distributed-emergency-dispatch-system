"""End-to-end 3-node Raft leader election and failover cluster test."""
import asyncio
from pathlib import Path
from typing import Dict, List, Optional
import pytest

from deds.log import setup_logger
from deds.messaging import Message
from deds.raft import RaftNode, Role
from deds.storage import MetadataStorage


class DirectClusterNetwork:
    """Simulates an in-memory network connecting nodes directly without sockets."""

    def __init__(self):
        self.transports: Dict[str, DirectTransport] = {}

    def register(self, transport: "DirectTransport") -> None:
        self.transports[transport.node_id] = transport

    async def deliver(self, msg: Message) -> Optional[Message]:
        dst_transport = self.transports.get(msg.dst)
        if not dst_transport or not dst_transport.online:
            return None
        handler = dst_transport.handlers.get(msg.type)
        if not handler:
            return None
        return await handler(msg)


class DirectTransport:
    def __init__(self, node_id: str, peers: List[str], network: DirectClusterNetwork):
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


@pytest.mark.asyncio
async def test_3_node_cluster_election_and_failover(tmp_path: Path):
    network = DirectClusterNetwork()
    node_ids = ["helsinki", "tampere", "turku"]

    nodes: Dict[str, RaftNode] = {}
    transports: Dict[str, DirectTransport] = {}

    # Initialize 3 nodes with fast election timeouts
    for nid in node_ids:
        peers = [p for p in node_ids if p != nid]
        transport = DirectTransport(nid, peers, network)
        storage = MetadataStorage(tmp_path / nid, nid)
        logger = setup_logger(f"cluster_{nid}")

        # Stagger timeouts slightly to reduce split-vote probability
        if nid == "helsinki":
            timer_range = (0.04, 0.08)
        elif nid == "tampere":
            timer_range = (0.09, 0.13)
        else:
            timer_range = (0.14, 0.18)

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

    try:
        # Start all 3 nodes
        for node in nodes.values():
            await node.start()

        # Allow time for election to complete
        await asyncio.sleep(0.15)

        # 1. Exactly one leader must be elected
        leaders = [nid for nid, node in nodes.items() if node.role == Role.LEADER]
        assert len(leaders) == 1, f"Expected 1 leader, got: {leaders}"
        first_leader_id = leaders[0]
        term_1 = nodes[first_leader_id].current_term
        assert term_1 >= 1

        # The other two nodes must be followers recognizing the leader
        followers = [nid for nid, node in nodes.items() if node.role == Role.FOLLOWER]
        assert len(followers) == 2
        for fid in followers:
            assert nodes[fid].leader_id == first_leader_id

        # 2. Simulate leader crash
        first_leader = nodes[first_leader_id]
        transports[first_leader_id].online = False
        await first_leader.stop()

        # Allow remaining 2 nodes to detect lost heartbeats and re-elect
        await asyncio.sleep(0.25)

        # A new leader should emerge among the surviving 2 nodes
        surviving = [nid for nid in node_ids if nid != first_leader_id]
        new_leaders = [nid for nid in surviving if nodes[nid].role == Role.LEADER]
        assert len(new_leaders) == 1, f"Expected 1 new leader among {surviving}, got {new_leaders}"
        new_leader_id = new_leaders[0]
        term_2 = nodes[new_leader_id].current_term

        # New term must be higher than previous leader's term
        assert term_2 > term_1

    finally:
        for node in nodes.values():
            await node.stop()
