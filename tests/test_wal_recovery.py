"""Tests for Module 4: Write-Ahead Log (WAL) Crash Recovery and Restart Safety."""
import asyncio
from pathlib import Path
from typing import Dict, List, Optional
import pytest

from deds.log import setup_logger
from deds.messaging import Message
from deds.raft import LogEntry, RaftNode, Role
from deds.storage import MetadataStorage, WALStorage


class ClusterNetwork:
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


@pytest.mark.asyncio
async def test_follower_kill_and_restart_recovers_wal(tmp_path: Path):
    network = ClusterNetwork()
    node_ids = ["helsinki", "tampere", "turku"]
    nodes: Dict[str, RaftNode] = {}
    transports: Dict[str, DirectTransport] = {}

    for nid in node_ids:
        peers = [p for p in node_ids if p != nid]
        transport = DirectTransport(nid, peers, network)
        storage = MetadataStorage(tmp_path / nid, nid)
        wal = WALStorage(tmp_path / nid, nid)
        logger = setup_logger(f"wal_{nid}")

        timer_range = (0.04, 0.08) if nid == "helsinki" else (0.12, 0.16)

        node = RaftNode(
            node_id=nid,
            peers=transport.peers,
            transport=transport,
            storage=storage,
            wal=wal,
            logger=logger,
            election_timeout_range=timer_range,
            heartbeat_interval=0.02,
        )
        nodes[nid] = node
        transports[nid] = transport
        await node.start()

    try:
        # Wait for leader election
        await asyncio.sleep(0.12)
        leader = nodes["helsinki"]
        assert leader.role == Role.LEADER

        # Propose two commands
        cmd1 = {"type": "ASSIGN", "unit": "HEL-AMB-1", "incident": "INC-1"}
        cmd2 = {"type": "ASSIGN", "unit": "TAM-AMB-2", "incident": "INC-2"}
        await leader.propose(cmd1, timeout=0.5)
        await leader.propose(cmd2, timeout=0.5)

        # Allow followers to write to disk
        await asyncio.sleep(0.05)

        # 1. Verify Tampere has 3 entries in memory and on disk (NOOP + cmd1 + cmd2)
        assert len(nodes["tampere"].log) == 4  # sentinel + 3
        disk_entries_before = WALStorage(tmp_path / "tampere", "tampere").load()
        assert len(disk_entries_before) == 3

        # 2. Simulate CRASH / KILL of node Tampere
        transports["tampere"].online = False
        await nodes["tampere"].stop()

        # 3. Simulate RESTART of Tampere with brand new process/instance from same data directory
        restarted_transport = DirectTransport("tampere", [p for p in node_ids if p != "tampere"], network)
        restarted_storage = MetadataStorage(tmp_path / "tampere", "tampere")
        restarted_wal = WALStorage(tmp_path / "tampere", "tampere")
        restarted_logger = setup_logger("wal_tampere_restarted")

        restarted_tampere = RaftNode(
            node_id="tampere",
            peers=restarted_transport.peers,
            transport=restarted_transport,
            storage=restarted_storage,
            wal=restarted_wal,
            logger=restarted_logger,
            election_timeout_range=(0.12, 0.16),
            heartbeat_interval=0.02,
        )

        # Before starting, check that replaying WAL restored the exact log
        assert len(restarted_tampere.log) == 4
        assert restarted_tampere.log[1].command == {"type": "NOOP"}
        assert restarted_tampere.log[2].command == cmd1
        assert restarted_tampere.log[3].command == cmd2
        assert restarted_tampere.current_term == 1
        assert restarted_tampere.voted_for == "helsinki"

        # Start restarted node and verify it resumes participating
        await restarted_tampere.start()
        nodes["tampere"] = restarted_tampere
        transports["tampere"] = restarted_transport

        # Propose a 3rd command, verify restarted node replicates it too
        cmd3 = {"type": "RELEASE", "unit": "HEL-AMB-1"}
        s3, idx3, _ = await leader.propose(cmd3, timeout=0.5)
        assert s3 is True
        await asyncio.sleep(0.05)
        assert len(restarted_tampere.log) == 5
        assert restarted_tampere.log[4].command == cmd3

    finally:
        for n in nodes.values():
            await n.stop()


@pytest.mark.asyncio
async def test_leader_kill_and_restart_recovers_wal(tmp_path: Path):
    network = ClusterNetwork()
    node_ids = ["helsinki", "tampere", "turku"]
    nodes: Dict[str, RaftNode] = {}
    transports: Dict[str, DirectTransport] = {}

    for nid in node_ids:
        peers = [p for p in node_ids if p != nid]
        transport = DirectTransport(nid, peers, network)
        storage = MetadataStorage(tmp_path / nid, nid)
        wal = WALStorage(tmp_path / nid, nid)
        logger = setup_logger(f"wal_lead_{nid}")

        timer_range = (0.04, 0.08) if nid == "helsinki" else (0.15, 0.20)

        node = RaftNode(
            node_id=nid,
            peers=transport.peers,
            transport=transport,
            storage=storage,
            wal=wal,
            logger=logger,
            election_timeout_range=timer_range,
            heartbeat_interval=0.02,
        )
        nodes[nid] = node
        transports[nid] = transport
        await node.start()

    try:
        await asyncio.sleep(0.12)
        leader = nodes["helsinki"]
        assert leader.role == Role.LEADER

        cmd = {"type": "ASSIGN", "unit": "TUR-AMB-3", "incident": "INC-77"}
        await leader.propose(cmd, timeout=0.5)
        await asyncio.sleep(0.05)

        # Crash leader
        transports["helsinki"].online = False
        await leader.stop()

        # Check leader disk WAL has all committed entries
        leader_wal = WALStorage(tmp_path / "helsinki", "helsinki").load()
        assert len(leader_wal) == 2  # NOOP + cmd
        assert leader_wal[1].command == cmd

        # Recover leader node from disk
        restored_storage = MetadataStorage(tmp_path / "helsinki", "helsinki")
        restored_wal = WALStorage(tmp_path / "helsinki", "helsinki")
        term, vote = restored_storage.load()
        assert term == 1
        assert vote == "helsinki"

        restored_entries = restored_wal.load()
        assert len(restored_entries) == 2
        assert restored_entries[0].command == {"type": "NOOP"}
        assert restored_entries[1].command == cmd

    finally:
        for n in nodes.values():
            await n.stop()
