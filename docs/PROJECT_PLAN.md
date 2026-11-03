# Project Design Plan: Distributed Emergency Dispatch System

**Course:** Distributed Systems (Autumn 2026)  
**Document Type:** Deliverable 1 — Design Plan (Deadline: 14th November 2026)  
**Project Completion Target:** 12th December 2026  s
---

## Executive Summary

The **Distributed Emergency Dispatch System (DEDS)** is a fault-tolerant, replicated distributed system designed to coordinate high-stakes emergency incident reporting and rescue vehicle dispatching (ambulances, fire engines, police units) across multiple regional centres without a single point of failure. In an emergency dispatch domain, inconsistent state can lead to fatal real-world errors, such as assigning one ambulance to two separate critical incidents simultaneously (double booking) or dropping emergency calls due to server crashes. 

To guarantee strict consistency and safety, DEDS implements a custom consensus engine based on the **Raft Consensus Algorithm** from first principles—without using off-the-shelf consensus libraries. The prototype operates across **three independent virtual machines** communicating via asynchronous, message-based remote procedure calls (RPC). Replicated state is managed by a deterministic state machine that rigorously enforces the **"no double assignment" invariant** at commit and apply time. The system guarantees that committed incidents and assignments survive leader crashes, provides automated leader failover, allows crashed nodes to catch up upon restart via a durable Write-Ahead Log (WAL), and provides an interactive visual dashboard for real-time monitoring and chaos demonstration.

---

## Table of Contents

