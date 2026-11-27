"""Raft consensus engine: leader election, terms, heartbeats, log replication, and WAL persistence.

Implements the Raft consensus algorithm rules (§5.1, §5.2, §5.3, §5.4):
- Leader election with randomized timeouts and log freshness checks.
- Leader state initialization (next_index, match_index) and NOOP entry on election.
- Log replication via AppendEntries RPCs with consistency checks (prevLogIndex, prevLogTerm).
- Write-Ahead Log (WAL) persistence: entries and metadata are fsynced to disk before replying.
- Crash recovery: term, vote, and log entries are reloaded on startup.
- Log repair: backs up next_index on mismatch until logs converge; truncates conflicting entries.
- Majority commit rule (§5.4.2) for current-term entries.
"""
from __future__ import annotations

import asyncio
from enum import Enum
import logging
import random
import time
from typing import Callable, Dict, List, Optional, Set, Tuple

from deds.log import log_event
from deds.messaging import Message, Transport
from deds.storage import LogEntry, MetadataStorage, WALStorage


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
        wal: Optional[WALStorage] = None,
        election_timeout_range: Tuple[float, float] = (1.5, 3.0),
        heartbeat_interval: float = 0.5,
        apply_fn: Optional[Callable[[dict], object]] = None,
    ):
        self.node_id = node_id
        self.apply_fn = apply_fn
        self.peers = peers
        self.transport = transport
        self.storage = storage
        self.wal = wal or WALStorage(storage.data_dir, node_id)
        self.logger = logger
        self.election_timeout_range = election_timeout_range
        self.heartbeat_interval = heartbeat_interval

        # Persistent state on all servers
        self.current_term, self.voted_for = self.storage.load()

        # Replay WAL from disk on startup (§5.2, M4)
        disk_entries = self.wal.load()
        if disk_entries:
            self.log: List[LogEntry] = [LogEntry(index=0, term=0, command={})] + disk_entries
        else:
            self.log: List[LogEntry] = [LogEntry(index=0, term=0, command={})]

        # Volatile state on all servers
        self.role: Role = Role.FOLLOWER
        self.leader_id: Optional[str] = None
        self.commit_index: int = 0
        self.last_applied: int = 0
        self.votes_received: Set[str] = set()

        # Volatile state on leaders (re-initialized after election)
        self.next_index: Dict[str, int] = {}
        self.match_index: Dict[str, int] = {}

        # Concurrency & timers
        self._lock = asyncio.Lock()
        self._running: bool = False
        self._election_timer_task: Optional[asyncio.Task] = None
        self._heartbeat_task: Optional[asyncio.Task] = None
        self._commit_events: Dict[int, asyncio.Event] = {}
        # time.monotonic() when the election timer fires; shown by GET /status (M7)
        self.election_deadline: Optional[float] = None

    @property
    def total_nodes(self) -> int:
        return len(self.peers) + 1

    @property
    def majority(self) -> int:
        return (self.total_nodes // 2) + 1

    @property
    def last_log_index(self) -> int:
        return len(self.log) - 1

    @property
    def last_log_term(self) -> int:
        return self.log[-1].term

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
            last_log_index=self.last_log_index,
            recovered_entries=len(self.log) - 1,
        )
        self._reset_election_timer()

    async def stop(self) -> None:
        """Cancel timers and stop background tasks."""
        self._running = False
        if self._election_timer_task and not self._election_timer_task.done():
            self._election_timer_task.cancel()
        if self._heartbeat_task and not self._heartbeat_task.done():
            self._heartbeat_task.cancel()
        # Wake up any pending proposal callers with failure
        for event in self._commit_events.values():
            event.set()
        self._commit_events.clear()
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
        self.election_deadline = time.monotonic() + timeout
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

        if len(self.votes_received) >= self.majority:
            await self._become_leader_locked()
            return

        election_term = self.current_term
        last_idx = self.last_log_index
        last_term = self.last_log_term

        for peer in self.peers:
            asyncio.create_task(self._send_request_vote(peer, election_term, last_idx, last_term))

    async def _send_request_vote(self, peer: str, term: int, last_idx: int, last_term: int) -> None:
        msg = self.transport.message(
            "RequestVote",
            peer,
            {
                "term": term,
                "candidateId": self.node_id,
                "lastLogIndex": last_idx,
                "lastLogTerm": last_term,
            },
        )
        reply = await self.transport.send(msg)
        if reply is None:
            return

        async with self._lock:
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

        # Initialize leader replication tracking
        for peer in self.peers:
            self.next_index[peer] = self.last_log_index + 1
            self.match_index[peer] = 0

        # Append NOOP entry on election and persist to disk (M4)
        noop_entry = LogEntry(index=len(self.log), term=self.current_term, command={"type": "NOOP"})
        self.log.append(noop_entry)
        self.wal.append([noop_entry])

        log_event(
            self.logger,
            "elected_leader",
            role=self.role.value,
            term=self.current_term,
            votes=len(self.votes_received),
            noop_index=noop_entry.index,
        )

        if self._heartbeat_task and not self._heartbeat_task.done():
            self._heartbeat_task.cancel()
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())

        # Trigger immediate replication of the NOOP entry to assert authority
        term = self.current_term
        for peer in self.peers:
            asyncio.create_task(self._replicate_to_peer(peer, term))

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
    # Client Command Proposal (Module 3 & 4)
    # -------------------------------------------------------------------------

    async def propose(self, command: dict, timeout: float = 2.0) -> Tuple[bool, int, Optional[str]]:
        """Submit a command to the cluster.
        
        Returns:
            (success: bool, commit_index: int, leader_hint: Optional[str])
        """
        async with self._lock:
            if self.role != Role.LEADER:
                return False, 0, self.leader_id

            entry = LogEntry(index=len(self.log), term=self.current_term, command=command)
            self.log.append(entry)
            # Persist to disk before sending RPCs (M4)
            self.wal.append([entry])

            index = entry.index
            term = self.current_term

            event = asyncio.Event()
            self._commit_events[index] = event

            log_event(self.logger, "command_proposed", index=index, term=term, command=command)

        # Trigger immediate replication to all peers
        for peer in self.peers:
            asyncio.create_task(self._replicate_to_peer(peer, term))

        try:
            await asyncio.wait_for(event.wait(), timeout=timeout)
            async with self._lock:
                if (
                    self.commit_index >= index
                    and index < len(self.log)
                    and self.log[index].term == term
                ):
                    return True, index, None
                return False, index, self.leader_id
        except asyncio.TimeoutError:
            log_event(self.logger, "command_timeout", index=index, term=term)
            return False, index, self.leader_id
        finally:
            self._commit_events.pop(index, None)

    # -------------------------------------------------------------------------
    # Replication & Heartbeat Loop (Leader)
    # -------------------------------------------------------------------------

    async def _heartbeat_loop(self) -> None:
        """Leader periodically broadcasts AppendEntries to all peers."""
        try:
            while self._running:
                async with self._lock:
                    if self.role != Role.LEADER:
                        break
                    term = self.current_term

                for peer in self.peers:
                    asyncio.create_task(self._replicate_to_peer(peer, term))

                await asyncio.sleep(self.heartbeat_interval)
        except asyncio.CancelledError:
            pass

    async def _replicate_to_peer(self, peer: str, term: int) -> None:
        """Replicate log entries (or send heartbeat) to a specific peer."""
        async with self._lock:
            if not self._running or self.role != Role.LEADER or self.current_term != term:
                return

            next_idx = self.next_index.get(peer, self.last_log_index + 1)
            prev_idx = next_idx - 1
            prev_term = self.log[prev_idx].term if prev_idx < len(self.log) else 0
            entries = [e.to_dict() for e in self.log[next_idx:]]

            msg = self.transport.message(
                "AppendEntries",
                peer,
                {
                    "term": self.current_term,
                    "leaderId": self.node_id,
                    "prevLogIndex": prev_idx,
                    "prevLogTerm": prev_term,
                    "entries": entries,
                    "leaderCommit": self.commit_index,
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
                return

            if reply.payload.get("success"):
                match_idx = reply.payload.get("matchIndex", 0)
                self.match_index[peer] = max(self.match_index.get(peer, 0), match_idx)
                self.next_index[peer] = self.match_index[peer] + 1
                await self._maybe_advance_commit_index_locked()
            else:
                # Log inconsistency: back up next_index and retry (§5.3)
                self.next_index[peer] = max(1, self.next_index.get(peer, 2) - 1)
                log_event(
                    self.logger,
                    "log_inconsistency_backoff",
                    peer=peer,
                    backed_up_next_index=self.next_index[peer],
                )
                asyncio.create_task(self._replicate_to_peer(peer, term))

    async def _maybe_advance_commit_index_locked(self) -> None:
        """Advance commit_index if entry from current term is replicated on a majority (§5.3, §5.4.2)."""
        for N in range(self.last_log_index, self.commit_index, -1):
            if self.log[N].term != self.current_term:
                # Raft rule: only commit entries from current term by counting replicas
                continue

            # Leader has the entry locally
            count = 1
            for peer in self.peers:
                if self.match_index.get(peer, 0) >= N:
                    count += 1

            if count >= self.majority:
                old_commit = self.commit_index
                self.commit_index = N
                log_event(
                    self.logger,
                    "commit_index_advanced",
                    old_commit=old_commit,
                    new_commit=self.commit_index,
                    term=self.current_term,
                )
                # Apply before waking callers so propose() sees the result in the state machine
                self._apply_committed_locked()
                # Wake up any waiting callers
                for idx in range(old_commit + 1, self.commit_index + 1):
                    if idx in self._commit_events:
                        self._commit_events[idx].set()
                break

    def _apply_committed_locked(self) -> None:
        """Apply committed entries to the state machine in log order (M5)."""
        while self.last_applied < self.commit_index:
            self.last_applied += 1
            entry = self.log[self.last_applied]
            result = self.apply_fn(entry.command) if self.apply_fn else None
            if entry.command.get("type") != "NOOP":
                log_event(self.logger, "command_applied", index=entry.index, command=entry.command, result=result)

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
                return self.transport.message(
                    "VoteReply", msg.src, {"term": self.current_term, "voteGranted": False}
                )

            # If term > current_term, step down to follower
            if c_term > self.current_term:
                await self._step_down_locked(c_term)

            # 2. Check if vote can be granted (§5.2, §5.4)
            can_vote = self.voted_for is None or self.voted_for == c_id

            # Candidate's log must be at least as up-to-date as receiver's log (§5.4.1)
            log_ok = (c_last_log_term > self.last_log_term) or (
                c_last_log_term == self.last_log_term and c_last_log_index >= self.last_log_index
            )

            if can_vote and log_ok:
                self.voted_for = c_id
                self.storage.save(self.current_term, self.voted_for)
                self._reset_election_timer()
                log_event(self.logger, "vote_granted", candidate=c_id, term=self.current_term)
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
        prev_log_index = payload.get("prevLogIndex", 0)
        prev_log_term = payload.get("prevLogTerm", 0)
        entries_data = payload.get("entries", [])
        leader_commit = payload.get("leaderCommit", 0)

        async with self._lock:
            # 1. Reply false if term < current_term (§5.1)
            if l_term < self.current_term:
                return self.transport.message(
                    "AppendReply",
                    msg.src,
                    {"term": self.current_term, "success": False, "matchIndex": self.last_log_index},
                )

            # If term > current_term, step down
            if l_term > self.current_term:
                await self._step_down_locked(l_term, new_leader=l_id)
            else:
                self.role = Role.FOLLOWER
                self.leader_id = l_id
                self._reset_election_timer()

            # 2. Reply false if log doesn't contain an entry at prevLogIndex matching prevLogTerm (§5.3)
            if prev_log_index >= len(self.log) or self.log[prev_log_index].term != prev_log_term:
                log_event(
                    self.logger,
                    "append_rejected_log_mismatch",
                    prev_log_index=prev_log_index,
                    prev_log_term=prev_log_term,
                    local_last_index=self.last_log_index,
                )
                return self.transport.message(
                    "AppendReply",
                    msg.src,
                    {"term": self.current_term, "success": False, "matchIndex": self.last_log_index},
                )

            # 3. If an existing entry conflicts with a new one, delete existing entry and following entries (§5.3)
            insert_index = prev_log_index + 1
            new_entries = [LogEntry.from_dict(d) for d in entries_data]

            truncated = False
            entries_to_append: List[LogEntry] = []

            for i, entry in enumerate(new_entries):
                target_idx = insert_index + i
                if target_idx < len(self.log):
                    if self.log[target_idx].term != entry.term:
                        # Conflicting uncommitted entry: truncate in memory (M4)
                        self.log = self.log[:target_idx]
                        self.log.append(entry)
                        truncated = True
                else:
                    self.log.append(entry)
                    entries_to_append.append(entry)

            # Persist changes to disk before replying (M4)
            if truncated:
                self.wal.rewrite(self.log[1:])
            elif entries_to_append:
                self.wal.append(entries_to_append)

            # 4. If leaderCommit > commit_index, advance commit_index (§5.3)
            if leader_commit > self.commit_index:
                old_commit = self.commit_index
                # Only entries verified by this RPC are known to match the leader (§5.3)
                self.commit_index = max(old_commit, min(leader_commit, prev_log_index + len(new_entries)))
                log_event(
                    self.logger,
                    "follower_commit_advanced",
                    old_commit=old_commit,
                    new_commit=self.commit_index,
                    leader_commit=leader_commit,
                )
                self._apply_committed_locked()

            # Standard Raft rule: matchIndex is the index of last entry appended from this RPC (§5.3)
            match_index = prev_log_index + len(new_entries)

            return self.transport.message(
                "AppendReply",
                msg.src,
                {"term": self.current_term, "success": True, "matchIndex": match_index},
            )
