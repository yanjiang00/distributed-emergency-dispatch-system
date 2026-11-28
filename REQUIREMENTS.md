# Requirements and acceptance plan

Status: in progress (M0–M11 implemented in Python 3 with `asyncio`/`aiohttp`; scenarios A to E verified on the three VMs with 3 and 5 nodes; VM benchmark measurements pending).

Source: supplied project description and student notes summarizing the assignment. The original teacher specification and current Moodle rubric have not been supplied; marks, submission formats, and deadlines remain unverified.

## Required prototype

| ID | Requirement | Acceptance evidence |
| --- | --- | --- |
| R01 | Three independent VMs with separate IPs, each configured with both peers | Network inventory and captured successful peer communication on all three VMs; local processes or containers alone do not satisfy this criterion |
| R02 | Replicated incident and rescue-unit state | Create and change records; compare committed state on all nodes after catch-up |
| R03 | Raft election, randomized election timeout, heartbeat, term handling, and voting safety | Real logs show election and replacement leader; tests cover stale terms, one vote per term, and candidate log freshness |
| R04 | Log replication and safe majority commitment | Demonstrate durable replication, log conflict repair, current-term commit rule, ordered application, and rejection of minority writes |
| R05 | Atomic assignment without double booking | Race two different requests for one available unit and two open incidents; exactly one assignment succeeds, and both incident/unit references agree |
| R06 | Retry-safe commands | Replay a request before and after failover/restart; return the original result without a second effect. Reuse of an ID with different contents is rejected |
| R07 | Durable recovery | Persist term, vote, and log before required acknowledgements; restart nodes using their existing data directories and verify committed state and request results recover |
| R08 | Fault tolerance | Test follower failure, leader failure, restart/catch-up, 2+1 partition, and loss/restoration of quorum |
| R09 | Per-node status | Each node exposes node ID, role, term, known leader, commit index, last applied/log index, local incident/unit state, and observed peer connectivity |
| R10 | Per-node event logging | Structured logs on every node show startup, elections, term/role changes, RPC outcomes, append/commit/apply, command outcomes, errors, and recovery |
| R11 | Performance evaluation | Reproducible workload and machine-readable results for latency, throughput, and failover time under healthy and failed-node conditions |
| R12 | Communication specification | Document message fields, responses, timeouts, retry rules, routing, error semantics, and configured VM addresses |

## Domain behaviour

Fleet: fixed 9-unit ambulance fleet across three base station zones (`HEL`, `TAM`, `TUR`), with three units per zone (`#1` and `#2` are `BLS`, `#3` is `ALS`).

Commands:
- `ASSIGN`: takes `request_id`, `incident_id`, `location` (zone), `priority` (`low` | `medium` | `high`), and optional `required_capability` (`BLS` | `ALS`) and `incident_type`. Deterministically selects the best available unit, creates the incident, and assigns the unit in one atomic step.
- `RELEASE`: takes `request_id` and `unit_id`. Resolves the unit's active incident, returns the unit to its base station zone, and updates its logical idle clock.
- `NOOP`: leader barrier entry with no state-machine effect.

Queries (`GET /state` and `GET /state?local=1`) return the fleet and incident records.

Dispatch rules inside the deterministic state machine:
- Capability matching: `high` priority or explicit `required_capability="ALS"` requires an `ALS` unit; `low`/`medium` priority without an `ALS` requirement may use either `ALS` or `BLS`.
- Ranking order: lowest zone-to-zone ETA (computed purely from fixed zone distances and speed), then `BLS` before `ALS` when the call does not need `ALS` (keeps scarce `ALS` units free for critical calls without delaying anyone), then longest idle time (smallest logical clock `idle_since`), then ascending `unit_id`.
- Unavailability: if no eligible unit is available, the command is rejected (`409`).

For the prototype, each incident has at most one active unit, and each unit has at most one active incident. Incidents follow ASSIGNED → RESOLVED; units follow AVAILABLE → BUSY → AVAILABLE. Reject unknown zones/priorities/capabilities/unit IDs, duplicate incident IDs, unavailable eligible units, and invalid release transitions.

