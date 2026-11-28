# Distributed Emergency Dispatch System

A distributed systems prototype in which regional dispatch centres share a replicated record of incidents and rescue units, including ambulances and fire trucks.

## Project status

Implemented in Python 3 (`asyncio` + `aiohttp`) through M9: messaging and structured JSON-lines logging (M1), Raft leader election (M2), log replication (M3), disk WAL persistence and recovery (M4), deterministic dispatch state machine with automatic unit selection (M5), the client HTTP API (M6), per-node status and event stream (M7), fault injection with demo scenarios A to E (M8), and cluster size scaling for 3, 4, and 5 nodes (M9). Automated fault testing (M10) and VM benchmarks (M11) are in progress.

See [REQUIREMENTS.md](REQUIREMENTS.md) for the complete requirement matrix, acceptance evidence, implementation order, performance experiments, and course deliverables.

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

## Running

Requires [uv](https://docs.astral.sh/uv/). Node addresses live in `config.json`; the `127.0.0.1` entries are for local testing and must be replaced by the real VM IPs.

```sh
uv sync
uv run pytest
uv run python -m deds.node --id helsinki   # repeat with tampere and turku, one per terminal or VM
```

Or launch a full local cluster in one command:

```sh
uv run python scripts/run_local_cluster.py
```

Each node writes JSON-lines events to `logs/<node>.jsonl` and persists its Raft state under `data/`.

For full **3-server VM deployment instructions** (`svm-11`, `svm-11-2`, `svm-11-3`), architecture details, SSH tunneling, and the failure/failover matrix, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

### Live Web Console & Cluster Gateway

Every `deds.node` serves the React + TypeScript + Vite **DEDS Web Console** (`frontend/`, built to `frontend/dist/` and served at `/` and `/assets/*`) and exposes `/cluster/*` aggregation/proxy endpoints on its configured HTTP port.

Build the frontend bundle once before launching the cluster (and for 3-VM deployments without Node.js on the VMs, build locally and copy `frontend/dist/` via `rsync`/`scp` — see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)):

```sh
cd frontend && npm ci && npm run build
```

- **Open in browser (production embedded serving)**: `http://127.0.0.1:8001/` (or `:8002/`, `:8003/` locally, or via the verified 3-port `melkki` SSH tunnel for the 3 course VMs — see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md); append `?api=<url>` to override the target gateway).
- **Header controls**: **`Demo Scenarios ▾`** runs live interactive Scenarios **A–E** (`Simulate`: `A · Race Condition`, `B · Crash Leader`, `D · Partition Leader (2+1)`; `Recover & Reset`: `C · Restart Crashed Nodes`, `E · Heal Partition`, `Global Reset`) with step-by-step toasts and a concurrency lock; **`Region`** (`All Regions` vs `Helsinki (HEL)` / `Tampere (TAM)` / `Turku (TUR)`) filters the top KPI cards (`9` total vs `3` per region) and tables.
- **Optional Vite dev mode**: `cd frontend && npm run dev` starts the Vite dev server on port `3000` with `/cluster/*` (and `/status`, `/events`, `/dispatch`, `/release`, `/state`, `/admin`) proxied to `http://127.0.0.1:8001`.
- **Cluster gateway endpoints** (always available, including during simulated crashes, via `ALWAYS_ON_PREFIXES` and a management session decoupled from Raft transport):
  - `GET /cluster/status` — aggregated cluster snapshot (`nodes`, `quorum_available`, `leaders`, `leader_id`, `max_term`, merged bidirectional `links`).
  - `GET /cluster/events?cursors=...` — chronologically merged event stream across reachable nodes.
  - `GET /cluster/state` — leader-confirmed state read.
  - `POST /cluster/dispatch` & `POST /cluster/release` — auto-routed to the leader (or a specified `target_node`), following `307` redirects server-side by default.
  - `POST /cluster/admin/{node_id}/{action}` (`crash`, `restart`, `link`, `delay`), plus cluster-wide `POST /cluster/admin/delay`, `/cluster/admin/heal`, and `/cluster/admin/reset` (heals links, resets delay to `0 ms`, restarts crashed nodes, and commits a Raft-replicated `RESET` via `POST /admin/reset_state` that clears incidents, old idempotency records, and resets all 9 units to `AVAILABLE`).

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the complete architecture, 3-VM `frontend/dist/` transfer workflow, verified `melkki` 3-port SSH tunnel command, and troubleshooting guide.

### Client API (M6)

Send requests to any node; followers answer `307` with the leader's URL (`curl -L` follows it).

```sh
curl -L -H 'Content-Type: application/json' localhost:8001/dispatch \
  -d '{"request_id":"r1","incident_id":"INC-1","location":"HEL","priority":"high","incident_type":"Cardiac arrest"}'
curl -L -H 'Content-Type: application/json' localhost:8001/release -d '{"request_id":"r2","unit_id":"HEL-AMB-3"}'
curl -L localhost:8001/state            # leader-confirmed read
curl localhost:8002/state?local=1       # this node's state, may lag
```

