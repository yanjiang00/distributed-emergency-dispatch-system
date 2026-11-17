"""Raft consensus engine: leader election, terms, heartbeats, and roles.

Implements the Raft consensus algorithm rules for leader election (§5.1, §5.2):
- Followers transition to Candidates when election timeouts elapse.
- Candidates increment terms, vote for themselves, and send RequestVote RPCs.
- Majority votes elect a Leader.
- Leaders periodically send AppendEntries heartbeats to maintain authority.
- Nodes step down to Follower whenever a higher term is observed.
"""
from __future__ import annotations

import asyncio
from enum import Enum
import logging
import random
from typing import Dict, Optional, Set, Tuple

from deds.log import log_event
from deds.messaging import Message, Transport
from deds.storage import MetadataStorage


class Role(str, Enum):
    FOLLOWER = "FOLLOWER"
    CANDIDATE = "CANDIDATE"
    LEADER = "LEADER"


class RaftNode:
    def __init__(
        self,
        node_id: str,
        peers: Dict[str, str],
        transport: Transport,
        storage: MetadataStorage,
        logger: logging.Logger,
        election_timeout_range: Tuple[float, float] = (1.5, 3.0),
        heartbeat_interval: float = 0.5,
    ):
        self.node_id = node_id
        self.peers = peers
        self.transport = transport
        self.storage = storage
        self.logger = logger
        self.election_timeout_range = election_timeout_range
        self.heartbeat_interval = heartbeat_interval

        # Persistent state
        self.current_term, self.voted_for = self.storage.load()

        # Volatile state
        self.role: Role = Role.FOLLOWER
        self.leader_id: Optional[str] = None
        self.votes_received: Set[str] = set()

        # Placeholders for log state (expanded in M3)
        self.last_log_index: int = 0
        self.last_log_term: int = 0

        # Concurrency & timers
        self._lock = asyncio.Lock()
        self._running: bool = False
        self._election_timer_task: Optional[asyncio.Task] = None
        self._heartbeat_task: Optional[asyncio.Task] = None

    @property
    def total_nodes(self) -> int:
        return len(self.peers) + 1

    @property
    def majority(self) -> int:
        return (self.total_nodes // 2) + 1

    async def start(self) -> None:
        """Register RPC handlers and start the Raft node in Follower state."""
        self._running = True
        self.transport.on("RequestVote", self.handle_request_vote)
        self.transport.on("AppendEntries", self.handle_append_entries)

        log_event(
            self.logger,
            "raft_started",
            role=self.role.value,
            term=self.current_term,
            voted_for=self.voted_for,
        )
        self._reset_election_timer()

    async def stop(self) -> None:
        """Cancel timers and stop background tasks."""
        self._running = False
        if self._election_timer_task and not self._election_timer_task.done():
            self._election_timer_task.cancel()
        if self._heartbeat_task and not self._heartbeat_task.done():
            self._heartbeat_task.cancel()
        log_event(self.logger, "raft_stopped", role=self.role.value, term=self.current_term)

    # -------------------------------------------------------------------------
    # Timer Management
    # -------------------------------------------------------------------------

    def _reset_election_timer(self) -> None:
        """Cancel existing election timer and schedule a randomized timeout."""
        if not self._running:
            return
        if self._election_timer_task and not self._election_timer_task.done():
            self._election_timer_task.cancel()

        timeout = random.uniform(*self.election_timeout_range)
        self._election_timer_task = asyncio.create_task(self._election_timer_loop(timeout))

    async def _election_timer_loop(self, timeout: float) -> None:
        try:
            await asyncio.sleep(timeout)
            async with self._lock:
                if self._running and self.role != Role.LEADER:
                    log_event(
                        self.logger,
                        "election_timeout",
                        role=self.role.value,
                        term=self.current_term,
                        timeout=round(timeout, 3),
                    )
                    await self._start_election_locked()
        except asyncio.CancelledError:
            pass

    # -------------------------------------------------------------------------
    # Election Logic
    # -------------------------------------------------------------------------

    async def _start_election_locked(self) -> None:
        """Transition to Candidate, increment term, vote for self, and send RequestVote."""
        self.role = Role.CANDIDATE
        self.current_term += 1
        self.voted_for = self.node_id
        self.leader_id = None
        self.storage.save(self.current_term, self.voted_for)

        self.votes_received = {self.node_id}
        log_event(
            self.logger,
            "election_started",
            role=self.role.value,
            term=self.current_term,
            votes=len(self.votes_received),
        )
        self._reset_election_timer()

        # If single node cluster (e.g. testing), immediately become leader
        if len(self.votes_received) >= self.majority:
            await self._become_leader_locked()
            return

        election_term = self.current_term
        # Send RequestVote RPCs in background to all peers
        for peer in self.peers:
            asyncio.create_task(self._send_request_vote(peer, election_term))

    async def _send_request_vote(self, peer: str, term: int) -> None:
        msg = self.transport.message(
            "RequestVote",
            peer,
            {
                "term": term,
                "candidateId": self.node_id,
                "lastLogIndex": self.last_log_index,
                "lastLogTerm": self.last_log_term,
            },
        )
        reply = await self.transport.send(msg)
        if reply is None:
            return

        async with self._lock:
            # Check if reply is still relevant
            if not self._running or self.role != Role.CANDIDATE or self.current_term != term:
                return

            reply_term = reply.payload.get("term", 0)
            if reply_term > self.current_term:
                await self._step_down_locked(reply_term)
                return

            if reply.payload.get("voteGranted"):
                self.votes_received.add(peer)
                log_event(
                    self.logger,
                    "vote_received",
                    from_peer=peer,
                    term=self.current_term,
                    total_votes=len(self.votes_received),
                )
                if len(self.votes_received) >= self.majority and self.role == Role.CANDIDATE:
                    await self._become_leader_locked()

    async def _become_leader_locked(self) -> None:
        self.role = Role.LEADER
        self.leader_id = self.node_id
        if self._election_timer_task and not self._election_timer_task.done():
            self._election_timer_task.cancel()

        log_event(
            self.logger,
            "elected_leader",
            role=self.role.value,
            term=self.current_term,
            votes=len(self.votes_received),
        )

        if self._heartbeat_task and not self._heartbeat_task.done():
            self._heartbeat_task.cancel()
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())

    async def _step_down_locked(self, new_term: int, new_leader: Optional[str] = None) -> None:
        """Step down to Follower on seeing a higher term or valid leader."""
        prev_role = self.role
        self.role = Role.FOLLOWER
        self.current_term = new_term
        self.voted_for = None
        self.leader_id = new_leader
        self.storage.save(self.current_term, self.voted_for)

        if self._heartbeat_task and not self._heartbeat_task.done():
            self._heartbeat_task.cancel()

        self._reset_election_timer()
        log_event(
            self.logger,
            "stepped_down",
            from_role=prev_role.value,
            new_role=self.role.value,
            term=self.current_term,
            leader=self.leader_id,
        )

    # -------------------------------------------------------------------------
    # Heartbeat Loop (Leader)
    # -------------------------------------------------------------------------

    async def _heartbeat_loop(self) -> None:
        """Leader periodically broadcasts AppendEntries heartbeats."""
        try:
            while self._running:
                async with self._lock:
                    if self.role != Role.LEADER:
                        break
                    term = self.current_term

                # Broadcast empty AppendEntries to all peers
                for peer in self.peers:
                    asyncio.create_task(self._send_heartbeat(peer, term))

                await asyncio.sleep(self.heartbeat_interval)
        except asyncio.CancelledError:
            pass

    async def _send_heartbeat(self, peer: str, term: int) -> None:
        msg = self.transport.message(
            "AppendEntries",
            peer,
            {
                "term": term,
                "leaderId": self.node_id,
                "prevLogIndex": self.last_log_index,
                "prevLogTerm": self.last_log_term,
                "entries": [],
                "leaderCommit": 0,
            },
        )
        reply = await self.transport.send(msg)
        if reply is None:
            return

        async with self._lock:
            if not self._running or self.role != Role.LEADER or self.current_term != term:
                return

            reply_term = reply.payload.get("term", 0)
            if reply_term > self.current_term:
                await self._step_down_locked(reply_term)

    # -------------------------------------------------------------------------
    # RPC Handlers (Incoming from Network)
    # -------------------------------------------------------------------------

    async def handle_request_vote(self, msg: Message) -> Message:
        payload = msg.payload
        c_term = payload.get("term", 0)
        c_id = payload.get("candidateId", msg.src)
        c_last_log_index = payload.get("lastLogIndex", 0)
        c_last_log_term = payload.get("lastLogTerm", 0)

        async with self._lock:
            # 1. Reply false if term < current_term (§5.1)
            if c_term < self.current_term:
                log_event(
                    self.logger,
                    "vote_rejected_stale_term",
                    candidate=c_id,
                    c_term=c_term,
                    current_term=self.current_term,
                )
                return self.transport.message(
                    "VoteReply", msg.src, {"term": self.current_term, "voteGranted": False}
                )

            # If term > current_term, step down to follower
            if c_term > self.current_term:
                await self._step_down_locked(c_term)

            # 2. Check if vote can be granted (§5.2, §5.4)
            can_vote = self.voted_for is None or self.voted_for == c_id

            # Candidate's log must be at least as up-to-date as receiver's log (§5.4)
            log_ok = (c_last_log_term > self.last_log_term) or (
                c_last_log_term == self.last_log_term and c_last_log_index >= self.last_log_index
            )

            if can_vote and log_ok:
                self.voted_for = c_id
                self.storage.save(self.current_term, self.voted_for)
                self._reset_election_timer()
                log_event(
                    self.logger,
                    "vote_granted",
                    candidate=c_id,
                    term=self.current_term,
                )
                return self.transport.message(
                    "VoteReply", msg.src, {"term": self.current_term, "voteGranted": True}
                )
            else:
                log_event(
                    self.logger,
                    "vote_denied",
                    candidate=c_id,
                    term=self.current_term,
                    voted_for=self.voted_for,
                    log_ok=log_ok,
                )
                return self.transport.message(
                    "VoteReply", msg.src, {"term": self.current_term, "voteGranted": False}
                )

    async def handle_append_entries(self, msg: Message) -> Message:
        payload = msg.payload
        l_term = payload.get("term", 0)
        l_id = payload.get("leaderId", msg.src)

        async with self._lock:
            # 1. Reply false if term < current_term (§5.1)
            if l_term < self.current_term:
                log_event(
                    self.logger,
                    "heartbeat_rejected_stale_term",
                    leader=l_id,
                    l_term=l_term,
                    current_term=self.current_term,
                )
                return self.transport.message(
                    "AppendReply", msg.src, {"term": self.current_term, "success": False, "matchIndex": 0}
                )

            # If term > current_term, step down
            if l_term > self.current_term:
                await self._step_down_locked(l_term, new_leader=l_id)
            else:
                # Valid heartbeat from current leader
                self.role = Role.FOLLOWER
                self.leader_id = l_id
                self._reset_election_timer()

            log_event(
                self.logger,
                "heartbeat_accepted",
                leader=l_id,
                term=self.current_term,
            )
            return self.transport.message(
                "AppendReply",
                msg.src,
                {"term": self.current_term, "success": True, "matchIndex": self.last_log_index},
            )