Apply assignment validation and both state changes in one deterministic committed state-machine operation. An early leader check is only an optimization. Store request IDs, canonical command contents, and results as replicated state, including business rejections. All nodes must produce the same result when replaying the same log.

No successful mutation response before commitment and local application. A timeout means the result may be unknown; retry the same request ID. Diagnostic local reads may lag and must be labelled as such. Operational reads require a quorum-confirmed leader read barrier and application through that barrier.

## Protocol and storage design obligations

Specify RequestVote/Response and AppendEntries/Response, including terms, candidate/leader IDs, prior log index/term, entry index/term/command, leader commit index, and success/rejection fields. Keep nextIndex/matchIndex per follower, commitIndex, and lastApplied. Reject stale terms and reconcile conflicting uncommitted suffixes without overwriting committed entries.

Use independent durable storage per VM. Document restart reconstruction of committed state, deduplication records, and safe handling of partially written storage. A new leader must establish safe commitment/read authority before serving authoritative reads. A Raft library is acceptable only if permitted by the teacher; document which mechanisms it supplies and expose evidence of their operation. Language, transport, and library selection are still open decisions.

## Performance experiment

- Run 10, 50, and 100 assignment requests with sufficient distinct open incidents and available units; report concurrency and repeat count.
- Measure client elapsed time to committed response using a monotonic clock; report median and p95, successes, rejections, errors, and unknown outcomes separately.
- Measure successful assignments divided by measured elapsed wall time; exclude setup and keep workload definitions consistent.
- Measure time from controlled leader termination to the first successful new commit; also report timeout settings and trial variation.
- Repeat healthy, one-follower-down, and leader-failure workloads. Verify assignment invariants after each run.
- Optionally measure follower catch-up time and replication delay. Do not infer one-way delay by subtracting unsynchronized VM clocks.
- Record VM CPU/RAM, OS, network, software versions, persistence settings, payload size, and raw observations. Never present planned or simulated numbers as measurements.

## Large-scale design and report scope

Design a routing layer and one Raft group per region, each with an independent majority and a clearly owned incident/unit partition. Every vehicle has exactly one owning region; other regions request authorization through that owner and cannot independently mutate the vehicle.

Explain cross-region reservations, idempotent request IDs, failure/timeout handling, reconciliation, and ownership transfer fencing before allowing reassignment. Identify where cross-region incident and unit records can temporarily disagree and how reconciliation restores them. This is a design discussion, not a claim that independent groups provide global atomicity.

Discuss leader bottlenecks, WAN latency, quorum availability, routing/metadata failures, storage growth and snapshots, regional failure domains, and why more members in one Raft group do not provide write sharding. Implementing multiple regions, actual vehicle messaging, GPS, maps, and route optimization is outside the required prototype described in the supplied notes.

## Deliverables

- Design Plan: goals, large-scale and prototype diagrams, VM topology, state model, message formats, consensus, recovery, scalability, limitations, and justified technology choices.
- Demonstration: approximately five minutes, subject to original assignment confirmation. Show all three real VM identities, normal replication, competing assignments, leader failure, recovery, status, and actual event logs.
- Source Code: accessible Git repository, dependency versions, setup/configuration examples, three-VM instructions, tests, fault-injection procedure, and benchmark commands. Commit no secrets or real emergency data.
- Final Report: requirements-to-evidence matrix, design, implemented mechanisms and limitations, experimental method/results, large-scale design, AI usage disclosure, and team contributions.

## Implementation order

1. Confirm original assignment constraints and select language, Raft approach, and available VM platform.
2. Implement domain state machine and meaningful invariant/idempotency tests.
3. Integrate persistent consensus, peer transport, command/query APIs, and local status/logs.
4. Verify three-node concurrency, crash recovery, quorum loss, and partitions locally.
5. Deploy to three independent VMs and repeat the acceptance scenarios.
6. Collect benchmark data and prepare the four deliverables with real evidence.

Documentation preparation does not mark any implementation criterion complete.