The fleet is fixed at 9 ambulances across 3 base station zones (`HEL`, `TAM`, `TUR`, 3 units per zone, `#3` is `ALS` and `#1`/`#2` are `BLS`). `POST /dispatch` automatically selects the best available unit inside the deterministic state machine: `high` priority (or optional `"required_capability": "ALS"`) requires an `ALS` unit, while `low`/`medium` can use `ALS` or `BLS`; eligible units are ranked by pure-math zone ETA, then `BLS` before `ALS` for calls that do not need `ALS`, then longest idle time (logical clock), then `unit_id`. If no eligible unit is available, the request is rejected (`409`). `POST /release` resolves the incident and returns the unit to its base zone. Status codes: `200` applied (includes chosen `unit_id`, `eta_minutes`, and `reason`), `409` rejected, `503` no leader known, `504` outcome unknown (retry with the same `request_id`), `400` malformed request. See `deds/api.py` and `deds/state.py`.

### Status and event stream (M7)

Every node reports its own state, so the console (or `curl`) can watch all three nodes at once. All responses carry CORS headers, so the browser console can call the nodes directly.

```sh
curl localhost:8001/status              # role, term, voted_for, leader_id, commit_index, last_applied,
                                        # last_log_index, election_timer, peer links, last 20 log entries,
                                        # units and incidents
curl "localhost:8001/events?since=0"    # recent events with a sequence number
curl "localhost:8001/events?since=42"   # only events newer than seq 42 (poll with the last_seq you got)
```

`election_timer` is the number of seconds before a follower starts an election (`null` on the leader). `peers` shows for each peer whether the link is blocked and how many seconds ago it last replied. The event buffer keeps the latest 200 events; per-message heartbeat events (`msg_sent`, `msg_received`, `reply_received`) are left out of the buffer but are still written to `logs/<node>.jsonl`. JSON field names use `snake_case`, like the client API. See `deds/status.py`.

### Fault injection (M8)

```sh
curl -X POST localhost:8001/admin/crash     # stop Raft, drop all peer messages and client requests
curl -X POST localhost:8001/admin/restart   # rebuild Raft and the state machine from disk and rejoin
curl -X POST localhost:8001/admin/link  -H 'Content-Type: application/json' -d '{"peer":"tampere","blocked":true}'
curl -X POST localhost:8001/admin/delay -H 'Content-Type: application/json' -d '{"ms":200}'
curl -L -X POST localhost:8001/admin/reset_state  # commit Raft RESET (clears incidents/requests, resets 9 units)
```

A crash is simulated inside the process: the HTTP server keeps running so `/status`, `/events` and `/admin/*` still answer, but everything in memory is discarded and a restart reloads term, vote and log from disk, then re-applies committed entries. Blocking a link on one node cuts it in both directions. While crashed, `/status` reports `"crashed": true` and still shows the last role, so check `crashed` first. See `deds/admin.py`.

### Demo scenarios

With the cluster running (`uv run python scripts/run_local_cluster.py`, or one node per VM), run:

```sh
uv run python scripts/demo_scenarios.py status   # table of all nodes
uv run python scripts/demo_scenarios.py all      # scenarios A to E, press Enter between them
uv run python scripts/demo_scenarios.py B        # or one scenario at a time
```

| Scenario | What happens | What to look for |
|---|---|---|
| A. Race | the Tampere and Turku ALS units are sent out first; then two dispatchers on different nodes send a high-priority Helsinki call at the same moment, so both need the same ambulance (`HEL-AMB-3`) | exactly one call gets `HEL-AMB-3`, the other is rejected, same fleet table on every node |
| B. Leader crash | `/admin/crash` on the leader | new leader with a higher term; dispatching continues |
| C. Restart | `/admin/restart` on the crashed node | it reloads from disk and catches up to the leader's commit index |
| D. Partition | the leader's links to both followers are blocked | majority side elects a new leader and commits; the old leader answers `504` |
| E. Heal | links restored | old leader steps down, its uncommitted entry is dropped, commit indexes match |

Add `--config config.vm.json` when the nodes run on the three VMs. `reset` releases all busy units.

### Cluster sizes: 3, 4, and 5 nodes (M9)

Majority quorum size (`(N // 2) + 1`) adapts automatically to the configured peer list:

| Nodes (`N`) | Quorum | Tolerated failures | Local config | VM config |
| --- | --- | --- | --- | --- |
| 3 | 2 | 1 | `config.local.json` | `config.vm.json` |
| 4 | 3 | 1 | `config.local.4.json` | `config.vm.4.json` |
| 5 | 3 | 2 | `config.local.5.json` | `config.vm.5.json` |

Run a 4-node or 5-node cluster locally:

```sh
uv run python scripts/run_local_cluster.py --config config.local.4.json
uv run python scripts/run_local_cluster.py --config config.local.5.json
uv run python scripts/demo_scenarios.py --config config.local.5.json status
```

On the three course VMs, `config.vm.4.json` adds `oulu` on `svm-11:8004`, and `config.vm.5.json` also adds `espoo` on `svm-11-2:8005`. Start each node with its matching config, for example:

```sh
uv run python -m deds.node --id oulu --config config.vm.5.json --data-dir data/oulu
```
