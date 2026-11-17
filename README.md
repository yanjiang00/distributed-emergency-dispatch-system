# Distributed Emergency Dispatch System

A distributed systems prototype in which regional dispatch centres share a replicated record of incidents and rescue units, including ambulances and fire trucks.

## Project status

Repository initialized with the project specification. The prototype is not implemented yet. Programming language, Raft library, and VM platform remain to be selected.

See [REQUIREMENTS.md](REQUIREMENTS.md) for the complete requirement matrix, acceptance evidence, implementation order, performance experiments, and course deliverables derived from the supplied notes.

## Objective

Demonstrate shared state, consistency, consensus, and fault tolerance across three separate virtual machines. Each VM hosts one dispatch node and communicates with the other two.

## Planned behaviour

- Record incidents and rescue units in a replicated state machine.
- Use Raft-style leader election and log replication to order all state changes.
- Validate and apply unit assignments atomically, preventing one unit from holding two active assignments.
- Acknowledge a successful write only after durable majority commitment.
- Elect a replacement leader after a node crashes and recover committed state when the node restarts.
- Reject writes when no majority is available; a single surviving node cannot safely accept assignments.

## Consistency and durability scope

The three-node cluster tolerates one unavailable node while continuing to commit writes. The intended no-data-loss guarantee covers acknowledged, committed writes during a single-node failure, assuming durable storage remains intact. Uncommitted requests may require a retry. Request IDs and deduplication must make retries safe.

All assignment checks must run against committed state inside the replicated state machine. A UI-only availability check is insufficient. Reads used to make dispatch decisions must use a leader-confirmed consistency mechanism.

## Demonstration and acceptance criteria

1. Run three nodes on three VMs and observe a single elected leader.
2. Create an incident and a rescue unit; verify convergence across all nodes.
3. Submit concurrent assignments for the same unit to different incidents; exactly one succeeds.
4. Stop the leader; verify a replacement is elected and committed records remain available.
5. Restart the failed node; verify its state catches up.
6. Isolate a minority node; verify it cannot commit assignments while the majority continues.
7. Remove the majority; verify writes fail safely until quorum returns.
8. Retry an interrupted request with the same request ID; verify no duplicate effect.

## Report outline

1. Problem definition and requirements
2. Three-VM architecture and communication
3. Domain model and assignment invariants
4. Leader election, log replication, and persistence
5. Consistency and failure semantics
6. Experiments, observed results, and limitations
7. Scalability: one Raft group per region

Regional Raft groups can distribute load, but assignments across regions require explicit ownership and a coordination protocol. Independent groups alone do not prevent cross-region double assignment.

## Intended use

Academic prototype and simulation using synthetic data. Operational emergency dispatch is outside the project scope.

## Running (M1: messaging and logging)

Requires [uv](https://docs.astral.sh/uv/). Node addresses live in `config.json`; the `127.0.0.1` entries are for local testing and must be replaced by the real VM IPs.

```sh
uv sync
uv run pytest
uv run python -m deds.node --id helsinki   # repeat with tampere and turku, one per terminal or VM
```

Each node sends `Hello` to both peers every 2 seconds and writes JSON-lines events to `logs/<node>.jsonl`.