1. [Course Requirements & Alignment Matrix](#1-course-requirements--alignment-matrix)
2. [High-Level Architectural View ("Think Big")](#2-high-level-architectural-view-think-big)
3. [Prototype Architecture (3-VM Demonstration System)](#3-prototype-architecture-3-vm-demonstration-system)
4. [Node Roles and Component Architecture](#4-node-roles-and-component-architecture)
5. [Communication Protocol & Message Specifications](#5-communication-protocol--message-specifications)
6. [Consensus, Synchronization, and Consistency Model](#6-consensus-synchronization-and-consistency-model)
7. [Deterministic State Machine & Domain Invariants](#7-deterministic-state-machine--domain-invariants)
8. [Durability, Persistence, and Fault Recovery](#8-durability-persistence-and-fault-recovery)
9. [Large-Scale Scalability Design (Multi-Raft & Cross-Region 2PC)](#9-large-scale-scalability-design-multi-raft--cross-region-2pc)
10. [Frontend & Backend Technical Architecture](#10-frontend--backend-technical-architecture)
11. [The 4-Module Breakdown & Deliverables](#11-the-4-module-breakdown--deliverables)
12. [Step-by-Step Project Timeline (3 Nov – 12 Dec 2026)](#12-step-by-step-project-timeline-3-nov--12-dec-2026)
13. [Demonstration & Evaluation Strategy](#13-demonstration--evaluation-strategy)

---

## 1. Course Requirements & Alignment Matrix

The table below maps the strict requirements from the course specification (`DSProject-description-2026.pdf` and `REQUIREMENTS.md`) directly to our architectural design:

| Rubric ID | Course Requirement | Design Implementation in DEDS |
| :--- | :--- | :--- |
| **R01** | $\ge 3$ nodes on separate VMs with distinct IPs | Deployed on 3 separate virtual machines (`svm-11.cs.helsinki.fi`, `svm-11-2`, `svm-11-3` or dedicated cloud VMs), each with its own IP and peer configuration. |
| **R02** | Replicated global state | Emergency incidents, rescue units, and assignments replicated across all nodes using an identical log sequence. |
| **R03** | Custom consensus (No 3rd-party library) | Built-from-scratch Raft engine: leader election, randomized election timers ($150-300\text{ ms}$), periodic heartbeats ($50\text{ ms}$), term handling, voting safety. |
| **R04** | Log replication & safe commitment | Log entries replicated to majority quorum (2 of 3) before committing; strict adherence to Raft's current-term commit rule. |
| **R05** | Atomic assignment without double booking | Evaluated deterministically inside `apply()` in the state machine on all nodes. If two concurrent requests target the same unit, exactly one succeeds; the second is rejected. |
| **R06** | Retry-safe idempotent operations | Client requests contain unique UUIDs (`request_id`). State machine caches execution results to prevent duplicate dispatches on network retries. |
| **R07** | Durable recovery | Per-node atomic `state.json` (`currentTerm`, `votedFor`) and append-only `log.jsonl` (WAL). Restarted nodes reload storage and catch up from the leader. |
| **R08** | Fault tolerance & Quorum loss | Tolerates 1 crashed node out of 3. If leader fails, followers elect a new leader. If quorum is lost (2 nodes down), writes are safely rejected. |
| **R09** | Per-node status reporting | Per-node REST/JSON query endpoint exposing role, term, leader ID, commit index, log index, and local unit inventory. |
| **R10** | Structured event logging | Structured JSON logs tracing election transitions, vote grants, RPC sends/receives, commits, invariant evaluations, and recovery. |
| **R11** | Performance evaluation | Benchmarking scripts measuring latency (median, p95), throughput (req/sec), and failover recovery time across 10, 50, and 100 concurrent requests. |
| **R12** | Scalability design ("Think Big") | Detailed design of Multi-Raft regional sharding, Two-Phase Commit (2PC) for cross-regional vehicle transfers, and WAN latency mitigation. |

---

## 2. High-Level Architectural View ("Think Big")

In a nationwide emergency dispatch infrastructure, millions of citizens and thousands of emergency vehicles are geographically distributed across multiple administrative regions (e.g., Helsinki Capital Region, Pirkanmaa, Northern Ostrobothnia). 

A single monolithic Raft cluster cannot scale globally because:
1. Every write must be replicated to all nodes, saturating the leader's network bandwidth.
2. Cross-continental or wide-area network (WAN) round-trip latencies severely slow down consensus heartbeats and commit times.
3. Node failure domains would span the entire country.

Therefore, our **Large-Scale Target Architecture** employs a **Multi-Raft Partitioned Hierarchy**:

```
+----------------------------------------------------------------------------------------------------+
|                                    NATIONWIDE ROUTING LAYER                                        |
|                       (API Gateway, Load Balancers, Regional Geo-DNS)                              |
+----------------------------------------------------------------------------------------------------+
              |                                        |                                  |
              v                                        v                                  v
+-----------------------------+      +-----------------------------+      +-----------------------------+
|    REGION 1: CAPITAL        |      |    REGION 2: PIRKANMAA      |      |     REGION 3: NORTH         |
|  (Raft Consensus Group 1)   |      |  (Raft Consensus Group 2)   |      |  (Raft Consensus Group 3)   |
|                             |      |                             |      |                             |
|  +-------+       +-------+  |      |  +-------+       +-------+  |      |  +-------+       +-------+  |
|  | Node1 |<=====>| Node2 |  |      |  | Node4 |<=====>| Node5 |  |      |  | Node7 |<=====>| Node8 |  |
|  +-------+       +-------+  |      |  +-------+       +-------+  |      |  +-------+       +-------+  |
|      ^               ^      |      |      ^               ^      |      |      ^               ^      |
|      \-------+-------/      |      |      \-------+-------/      |      |      \-------+-------/      |
|              v              |      |              v              |      |              v              |
|          +-------+          |      |          +-------+          |      |          +-------+          |
|          | Node3 |          |      |          | Node6 |          |      |          | Node9 |          |
|          +-------+          |      |          +-------+          |      |          +-------+          |
+-----------------------------+      +-----------------------------+      +-----------------------------+
              ^                                        ^                                  ^
              |                                        |                                  |
              +=================== CROSS-REGION COORDINATOR (2PC / Sagas) ================+
                              (Inter-Regional Mutual Aid Resource Borrowing)
```

### Architectural Principles:
* **Regional Data Ownership (Sharding):** Each region maintains its own independent 3-node Raft consensus cluster. Incidents occurring in Region 1 and rescue units stationed in Region 1 are mastered exclusively by Raft Group 1.
* **Autonomous Local Consensus:** Local dispatches achieve sub-millisecond consensus within the regional cluster over low-latency local networks without WAN dependencies.
* **Cross-Regional Mutual Aid (Two-Phase Commit):** When a major catastrophe overwhelms Region 1, it requests assistance from Region 2. A distributed 2PC or Saga transaction coordinates between the leaders of Raft Group 1 and Raft Group 2 to transfer temporary operational ownership of an ambulance.

---

## 3. Prototype Architecture (3-VM Demonstration System)

To concretely demonstrate all distributed properties (shared state, consensus, consistency, and fault tolerance) within the course scope, we implement a focused **3-Node Raft Cluster** deployed across three distinct virtual machines, accompanied by independent client nodes:

```
                          +------------------------------------------+
                          |              CLIENT TIER                 |
                          |  - Dispatcher Web / Operator Dashboard   |
                          |  - Automated Test & Workload Generator   |
                          +------------------------------------------+
                                       |                 |
                               Client  |                 | Read Queries /
                               Writes  |                 | Diagnostic Polling
                                       v                 v
+----------------------------------------------------------------------------------------------------+
|  3-VM RAFT CONSENSUS CLUSTER                                                                       |
|                                                                                                    |
|    +------------------------+                        +------------------------+                    |
|    |     VM 1 / NODE 1      |                        |     VM 2 / NODE 2      |                    |
|    |  IP: 192.168.1.101     |                        |  IP: 192.168.1.102     |                    |
|    |  Role: LEADER          |  AppendEntries (Logs)  |  Role: FOLLOWER        |                    |
|    |  - Dispatch State Mach.|<======================>|  - Dispatch State Mach.|                    |
|    |  - Raft Engine         |   RequestVote (Elec)   |  - Raft Engine         |                    |
|    |  - Durable WAL Storage |                        |  - Durable WAL Storage |                    |
|    +------------------------+                        +------------------------+                    |
|                 ^                                                ^                                 |
|                 |                                                |                                 |
|                 |          Heartbeats & Replications             |                                 |
|                 +===================+============================+                                 |
|                                     |                                                              |
|                                     v                                                              |
|                        +------------------------+                                                  |
|                        |     VM 3 / NODE 3      |                                                  |
|                        |  IP: 192.168.1.103     |                                                  |
|                        |  Role: FOLLOWER        |                                                  |
|                        |  - Dispatch State Mach.|                                                  |
|                        |  - Raft Engine         |                                                  |
|                        |  - Durable WAL Storage |                                                  |
|                        +------------------------+                                                  |
+----------------------------------------------------------------------------------------------------+
```

### Key Isolation Characteristics:
1. **Network-Only Interaction:** Nodes communicate exclusively via asynchronous TCP sockets using framed JSON messages. No databases, network filesystems (NFS), or shared memory are used.
2. **Client Separation:** The client runs as a distinct, external process (on a host or separate VM) and connects over standard client ports.

---

## 4. Node Roles and Component Architecture

Each dispatch node process is structured into four decoupled layers:

```
+-----------------------------------------------------------------------------------+
|                                 DISPATCH NODE                                     |
|                                                                                   |
|  +-----------------------------------------------------------------------------+  |
|  | 1. NETWORKING & RPC TRANSPORT LAYER                                         |  |
|  |    - Async TCP Server (Framed JSON serialization & deserialization)         |  |
|  |    - Async TCP Peer Clients (Connection pooling, auto-reconnect, timeouts)  |  |
|  |    - HTTP/JSON API (for Client requests, health checks, and Web UI polling) |  |
|  +-----------------------------------------------------------------------------+  |
|                                        |                                          |
|                                        v                                          |
|  +-----------------------------------------------------------------------------+  |
|  | 2. CUSTOM RAFT CONSENSUS ENGINE                                             |  |
|  |    - Node State: FOLLOWER, CANDIDATE, LEADER                                |  |
|  |    - Timers: Randomized Election Timer (150-300ms), Heartbeat Timer (50ms)   |  |
|  |    - RPC Handlers: handle_request_vote(), handle_append_entries()           |  |
|  |    - Leader State: nextIndex[], matchIndex[] tracking                       |  |
|  |    - Consensus Rule: commitIndex advancement upon majority acknowledgement  |  |
|  +-----------------------------------------------------------------------------+  |
|                     |                                     |                       |
|                     v                                     v                       |
|  +--------------------------------------+  +-----------------------------------+  |
|  | 3. PERSISTENT STORAGE (WAL)          |  | 4. DISPATCH STATE MACHINE         |  |
|  |    - state.json (Atomic Term & Vote) |  |    - In-memory Entities:          |  |
|  |    - log.jsonl (Append-Only WAL)     |  |      * Incidents (OPEN/ASSIGNED)  |  |
|  |    - Crash-safe recovery reader      |  |      * Units (AVAILABLE/BUSY)     |  |
|  |                                      |  |    - Invariant Engine:            |  |
|  |                                      |  |      * Atomic Double-Booking Check|  |
|  |                                      |  |    - Idempotency Deduplication    |  |
|  +--------------------------------------+  +-----------------------------------+  |
+-----------------------------------------------------------------------------------+
```

### State Machine Node States:
1. **Follower:**
   * Responds to incoming RPCs from Candidates and Leaders.
   * Resets election countdown whenever a valid heartbeat or `AppendEntries` is received from the legitimate leader.
   * If the election timeout expires without receiving heartbeats, transitions to **Candidate**.
   * Forwards/redirects mutating client commands to the current known leader.
2. **Candidate:**
   * Increments `currentTerm`, votes for itself, persists updated term/vote to disk, and resets election timer.
   * Broadcasts `RequestVote` RPCs to all peers concurrently.
   * Transitions to **Leader** if votes are received from a majority (at least 2 out of 3 nodes).
   * Steps down to **Follower** if an `AppendEntries` from a leader with $\text{term} \ge \text{currentTerm}$ is received.
3. **Leader:**
   * Periodically broadcasts heartbeat `AppendEntries` (every $50\text{ ms}$) to prevent follower election timeouts.
   * Accepts client commands, appends entries to its local uncommitted log, and replicates entries to peers.
   * Once a majority of followers acknowledge replication of an entry from the current term, advances `commitIndex` and applies the entry to its state machine.
   * Steps down to **Follower** immediately if an RPC response discloses a higher term.

---

## 5. Communication Protocol & Message Specifications

All communication between nodes and between clients and nodes uses message-based TCP framing. Each frame consists of a 4-byte big-endian unsigned integer indicating payload length, followed by a UTF-8 JSON payload.

### 5.1 Consensus RPC 1: `RequestVote`

* **Purpose:** Broadcast by candidates to gather votes during leader election.
* **Request Payload:**
```json
{
  "type": "REQUEST_VOTE_REQ",
  "term": 3,
  "candidate_id": "node_2",
  "last_log_index": 14,
  "last_log_term": 2
}
```
* **Response Payload:**
```json
{
  "type": "REQUEST_VOTE_RESP",
  "term": 3,
  "vote_granted": true,
  "reason": "Vote granted: log is up-to-date and have not voted in term 3"
}
```
* **Safety Rules Enforced:**
  1. Return `vote_granted = false` if $\text{term} < \text{currentTerm}$.
  2. If `votedFor` is null or equal to `candidate_id`, and candidate’s log is at least as up-to-date as receiver’s log (evaluated by comparing `(last_log_term, last_log_index)`), grant vote.

### 5.2 Consensus RPC 2: `AppendEntries` (Replication & Heartbeats)

* **Purpose:** Sent by leader to replicate log entries and maintain authority (empty `entries` = heartbeat).
* **Request Payload:**
```json
{
  "type": "APPEND_ENTRIES_REQ",
  "term": 3,
  "leader_id": "node_1",
  "prev_log_index": 14,
  "prev_log_term": 2,
  "entries": [
    {
      "index": 15,
      "term": 3,
      "command": {
        "command_id": "cmd-550e8400-e29b",
        "action": "ASSIGN_UNIT",
        "incident_id": "INC-101",
        "unit_id": "AMB-01"
      }
    }
  ],
  "leader_commit": 14
}
```
* **Response Payload:**
```json
{
  "type": "APPEND_ENTRIES_RESP",
  "term": 3,
  "node_id": "node_2",
  "success": true,
  "match_index": 15
}
```
* **Safety Rules Enforced:**
  1. Reply `success = false` if $\text{term} < \text{currentTerm}$.
  2. Reply `success = false` if log doesn't contain an entry at `prev_log_index` matching `prev_log_term`.
  3. If an existing entry conflicts with a new one (same index but different terms), delete the existing entry and all that follow it.
  4. Append any new entries not already in the log.
  5. If $\text{leader\_commit} > \text{commitIndex}$, set $\text{commitIndex} = \min(\text{leader\_commit}, \text{index of last new entry})$.

### 5.3 Client Interaction Protocol

* **Propose Mutation Request:**
```json
{
  "request_id": "req-9876",
  "client_id": "dispatcher_station_1",
  "action": "ASSIGN_UNIT",
  "params": {
    "incident_id": "INC-101",
    "unit_id": "AMB-01"
  }
}
```
* **Success Response (Committed & Applied):**
```json
{
  "status": "SUCCESS",
  "request_id": "req-9876",
  "committed_index": 15,
  "applied_term": 3,
  "result": {
    "assignment_id": "ASG-5001",
    "incident_id": "INC-101",
    "unit_id": "AMB-01",
    "unit_type": "AMBULANCE",
    "timestamp": "2026-11-03T12:00:00Z"
  }
}
```
* **Follower Redirect Response (When client contacts non-leader):**
```json
{
  "status": "REDIRECT",
  "leader_id": "node_1",
  "leader_address": "192.168.1.101:5001"
}
```

---

## 6. Consensus, Synchronization, and Consistency Model

### 6.1 Total Ordering and Logical Clocks
In Distributed Systems (Lecture 3), Lamport timestamps and logical clocks establish a partial or total order of events in the absence of perfectly synchronized physical clocks.
* In DEDS, the tuple `(term, log_index)` serves as our **distributed logical clock**.
* Raft terms act as epoch counters: every transition to a new term represents a strictly monotonically increasing logical era.
* Entries within a term are sequenced by `log_index`.
* Therefore, the lexicographical order of `(term, log_index)` establishes an unambiguous **strict total ordering** of all mutations across the distributed cluster.

### 6.2 Consistency Model: Strict Linearizability for Writes
* **Write Path:** Only the elected leader accepts mutation proposals. A proposal is not acknowledged to the client until:
  1. The entry is logged locally to durable storage.
  2. The entry is successfully replicated to at least $\lfloor N/2 \rfloor + 1 = 2$ nodes.
  3. The leader advances its `commitIndex` and applies the entry to the state machine.
* **Read Path Options & Documented Trade-off:**
  * **Option A: Linearizable Reads (Leader Read-Index Barrier):** To prevent returning stale data during a network partition where an isolated former leader hasn't yet discovered it was deposed, the leader confirms its leadership by exchanging a round of heartbeat acknowledgements with a majority before returning query results.
  * **Option B: Local / Eventually Consistent Reads:** Followers serve read queries immediately from their local state machine, stamped with their current `last_applied_index` and `current_term`. This offers ultra-low latency, but may reflect a few milliseconds of replication lag.
  * *Both options will be implemented and documented in the final report.*

---

## 7. Deterministic State Machine & Domain Invariants

The heart of the application is the **Dispatch State Machine**. It tracks two core entities and their associations:

```mermaid
stateDiagram-v2
    [*] --> OPEN: REPORT_INCIDENT
    OPEN --> ASSIGNED: ASSIGN_UNIT (Unit is AVAILABLE)
    ASSIGNED --> RESOLVED: RESOLVE_INCIDENT (Releases Unit)
    RESOLVED --> [*]

    state UnitLifecycle {
        [*] --> AVAILABLE: REGISTER_UNIT
        AVAILABLE --> BUSY: Assigned to Incident
        BUSY --> AVAILABLE: Released / Incident Resolved
    }
```

### The Invariant: Absolute Prevention of Double Booking
In real-world emergency dispatch, sending the same emergency vehicle to two distinct active collisions is catastrophic. 

* **The Flawed Approach (Rejected):** Validating unit availability on the client side or upon initial proposal on the leader. If two dispatchers submit assignments concurrently, both might observe the unit as "available" before either write commits, leading to a race condition.
* **The Deterministic Approach (Implemented):**
  1. All assignment proposals are appended to the replicated log as raw intention entries.
  2. When an entry reaches `commitIndex`, each replica executes `apply(entry)` in identical sequence:
     ```python
     def apply_assign_unit(self, incident_id, unit_id):
         unit = self.units.get(unit_id)
         incident = self.incidents.get(incident_id)
         
         # 1. Strict validation against local committed state
         if not unit or unit.status != UnitStatus.AVAILABLE:
             return Result.failure(f"Unit {unit_id} is unavailable or already assigned")
         if not incident or incident.status != IncidentStatus.OPEN:
             return Result.failure(f"Incident {incident_id} is not open for assignment")
             
         # 2. Atomic transition
         unit.status = UnitStatus.BUSY
         unit.current_incident = incident_id
         incident.status = IncidentStatus.ASSIGNED
         incident.assigned_unit = unit_id
         return Result.success("Unit assigned successfully")
     ```
  3. If Request 1 and Request 2 race for Ambulance 01:
     * Request 1 commits at Index 15 $\rightarrow$ Unit becomes `BUSY`.
     * Request 2 commits at Index 16 $\rightarrow$ Invariant check fails; operation produces a deterministic rejection result.
     * All three nodes reach the exact same state machine contents.

---

## 8. Durability, Persistence, and Fault Recovery

To prevent data loss and ensure adherence to Raft safety properties, each node maintains isolated disk storage under `data/node_{node_id}/`:

```
data/node_1/
├── state.json       # Persisted currentTerm, votedFor
└── log.jsonl        # Append-only Write-Ahead Log of committed & uncommitted entries
```

### 8.1 Safe Disk Flushing
* **Atomic State Updates:** `state.json` is updated using an atomic write-replace pattern (write to `state.json.tmp`, flush with `os.fsync()`, atomic rename) before returning a vote or acknowledging an RPC.
* **WAL Append:** Every new log entry is written to `log.jsonl` with an explicit flush before sending positive `AppendEntries` responses.

### 8.2 Recovery Procedure on Crash/Restart
When a crashed node reboots:
1. It reads `state.json` to recover `currentTerm` and `votedFor`.
2. It replays `log.jsonl` line-by-line into memory to reconstruct its log and last log index/term.
3. It initializes volatile state (`commitIndex = 0`, `lastApplied = 0`, `role = FOLLOWER`).
4. It initializes an election timer and waits for the active leader's heartbeats.
5. The leader detects the follower's log lag via `nextIndex` and automatically sends missing entries in subsequent `AppendEntries` RPCs, bringing the restarted node up to speed seamlessly.

---

## 9. Large-Scale Scalability Design (Multi-Raft & Cross-Region 2PC)

In compliance with the **"Think Big"** criterion (graded heavily in Deliverable 1 and Deliverable 4), we analyze how DEDS scales beyond 3 nodes to hundreds of nodes and multiple regions.

### 9.1 The Limitations of Single-Group Raft
* Adding more nodes to a single Raft cluster (e.g., expanding from 3 to 15 nodes) **does not increase write throughput**.
* In fact, write throughput decreases because the leader must broadcast RPCs to more nodes, and quorum size increases ($\lfloor 15/2 \rfloor + 1 = 8$), requiring more WAN round trips.
* Therefore, scaling write throughput requires **data sharding (Multi-Raft)**.

### 9.2 Regional Partitioning & Cross-Region 2PC

```mermaid
sequenceDiagram
    autonumber
    actor Dispatcher as Region 1 Dispatcher
    participant L1 as Region 1 Leader (Raft Grp 1)
    participant Coord as Inter-Region 2PC Coordinator
    participant L2 as Region 2 Leader (Raft Grp 2)

    Note over Dispatcher, L2: Catastrophe in Region 1: Requesting Ambulance from Region 2
    Dispatcher->>L1: Request Cross-Region Unit (Target: AMB-99 in Region 2)
    L1->>Coord: Begin 2PC Transfer(AMB-99, Region 2 -> Region 1)
    
    Note over Coord: Phase 1: Prepare
    Coord->>L2: Prepare: Lock & Reserve AMB-99
    Note over L2: Replicates "RESERVE AMB-99" in Raft Grp 2<br/>Unit status = RESERVED_FOR_TRANSFER
    L2-->>Coord: Prepared (Lock Confirmed)
    
    Coord->>L1: Prepare: Register Incoming AMB-99
    Note over L1: Replicates "PREPARE_IMPORT AMB-99" in Raft Grp 1
    L1-->>Coord: Prepared
    
    Note over Coord: Phase 2: Commit
    Coord->>L2: Commit: Release Ownership of AMB-99
    Note over L2: Replicates "TRANSFER_OUT AMB-99" in Raft Grp 2
    L2-->>Coord: Committed
    
    Coord->>L1: Commit: Activate AMB-99 in Region 1
    Note over L1: Replicates "TRANSFER_IN AMB-99" in Raft Grp 1<br/>Unit status = AVAILABLE
    L1-->>Coord: Committed
    Coord-->>Dispatcher: Transfer Complete. Unit Dispatched to Incident.
```

### 9.3 Bottlenecks and Trade-offs
1. **WAN Latency:** Raft heartbeats across continents require higher election timeouts (e.g., $1000-2000\text{ ms}$ vs $150-300\text{ ms}$ locally) to avoid spurious elections caused by network jitter.
2. **Coordinator Failures in 2PC:** If the 2PC coordinator fails during Phase 2, resources remain locked. In our design, we recommend implementing the coordinator as a replicated service or using **Sagas with compensating transactions** (e.g., lease-based reservations with automatic timeout expiration).

---

## 10. Frontend & Backend Technical Architecture

To deliver an exceptional demo and an intuitive system for operators, the project includes both a robust backend and a real-time visual frontend.

```
+-----------------------------------------------------------------------------------------+
|                                    OPERATOR UI / FRONTEND                               |
|                                                                                         |
|  +---------------------------+  +-------------------------------+  +-----------------+  |
|  | CLUSTER STATUS PANEL      |  | DISPATCH MANAGEMENT GRID      |  | CHAOS DEMO BAR  |  |
|  | - Node 1: LEADER (Term 3) |  | - Incidents:                  |  | [Crash Node 1]  |  |
|  | - Node 2: FOLLOWER        |  |   * INC-101 (Assigned: AMB-01)|  | [Crash Node 2]  |  |
|  | - Node 3: FOLLOWER        |  | - Rescue Units:               |  | [Isolate Node 3]|  |
|  | - Replicated Log Index: 15|  |   * AMB-01 (BUSY)             |  | [Simulate Race] |  |
|  | - Commit Index: 15        |  |   * FIRE-02 (AVAILABLE)       |  | [Recover Node]  |  |
|  +---------------------------+  +-------------------------------+  +-----------------+  |
|                                                |                                        |
+------------------------------------------------|----------------------------------------+
                                                 | REST / WebSockets / SSE
                                                 v
+-----------------------------------------------------------------------------------------+
|                                       BACKEND                                           |
|                                                                                         |
|  +---------------------------+  +-------------------------------+  +-----------------+  |
|  | Node HTTP/Status Server   |  | Custom Raft Consensus Engine  |  | Replicated State|  |
|  | (Port 8001/8002/8003)     |  | (Peer TCP Ports 5001/5002...) |  | Machine & WAL   |  |
|  +---------------------------+  +-------------------------------+  +-----------------+  |
+-----------------------------------------------------------------------------------------+
```

### Frontend Architecture:
* **Technology:** Lightweight single-page dashboard built with modern HTML5/Vanilla JS/Tailwind or Python-based rich terminal UI (with optional local web server).
* **Zero Bloat:** Requires no complex node/npm build chains; can run directly from any browser or terminal session.
* **Live Telemetry:** Polls cluster nodes or receives Server-Sent Events (SSE) / WebSockets to show:
  * Node roles (green for Leader, blue for Follower, red for Offline/Crashed).
  * Real-time Raft log viewer showing index, term, and applied state changes.
  * Interactive controls to trigger concurrent assignments, kill nodes, and watch automatic election failovers.

### Backend Architecture:
* **Pure Python 3 standard library (`asyncio`, `socket`, `json`, `pathlib`)**: Guarantees seamless compatibility across all university VM nodes without root access or external pip dependencies.

---

## 11. The 4-Module Breakdown & Deliverables

The development plan is partitioned into **4 tightly integrated modules**:

```
+-----------------------------------------------------------------------------------------+
|                             DEDS 4-MODULE ARCHITECTURE                                  |
+-----------------------------------------------------------------------------------------+
|                                                                                         |
|  [ MODULE 1: Consensus Engine & Persistent Storage ]                                    |
|  - Custom Raft Algorithm (Leader Election, Log Replication, Quorum Commit Rule)         |
|  - Frame-based Asynchronous TCP RPC Protocol                                            |
|  - Durable Write-Ahead Log (WAL) & Atomic Term/Vote Persistence                         |
|                                                                                         |
|  [ MODULE 2: Emergency Dispatch State Machine & Invariants ]                            |
|  - Incident & Rescue Unit Entity Models & Lifecycle                                     |
|  - Deterministic Invariant Enforcement ("No Double Assignment" in apply())              |
|  - Client Command Proposal, Redirection, & Idempotency Cache                            |
|                                                                                         |
|  [ MODULE 3: Visual Dispatch & Consensus Dashboard (Frontend) ]                         |
|  - Real-Time Node Topology & Role Visualization                                         |
|  - Live Incident & Unit State Management Screen                                         |
|  - Interactive Chaos & Fault-Injection Control Bar                                      |
|                                                                                         |
|  [ MODULE 4: 3-VM Cluster Deployment, Evaluation & Final Deliverables ]                 |
|  - Multi-VM Deployment & Configuration (`svm-11.cs.helsinki.fi` testbed)                |
|  - Automated Chaos & Benchmark Test Suite (10, 50, 100 requests)                        |
|  - 5-Minute Video Demonstration Script & Final Report (15 Points)                       |
|                                                                                         |
+-----------------------------------------------------------------------------------------+
```

### Module 1: Consensus Engine & Persistent Storage
* **Lead Responsibility:** Distributed consensus, RPC networking, and fault tolerance core.
* **Key Components:**
  * `rpc/protocol.py`: Length-prefixed framing, serialization, RPC definitions.
  * `rpc/server.py` & `rpc/client.py`: Async TCP communication loop with timeout and connection pooling.
  * `raft/storage.py`: Crash-proof `state.json` and append-only `log.jsonl`.
  * `raft/node.py`: State transitions, randomized election timer ($150-300\text{ ms}$), heartbeat timer ($50\text{ ms}$).
  * `raft/election.py` & `raft/replication.py`: `RequestVote` and `AppendEntries` handlers and commitment logic.
* **Module Inputs:**
  * **Static Configuration:** `cluster_config.json` containing node IDs, VM IP addresses, TCP peer ports, and timer bounds.
  * **Persistent Storage (at startup):** Existing `state.json` (`currentTerm`, `votedFor`) and `log.jsonl` (historical WAL log).
  * **Inbound Peer RPCs (from network):**
    * `REQUEST_VOTE_REQ`: Candidate ID, Term, Last Log Index, Last Log Term.
    * `APPEND_ENTRIES_REQ`: Leader ID, Term, Prev Log Index, Prev Log Term, Log Entries array, Leader Commit Index.
  * **Inbound Command Proposals (from Module 2 / Local Node):** Raw serialized commands (`command_id`, `action`, `params`) proposed for replication.
* **Module Outputs:**
  * **Outbound Peer RPCs (to network):**
    * `REQUEST_VOTE_RESP`: Term, Vote Granted flag, Rejection reason.
    * `APPEND_ENTRIES_RESP`: Term, Node ID, Success flag, Match Index.
  * **State Machine Commit Stream (to Module 2):** In-order delivery of committed log entries when `commitIndex` advances.
  * **Durable Disk Writes (to filesystem):**
    * Atomic updates to `state.json` (flushed via `fsync`) whenever `currentTerm` or `votedFor` changes.
    * Append-only writes to `log.jsonl` for new log entries prior to RPC acknowledgement.
  * **Consensus Telemetry (to Module 3):** Real-time node state (`role`, `currentTerm`, `leaderId`, `commitIndex`, `lastLogIndex`, heartbeat pulse).
* **Acceptance Criteria:** 3 standalone nodes elect exactly one leader; when the leader is terminated, followers detect loss and cleanly elect a new leader.

### Module 2: Emergency Dispatch State Machine & Invariants
* **Lead Responsibility:** Application domain logic, invariant validation, and client command routing.
* **Key Components:**
  * `dispatch/models.py`: Incident (`OPEN`, `ASSIGNED`, `RESOLVED`) and Unit (`AVAILABLE`, `BUSY`) data structures.
  * `dispatch/state_machine.py`: Deterministic log applier, double-booking prevention, query interface.
  * `dispatch/dedup.py`: Request cache storing `request_id -> result` to guarantee idempotent retries.
  * `client/dispatch_client.py`: Client CLI that connects to any node, handles redirects to leader, and proposes dispatches.
* **Module Inputs:**
  * **Committed Log Stream (from Module 1):** Sequenced committed entries delivered in strict total order: `{"index": i, "term": t, "command": {...}}`.
  * **Dispatcher Client Mutations (from Operator UI or CLI):**
    * `REGISTER_UNIT`: `unit_id`, `unit_type` (AMBULANCE, FIRE_TRUCK), `station_location`.
    * `REPORT_INCIDENT`: `incident_id`, `severity`, `description`, `location`.
    * `ASSIGN_UNIT`: `incident_id`, `unit_id`, `request_id`, `timestamp`.
    * `RELEASE_UNIT` / `RESOLVE_INCIDENT`: `incident_id`, `unit_id`, `resolution_notes`.
  * **Dispatcher Read Queries:** Requests for incident lists, available units, or operational status.
* **Module Outputs:**
  * **Deterministic State Transitions & Invariant Results:**
    * `SUCCESS`: Unit marked `BUSY`, Incident marked `ASSIGNED`, assignment linkage recorded.
    * `REJECTED`: Invariant failure response (e.g., *"Unit AMB-01 is BUSY; already assigned to Incident INC-101"*).
  * **Client Responses (to Dispatcher CLI / Web UI):**
    * Direct JSON response: `{"status": "SUCCESS" | "REJECTED", "request_id": str, "result": {...}}`.
    * Redirection response: `{"status": "REDIRECT", "leader_id": "node_1", "leader_address": "..."}` when a mutation is sent to a follower.
  * **Deduplication Records:** In-memory cached lookup of `request_id -> result` ensuring duplicate network retries produce identical responses without double execution.
  * **Authoritative Domain Snapshot (to Module 3):** Clean JSON dump of active incidents, unit statuses, and assignment records.
* **Acceptance Criteria:** Submitting concurrent assignments for the same ambulance across two incidents results in exactly one success and one deterministic rejection across all replicas.

### Module 3: Visual Dispatch & Consensus Dashboard (Frontend)
* **Lead Responsibility:** Real-time visual monitoring, live demo interface, and operator interactions.
* **Key Components:**
  * `web/server.py`: Lightweight HTTP server exposing node status, incidents, units, and log history.
  * `web/static/app.html`, `app.js`, `style.css`: Clean, reactive single-page dashboard.
* **Module Inputs:**
  * **Node Health & Telemetry Feed (from Module 1):** Real-time JSON data from each node (`node_id`, `role`, `current_term`, `leader_id`, `commit_index`, `last_log_index`, `is_alive`).
  * **Domain State Updates (from Module 2):** Live list of registered units (AVAILABLE/BUSY) and incidents (OPEN/ASSIGNED/RESOLVED).
  * **Event Log Stream:** Event logs capturing election results, term changes, and invariant evaluation outcomes.
  * **Operator UI Actions:** Dispatcher button clicks to create incidents, assign vehicles, or resolve emergencies.
  * **Chaos Demonstration Triggers:** Operator UI buttons for fault injection: `[Simulate Race Condition]`, `[Kill Leader]`, `[Isolate Follower]`, `[Restart Node]`.
* **Module Outputs:**
  * **Interactive Visual Dashboard (User-Facing):**
    * Multi-node cluster topology view with color-coded role cards (Green = Leader, Blue = Follower, Red = Down).
    * Active dispatch grid showing incident urgency, vehicle status badges, and assignment links.
    * Scrollable real-time Raft log timeline showing committed vs uncommitted log entries across nodes.
  * **Client Mutation Requests (to Module 2):** Dispatches new emergency commands to the cluster leader.
  * **Chaos Control Signals (to Local/Remote Processes):** Dispatches process control signals (`kill -9`, process respawn) to execute scripted demo scenarios.
* **Acceptance Criteria:** Operators can view real-time state changes and trigger demo scenarios through an intuitive web UI.

### Module 4: 3-VM Cluster Deployment, Evaluation & Final Deliverables
* **Lead Responsibility:** Multi-VM deployment, performance benchmarking, video demonstration, and final documentation.
* **Key Components:**
  * Multi-VM setup on Helsinki CS infrastructure (`svm-11.cs.helsinki.fi`, etc.).
  * `benchmarks/benchmark.py`: Measures median and 95th-percentile latency, write throughput under load (10, 50, 100 requests), and failover duration.
  * `scripts/demo_scenario.py`: Fully automated demo executing the 5 key graded scenarios in under 5 minutes.
* **Module Inputs:**
  * **Infrastructure Configuration:** Hostnames, SSH credentials, and IP addresses for the 3 virtual machines (`svm-11.cs.helsinki.fi`, `svm-11-2`, `svm-11-3`).
  * **Code Artifacts:** Tested code packages from Modules 1, 2, and 3.
  * **Benchmark Parameters:** Configured concurrency levels (1, 5, 10 concurrent clients) and request batches (10, 50, 100 requests) under healthy, follower-failed, and leader-failed cluster states.
* **Module Outputs:**
  * **Empirical Performance Datasets:**
    * Machine-readable CSV/JSON logs measuring median latency, 95th-percentile latency, write throughput (ops/sec), and election failover duration (ms).
  * **Automated Acceptance Verification:** Test suite logs demonstrating 100% compliance across all 5 required demonstration scenarios.
  * **Course Deliverables:**
    1. Deliverable 1: **Design Plan PDF** (Submitted 14 Nov 2026).
    2. Deliverable 2: **Clean GitHub Repository** with source code, automated test suite, and configuration docs.
    3. Deliverable 3: **5-minute Narrated Video Demonstration** showcasing live multi-VM operation, double-booking prevention, leader crash, and catch-up recovery.
    4. Deliverable 4: **Final Project Report** (15 Points) covering all 8 mandatory sections.

---

## 12. Step-by-Step Project Timeline (3 Nov – 12 Dec 2026)

The schedule is organized across the 6 available weeks:

| Week & Dates | Focus Area | Detailed Tasks & Milestones | Deliverables / Milestone Target |
| :--- | :--- | :--- | :--- |
| **Week 1**<br>*(3 Nov – 9 Nov)* | **Architecture & Design Plan Preparation** | - Verify all course requirements against rubric.<br>- Complete detailed **Design Plan** document.<br>- Design protocol message schemas & state machine domain models.<br>- Setup GitHub repository and directory skeleton.<br>- Implement Module 2 State Machine unit tests (`test_state_machine.py`). | **Milestone 1:** Design Plan Draft complete; State Machine and Invariant tests passing locally. |
| **Week 2**<br>*(10 Nov – 14 Nov)* | **Design Plan Submission & Module 1 Core** | - Final review of Design Plan; generate PDF and submit to Moodle by **14 Nov 2026**.<br>- Implement Module 1 RPC framing (`rpc/protocol.py`, `rpc/server.py`).<br>- Implement durable WAL persistence (`raft/storage.py`).<br>- Implement Raft Leader Election & Randomized Timers (`raft/election.py`). | **Deliverable 1 SUBMISSION (14 Nov)**.<br>**Milestone 2:** 3 nodes elect leader and handle leader crash locally. |
| **Week 3**<br>*(15 Nov – 21 Nov)* | **Consensus & State Machine Integration** | - Implement Raft Log Replication (`AppendEntries` handling, `nextIndex`/`matchIndex`).<br>- Wire Raft `commitIndex` advancement to State Machine `apply()`.<br>- Implement client request proposal & follower redirection.<br>- Implement idempotency cache (`request_id` deduplication). | **Milestone 3:** Full end-to-end commit loop working locally; concurrent double-assignment rejection proven. |
| **Week 4**<br>*(22 Nov – 28 Nov)* | **Module 3: Frontend Dashboard Development** | - Develop lightweight HTTP status & telemetry endpoints on nodes.<br>- Build interactive Single-Page Dashboard (Cluster status, Incidents, Units, Chaos controls).<br>- Connect live log streaming via SSE / polling.<br>- Test interactive cluster manipulation via Web UI. | **Milestone 4:** Full Frontend Dashboard operational, displaying live state and consensus events. |
| **Week 5**<br>*(29 Nov – 5 Dec)* | **Module 4: 3-VM Deployment & Benchmarks** | - Deploy prototype across 3 distinct VMs (`svm-11.cs.helsinki.fi`, `svm-11-2`, `svm-11-3`).<br>- Run network partition & crash recovery tests across distinct physical IPs.<br>- Execute automated benchmark suite (10, 50, 100 requests; measure latency, throughput, failover time).<br>- Collect raw empirical performance data for report. | **Milestone 5:** System running verified on 3 independent VMs; benchmark data collected. |
| **Week 6**<br>*(6 Dec – 12 Dec)* | **Demo Video & Final Report Submission** | - Record and edit 5-minute narrated demonstration video.<br>- Draft Final Report addressing all 8 required sections (Architecture, Consensus, Scalability, Benchmarks, AI Usage, Contributions).<br>- Code cleanup, docstrings, and README verification.<br>- Final submission of all materials ahead of the 15 Dec deadline. | **FINAL SUBMISSION (12 Dec 2026):**<br>- Code Repo<br>- Demo Video (3 pts)<br>- Final Report (15 pts) |

---

## 13. Demonstration & Evaluation Strategy

The demonstration is carefully choreographed to prove every graded requirement in less than 5 minutes:

```
[00:00 - 00:45] CLUSTER STARTUP & INITIAL ELECTION
                - Launch 3 nodes on separate VMs (showing distinct IP addresses).
                - Show election timeout firing and unanimous election of Node 1 as Leader.
                - Observe periodic heartbeat logs and Web Dashboard green status indicators.

[00:45 - 01:45] NORMAL REPLICATION & UNIT REGISTRATION
                - Dispatcher registers 3 rescue units (AMB-01, AMB-02, FIRE-01) and creates Incident INC-101.
                - Show log replication across all 3 nodes and verify state convergence.

[01:45 - 02:45] CONCURRENT DOUBLE-ASSIGNMENT RACE (INVARIANT TEST)
                - Concurrently submit two conflicting requests targeting AMB-01 for two distinct incidents.
                - Prove that Request 1 succeeds (AMB-01 assigned to INC-101) and Request 2 is deterministically
                  rejected with "Unit AMB-01 is BUSY".
                - Show that all 3 nodes log and enforce the identical invariant.

[02:45 - 03:45] LEADER CRASH & AUTOMATIC FAILOVER
                - Abruptly kill the Leader (Node 1) via SIGKILL.
                - Watch Follower election timers expire ($~200ms$).
                - Node 2 is elected as new Leader with Term incremented.
                - Verify all committed incident and assignment data remains completely intact.

[03:45 - 04:30] NODE RESTART & CATCH-UP RECOVERY
                - Submit a new incident while Node 1 is offline (Node 2 & Node 3 commit with majority quorum).
                - Restart Node 1.
                - Observe Node 1 reload its WAL, receive missing entries from Node 2, and catch up to the current log index.

[04:30 - 05:00] MINORITY PARTITION / QUORUM LOSS (OPTIONAL EXTENSION)
                - Disconnect 2 nodes, leaving 1 isolated node.
                - Submit an assignment to the isolated node; prove that it cannot commit and safely rejects/buffers writes.
```

---

## 14. Document Checklist & Readiness for Submission

- [x] Cover page details (Project Name, Group Number, Team Members).
- [x] Clear one-paragraph description of the project topic and core features.
- [x] Top-level architectural figure showing nodes, roles, and communication.
- [x] Detailed explanation of solution techniques (Stateful, Consistency, Consensus, Fault Tolerance).
- [x] Clear breakdown of node roles (Follower, Candidate, Leader) and components.
- [x] Full message specifications (RequestVote, AppendEntries, Client commands, status responses).
- [x] Scalability design ("Think Big") addressing Multi-Raft, 2PC, WAN latency, and write bottlenecks.
- [x] Clear 4-module task division covering both Frontend and Backend.
- [x] Step-by-step weekly timeline from 3 Nov to 12 Dec 2026.
- [x] Concrete evaluation and demo script plan.

