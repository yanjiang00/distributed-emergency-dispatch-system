# DEDS Deployment & Architecture Guide

This guide covers the **Distributed Emergency Dispatch System (DEDS)** runtime architecture, failure/failover behavior, local multi-process execution (3, 4, and 5 nodes), and step-by-step deployment across the three course virtual machines (`svm-11`, `svm-11-2`, `svm-11-3`).

---

## 1. Architecture Overview & 3-Server Data Collection Design

### Pattern: Every-Node Embedded UI + Server-Side Cluster Aggregator/Proxy + Frontend Peer Failover

Every `deds.node` process runs an `aiohttp` HTTP server that bundles three responsibilities on a single TCP port (`>1024`):

1. **Raft Consensus & Client API** (`deds/raft.py`, `deds/messaging.py`, `deds/api.py`) — peer RPC (`POST /message`) and client commands (`POST /dispatch`, `POST /release`, `GET /state`).
2. **Per-Node Observability & Fault Injection** (`deds/status.py`, `deds/admin.py`) — `GET /status`, `GET /events`, and `POST /admin/{crash,restart,link,delay,reset_state}`.
3. **Embedded Web Console & Cluster Gateway** (`frontend/` built to `frontend/dist/`, `deds/cluster.py`) — serves the React + TypeScript + Vite single-page UI (`GET /`, `GET /assets/*`, plus legacy `GET /static/{path}`) and exposes `/cluster/*` aggregation/proxy endpoints on **every node**.

Because every node embeds both the built static UI and the `/cluster/*` gateway, there is **no separate web server, reverse proxy, or single-point-of-failure coordinator process**. You can open the console on any node (`:8001`, `:8002`, or `:8003`) locally or on the 3 VMs.

```mermaid
flowchart LR
    Browser["Browser Web Console<br/>(GET /, /assets/*)<br/>Auto-failover across cached peer URLs"]

    subgraph VM1["svm-11.cs.helsinki.fi (helsinki :8001)"]
        N1_GW["/cluster/* Gateway<br/>(Mgmt ClientSession, 0.8s timeout)"]
        N1_CORE["Raft + StateMachine + WAL<br/>(Transport: delay / link-block / crash)"]
    end

    subgraph VM2["svm-11-2.cs.helsinki.fi (tampere :8002)"]
        N2_GW["/cluster/* Gateway<br/>(Mgmt ClientSession, 0.8s timeout)"]
        N2_CORE["Raft + StateMachine + WAL<br/>(Transport: delay / link-block / crash)"]
    end

    subgraph VM3["svm-11-3.cs.helsinki.fi (turku :8003)"]
        N3_GW["/cluster/* Gateway<br/>(Mgmt ClientSession, 0.8s timeout)"]
        N3_CORE["Raft + StateMachine + WAL<br/>(Transport: delay / link-block / crash)"]
    end

    Browser -- "HTTP polling (400ms) & writes<br/>GET /cluster/status, /cluster/events<br/>POST /cluster/dispatch, /cluster/admin/*" --> N1_GW
    Browser -. "Automatic failover if VM1 unreachable<br/>(direct/VPN) or ?api= override" .-> N2_GW

    N1_GW -- "Mgmt HTTP fan-out (ALWAYS_ON)<br/>GET /status, /events | POST /admin/*" --> N2_CORE
    N1_GW -- "Mgmt HTTP fan-out (ALWAYS_ON)<br/>GET /status, /events | POST /admin/*" --> N3_CORE

    N1_CORE <== "Raft Peer RPC (POST /message)<br/>Subject to delay_ms, blocked_peers, crashed" ==> N2_CORE
    N2_CORE <== "Raft Peer RPC (POST /message)<br/>Subject to delay_ms, blocked_peers, crashed" ==> N3_CORE
    N1_CORE <== "Raft Peer RPC (POST /message)<br/>Subject to delay_ms, blocked_peers, crashed" ==> N3_CORE
```

### Cluster Gateway Endpoints (`/cluster/*`)

| Endpoint | Behavior |
|---|---|
| `GET /`, `GET /assets/{path}` & `GET /static/{path}` | Serves the built React + TypeScript + Vite Web Console (`frontend/dist/index.html` and bundled `/assets/*`, keeping `/static/{path}` for backward compatibility). Always available even during simulated crashes; returns `503` with build instructions if `frontend/dist/index.html` is missing. |
| `GET /cluster/status` | Reads local state in-memory and concurrently fans out `GET /status` to all configured peers (`0.8s` timeout). Returns `{ observed_by, cluster_size, quorum_size, heartbeat_ms, reachable_count, active_count, quorum_available, leaders, leader_id, max_term, nodes, links }` with deterministically ordered nodes and symmetrically merged bidirectional `links`. |
| `GET /cluster/events?cursors=...` | Fans out `GET /events?since=N` to all reachable peers and merges events chronologically by `(ts, node, seq)`. |
| `GET /cluster/state` | Proxies `GET /state` to the current leader (following `307` redirects) and returns `handled_by`. |
| `POST /cluster/dispatch` & `POST /cluster/release` | Routes to `target_node` (if specified) or automatically to the leader; follows `307` up to 2 hops when `follow_redirects` is `true` (default). Preserves upstream status codes (`200`, `409`, `503`, `504`, `400`) and annotates `{ target_node, handled_by, redirected_from }`. |
| `POST /cluster/admin/{node_id}/{action}` | Executes locally or proxies `/admin/{crash,restart,link,delay}` to the target node (`502` JSON if the peer process is unreachable). |
| `POST /cluster/admin/delay` | Broadcasts `{"ms": <int>}` delay to all reachable nodes. |
| `POST /cluster/admin/heal` | Unblocks all blocked peer links across all reachable nodes. |
| `POST /cluster/admin/reset` | Raft-consistent **Global Reset**: heals all blocked links, resets delay to `0 ms`, restarts crashed reachable nodes, waits for an active leader (up to `4.0s`), commits a Raft-replicated `RESET` log entry via `POST /admin/reset_state` (clearing `incidents` / Request Queue, old `requests` idempotency records, and resetting all 9 units to `AVAILABLE` at `base_zone`), and waits briefly (`~1.0s`) for active peers to apply `reset_index`. Returns `{ ok, restarted, healed, delay_reset, released, cleared_incidents, reset_index, errors }`. |

### Why a Decoupled Management HTTP Client Matters

Raft peer communication (`deds/messaging.py`) is intentionally subject to fault injection:
- `POST /admin/delay` adds artificial sleep (`delay_ms`) to Raft RPCs.
- `POST /admin/link` cuts `POST /message` traffic in both directions (`503`).
- `POST /admin/crash` causes `POST /message` and client endpoints (`/dispatch`, `/release`, `/state`) to return `503`.

To keep observability intact during experiments, `deds/cluster.py` uses a **separate management `aiohttp.ClientSession`** (`0.8s` peer read timeout, `5.0s` write/admin timeout), while `deds/admin.py` exempts `/` and `ALWAYS_ON_PREFIXES` (`("/status", "/events", "/admin/", "/cluster/", "/static/", "/assets/")`) from crash rejection (`503`). As a result:
1. Simulated crashes, link partitions, and `500 ms` Raft delays **never** block or blind the Web Console — even a simulated-crashed node can still serve `GET /` and `GET /assets/*` on page reload.
2. Dead VMs (`kill -9` or host down) fail fast (`reachable: false`) within `~0.8s` instead of stalling the UI polling loop.
3. A single SSH tunnel to one VM can observe and control all three VMs without requiring direct browser access to the other two hosts.

---

## 2. Failure & Failover Matrix

| Scenario | Consensus & Cluster State | `/cluster/status` & Observability | Browser & Client Behavior |
|---|---|---|---|
| **(a) Simulated Leader Crash**<br/>(`POST /admin/crash` or clicking a node circle in **Cluster Status** / Scenario B) | Crashed leader stops Raft tasks and rejects `/message`, `/dispatch`, `/release`, `/state` with `503`. Remaining majority (`2/3` or `3/5`) elects a new leader at `term + 1` after election timeout (`1.5–3.0s`). | Entry node's HTTP server stays up (even if the browser is connected to the crashed leader itself). `/cluster/status` shows `crashed: true` on the crashed node, `quorum_available: true`, and the new `leader_id`. | UI keeps polling normally, marks the node crashed in the Cluster Status SVG & Server table, and `/cluster/dispatch` routes new writes to the new leader. Clicking the crashed server circle again restarts it via `/cluster/admin/{id}/restart`, reloading WAL/metadata from disk (`data/<id>/`) so it catches up. |
| **(b1) Real Leader Process/VM Crash — Direct / Follower Access**<br/>(`kill -9` or VM down while browser is on a follower or direct campus/VPN network) | Surviving majority elects a new leader at a higher term. Committed writes remain intact on disk; uncommitted entries on the dead leader are dropped if not replicated to a majority. | If connected to a **follower**, `/cluster/status` marks the dead leader `reachable: false` within `~0.8s` and shows the newly elected leader. | **If connected to the dead leader directly (campus/VPN)**: after 2 consecutive polling failures, the browser automatically probes cached peer URLs (`nodes[].url`), fails over `activeOrigin` via CORS, and shows a failover toast. Writes route to the new leader. |
| **(b2) Real Leader Process/VM Crash — Single SSH Tunnel**<br/>(`kill -9` on `svm-11` while browser uses `ssh -L 8001:localhost:8001 ...`) | Same Raft failover: `tampere` (`svm-11-2`) and `turku` (`svm-11-3`) elect a new leader and stay operational. | The forwarded port `localhost:8001` stops responding, and the browser cannot reach `svm-11-2:8002` or `svm-11-3:8003` directly without a tunnel or VPN. | After consecutive polling failures, the Web Console detects all cached peers are unreachable from the browser and renders a **3-server peer failover banner** showing the alternative peer URLs and SSH tunnel command (`ssh -N -L 8002:localhost:8002 <user>@svm-11-2.cs.helsinki.fi`, then open `http://localhost:8002/`). Note: restarting a killed OS process requires SSHing into the VM. |
| **(c) `2+1` Network Partition**<br/>(Simulated via `Cut`/`Heal` scissors in **Cluster Status**, `/admin/link`, or Scenario D; or real network split) | Majority side (`2/3`) elects a new leader and commits writes. The isolated minority leader cannot gather a majority of ACKs. | **Simulated**: management HTTP plane still reaches all 3 nodes; `links` shows red cut edges, `leaders` reports both the stale-term isolated leader and the new majority leader, and `leader_id` becomes `null` while split-brain persists. **Real split**: nodes on the far side report `reachable: false`. | Auto-routed writes (`target_node` unset) select the highest-term leader with fewest blocked peers (majority side) and commit (`200`). Writes sent directly to the isolated minority leader (`target_node=<old_leader>`) time out after `2.0s` with **`504`** (toast with one-click retry using the same `request_id`). Clicking `Heal` scissors, **`Heal Links`**, or running Scenario E forces the old leader to step down and truncate any uncommitted entry. |
| **(d) Quorum Loss**<br/>(`2/3` nodes down, or `3/4` / `3/5` nodes down) | No node can win an election (`votes < majority`). Any existing leader cannot commit new entries. | Surviving node reports `quorum_available: false` (`active_count < quorum_size`), `leader_id: null` (or an isolated leader unable to commit). | **Cluster Status** pill reflects quorum loss / degraded state (`quorum_available: false`). `POST /dispatch` and `POST /release` safely fail with `503` (no leader) or `504` (commit timeout) — zero unconfirmed writes succeed. Consensus resumes automatically once a majority returns. |

---

## 3. Local Deployment Guide (3, 4, and 5 Nodes)

### Prerequisites
- Python **`>= 3.9`**
- [`uv`](https://docs.astral.sh/uv/) (manages the virtual environment and `aiohttp>=3.9`)
- **Node.js + npm** (required to build `frontend/dist/` or run optional Vite dev mode; Python nodes themselves only require Python `>= 3.9` and `aiohttp`)

Install backend dependencies, build the frontend UI bundle, and run the test suite first:

```sh
uv sync
cd frontend && npm ci && npm run build && cd ..
uv run pytest
```

> [!NOTE]
> `npm run build` outputs the production bundle to `frontend/dist/` (`frontend/dist/index.html` and `frontend/dist/assets/*`), which every `deds.node` serves directly at `/` and `/assets/*`. If `frontend/dist/index.html` has not been built yet, `GET /` returns `503` with a build reminder.

### Starting a Local Cluster

`scripts/run_local_cluster.py` spawns all configured nodes on `127.0.0.1` and prints their Web Console URLs:

```sh
# 3 nodes (quorum 2, tolerates 1 failure) — config.local.json (ports 8001–8003)
uv run python scripts/run_local_cluster.py

# 4 nodes (quorum 3, tolerates 1 failure) — config.local.4.json (ports 8001–8004)
uv run python scripts/run_local_cluster.py --config config.local.4.json

# 5 nodes (quorum 3, tolerates 2 failures) — config.local.5.json (ports 8001–8005)
uv run python scripts/run_local_cluster.py --config config.local.5.json
```

Press `Ctrl+C` in that terminal to stop all nodes cleanly.

### Accessing the Web Console

#### Production Embedded Serving (Recommended)

Open any node's URL in your browser (served directly from `frontend/dist/` by `deds.node`):
- `http://127.0.0.1:8001/` (`helsinki`)
- `http://127.0.0.1:8002/` (`tampere`)
- `http://127.0.0.1:8003/` (`turku`)
- (plus `:8004/` for `oulu` in 4/5-node mode, and `:8005/` for `espoo` in 5-node mode)

To load the HTML/assets from one node while explicitly targeting a different API gateway, append `?api=`:

```text
http://127.0.0.1:8001/?api=http://127.0.0.1:8002
```

#### Optional Developer Workflow: Local Vite Dev Mode

When actively iterating on `frontend/`, keep the local cluster running (so node 1 is listening on `127.0.0.1:8001`) and start the Vite dev server in a separate terminal:

```sh
cd frontend
npm run dev
```

Vite serves the UI with hot reload on `http://localhost:3000/` and proxies `/cluster/*` (along with `/status`, `/events`, `/dispatch`, `/release`, `/state`, and `/admin`) to `http://127.0.0.1:8001`. For normal demos and VM deployments, use the built `frontend/dist/` served directly by `deds.node`.

### Running Demo Scenarios & Global Reset

In the Web Console header, the **`Demo Scenarios ▾`** dropdown provides one-click live orchestration for Scenarios **A–E** and **`Global Reset`** with a concurrency lock (`Running <X>…` / `Resetting…`) and live step-by-step progress & summary toasts:
- **Simulate**:
  - `A · Race Condition` — occupies `TAM` and `TUR` ALS units, then races two concurrent `HEL` high-priority dispatches across Leader + Follower (`1×200` + `1×409`).
  - `B · Crash Leader` — crashes the active Leader, waits for a replacement Leader election (`term + 1`), and commits a live failover dispatch.
  - `D · Partition Leader (2+1)` — isolates the current Leader, commits a dispatch on the majority side (`200`), and confirms an isolated minority write times out (`504`).
- **Recover & Reset**:
  - `C · Restart Crashed Nodes` — restarts crashed nodes and waits for WAL catch-up to the Leader's `commit_index`.
  - `E · Heal Partition` — restores blocked links, forces the stale Leader to step down, and verifies all nodes converge on a single `commit_index`.
  - `Global Reset` — invokes `POST /cluster/admin/reset` (shared with Section 2's `Reset Cluster` button), clears the UI Request Queue and displayed Technical Event Log, and resets incident numbering back to `INC-001`.

You can also trigger fault injections directly via **Cluster Status** node circles and `Cut`/`Heal` edge scissors, or drive Scenarios **A–E** from the CLI in a second terminal:

```sh
uv run python scripts/demo_scenarios.py status
uv run python scripts/demo_scenarios.py all      # runs A..E interactively
uv run python scripts/demo_scenarios.py B        # run a single scenario (A, B, C, D, or E)
uv run python scripts/demo_scenarios.py reset    # release all busy units
```

For 4- or 5-node local clusters, pass `--config config.local.4.json` or `--config config.local.5.json` to `demo_scenarios.py`.

**Raft-replicated `Global Reset` vs. hard disk wipe**:
- **Web Console `Global Reset` / `Reset Cluster`** (`POST /cluster/admin/reset` -> `POST /admin/reset_state`): heals all links, resets artificial delay to `0 ms`, restarts crashed reachable nodes, and commits a Raft-replicated `RESET` command (`{"type": "RESET", "request_id": ...}`). Deterministically across all nodes, this clears the Request Queue (`incidents`), clears prior `requests` idempotency records, and resets all 9 units to `AVAILABLE` at `base_zone` (`idle_since: 0`). Because `RESET` is committed to the Raft WAL, the reset state **survives WAL replay on node restart** (`POST /admin/restart` or process restart).
- **Optional hard disk wipe** (only when all nodes are stopped) to reset Raft `term` and `commit_index` back to `0` and clear `logs/<id>.jsonl`:
  ```sh
  rm -rf data/* logs/*
  ```

---

## 4. Real 3-Server VM Deployment Guide (Step-by-Step)

The course VMs (`svm-11.cs.helsinki.fi`, `svm-11-2.cs.helsinki.fi`, `svm-11-3.cs.helsinki.fi`) provide **no root access** and **no Docker**, and require unprivileged ports **`> 1024`**.

### Verified 3-VM Inventory & `melkki` Jump-Host Workflow

Live 3-VM deployment was verified over **eduVPN + `melkki` jump host** (`ssh -J melkki`, or `~/.ssh/config` host aliases `svm1`–`svm3` proxied via `melkki`):

| Node ID | Hostname (`config.vm.json`) | Verified IP & Port | SSH Alias | Verified VM Environment |
|---|---|---|---|---|
| `helsinki` | `svm-11.cs.helsinki.fi` | `128.214.11.91:8001` | `svm1` | Independent local `ext4` disk, Python `3.10` + `.venv` `aiohttp`, prebuilt `frontend/dist/` |
| `tampere` | `svm-11-2.cs.helsinki.fi` | `128.214.9.25:8002` | `svm2` | Independent local `ext4` disk, Python `3.10` + `.venv` `aiohttp`, prebuilt `frontend/dist/` |
| `turku` | `svm-11-3.cs.helsinki.fi` | `128.214.9.26:8003` | `svm3` | Independent local `ext4` disk, Python `3.10` + `.venv` `aiohttp`, prebuilt `frontend/dist/` |

Configured VM mappings:

| Config File | Nodes (`N`) | Quorum | Host & Port Assignments |
|---|---|---|---|
| `config.vm.json` | 3 | 2 | `helsinki` -> `svm-11.cs.helsinki.fi:8001`<br/>`tampere` -> `svm-11-2.cs.helsinki.fi:8002`<br/>`turku` -> `svm-11-3.cs.helsinki.fi:8003` |
| `config.vm.4.json` | 4 | 3 | Same 3 + `oulu` -> `svm-11.cs.helsinki.fi:8004` |
| `config.vm.5.json` | 5 | 3 | Same 4 + `espoo` -> `svm-11-2.cs.helsinki.fi:8005` |

### Step 1: Environment Setup & Prebuilt `frontend/dist/` Deployment

Repeat Python environment setup on **`svm-11`** (`svm1`), **`svm-11-2`** (`svm2`), and **`svm-11-3`** (`svm3`) — each VM has an independent local `ext4` filesystem:

```sh
# 1. Connect via melkki jump host (or configured aliases svm1 / svm2 / svm3)
ssh -J melkki <user>@svm-11.cs.helsinki.fi

# 2. Check Python version (must be >= 3.9; verified on Python 3.10)
python3 --version

# 3. Clone or update the repository (or rsync from your laptop via melkki)
git clone <your-repo-url> distributed-emergency-dispatch-system
cd distributed-emergency-dispatch-system

# 4. Install Python dependencies (uv or .venv)
uv sync
```

> [!TIP]
> **Zero Node.js required on the VMs**: The course VMs (`svm-11*`) only require Python `>= 3.9` + `aiohttp` (verified with Python `3.10` + `.venv` `aiohttp`) and need **no Node.js**. Build `frontend/dist/` **once on your laptop** and copy it to all 3 VMs via `melkki` (or `svm1`/`svm2`/`svm3`):
> ```sh
> # On your laptop:
> cd frontend && npm ci && npm run build && cd ..
>
> # Copy built static bundle to each VM via melkki jump host:
> scp -r -J melkki frontend/dist <user>@svm-11.cs.helsinki.fi:~/distributed-emergency-dispatch-system/frontend/
> scp -r -J melkki frontend/dist <user>@svm-11-2.cs.helsinki.fi:~/distributed-emergency-dispatch-system/frontend/
> scp -r -J melkki frontend/dist <user>@svm-11-3.cs.helsinki.fi:~/distributed-emergency-dispatch-system/frontend/
> # Or with rsync over SSH aliases:
> # for h in svm1 svm2 svm3; do rsync -avz frontend/dist/ "$h":~/distributed-emergency-dispatch-system/frontend/dist/; done
> ```
> If Node.js *is* installed on a VM, you can alternatively run `cd frontend && npm ci && npm run build` directly there.

> [!NOTE]
> If `uv` is not installed on a VM and cannot be installed via `curl -LsSf https://astral.sh/uv/install.sh | sh`, create a standard virtual environment instead:
> ```sh
> python3 -m venv .venv
> .venv/bin/pip install "aiohttp>=3.9"
> ```
> Then replace `uv run python` with `.venv/bin/python` in the startup commands below.

Verify peer connectivity between VMs on ports `8001`–`8003` (and `8004`/`8005` if used) after starting the nodes, or ensure no other process is bound to those ports:

```sh
ss -tlnp | grep -E '8001|8002|8003|8004|8005' || true
```

### Step 2: Start Nodes on Each VM

#### Standard 3-Node Cluster (`config.vm.json`)

- **On `svm-11.cs.helsinki.fi`**:
  ```sh
  uv run python -m deds.node --id helsinki --config config.vm.json --data-dir data/helsinki
  ```
- **On `svm-11-2.cs.helsinki.fi`**:
  ```sh
  uv run python -m deds.node --id tampere --config config.vm.json --data-dir data/tampere
  ```
- **On `svm-11-3.cs.helsinki.fi`**:
  ```sh
  uv run python -m deds.node --id turku --config config.vm.json --data-dir data/turku
  ```

#### Multi-Node Variants (`config.vm.4.json` / `config.vm.5.json`)

Every node in the cluster must be started with the **same** config file so `total_nodes` and peer URLs match:

- **4 nodes (`config.vm.4.json`)**: start `helsinki`, `tampere`, and `turku` on their respective VMs with `--config config.vm.4.json`, plus a second process on **`svm-11.cs.helsinki.fi`**:
  ```sh
  uv run python -m deds.node --id oulu --config config.vm.4.json --data-dir data/oulu
  ```
- **5 nodes (`config.vm.5.json`)**: start `helsinki`, `tampere`, `turku`, and `oulu` with `--config config.vm.5.json`, plus a second process on **`svm-11-2.cs.helsinki.fi`**:
  ```sh
  uv run python -m deds.node --id espoo --config config.vm.5.json --data-dir data/espoo
  ```

#### Running in the Background

Use `tmux` (recommended for live demos so you can view stderr or `kill -9` cleanly) or `nohup`:

```sh
# Option 1: tmux session
tmux new -s deds-helsinki
uv run python -m deds.node --id helsinki --config config.vm.json --data-dir data/helsinki
# Detach with Ctrl+b, then d

# Option 2: nohup background process
mkdir -p logs
nohup uv run python -m deds.node --id helsinki --config config.vm.json --data-dir data/helsinki > logs/helsinki.stdout.log 2>&1 &
```

#### Persistence & Log Locations

Each node stores durable state and structured logs relative to the working directory:
- **Raft metadata**: `data/<id>/<id>_meta.json` (`current_term`, `voted_for` — fsynced atomic replace).
- **Raft WAL**: `data/<id>/<id>_wal.jsonl` (append-only JSON lines with fsync).
- **Structured event log**: `logs/<id>.jsonl` (JSON lines including elections, state transitions, and per-RPC heartbeat logs).

> [!IMPORTANT]
> If all three VMs mount the **same shared NFS home directory**, passing `--data-dir data/<id>` (per-node subdirectory) is essential so nodes do not collide, and `logs/<id>.jsonl` is already named per node ID.

### Step 3: Access the Web Console from Your Laptop

#### Option A: Verified 3-Port Jump-Host SSH Tunnel via `melkki` (Recommended)

> [!IMPORTANT]
> **Verified firewall behavior**: Direct browser/HTTP traffic from a laptop on **eduVPN** to `svm-11*.cs.helsinki.fi:8001–8003` is **blocked by firewall** (`curl: (7) Couldn't connect to server`), whereas SSH via `melkki` reaches all three VMs on the internal campus network.

Start a single persistent **3-port SSH tunnel** through `melkki` in a dedicated terminal on your laptop:

```sh
ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -N -L 8001:svm-11.cs.helsinki.fi:8001 -L 8002:svm-11-2.cs.helsinki.fi:8002 -L 8003:svm-11-3.cs.helsinki.fi:8003 melkki
```

Then open any node directly in your browser:
- `http://127.0.0.1:8001/` — connects directly to **`helsinki`** (`svm-11.cs.helsinki.fi:8001`)
- `http://127.0.0.1:8002/` — connects directly to **`tampere`** (`svm-11-2.cs.helsinki.fi:8002`)
- `http://127.0.0.1:8003/` — connects directly to **`turku`** (`svm-11-3.cs.helsinki.fi:8003`)

Each URL connects directly to the corresponding real VM's HTTP server while its `/cluster/*` gateway aggregates all 3 VMs over the internal campus network. If you take down `svm-11` (`kill -9`) during a real-VM failure test, you can immediately switch browser tabs to `http://127.0.0.1:8002/` or `http://127.0.0.1:8003/` without restarting your tunnel.

#### Option B: Direct HTTP Access (If Unblocked on Internal Campus Network)

If your browser is on a campus host where `svm-11*.cs.helsinki.fi:8001–8003` is not firewalled, you can open `http://svm-11.cs.helsinki.fi:8001/`, `http://svm-11-2.cs.helsinki.fi:8002/`, or `http://svm-11-3.cs.helsinki.fi:8003/` directly (with automatic browser peer failover via CORS, or `?api=http://svm-11-2.cs.helsinki.fi:8002`).

---

## 5. Verification Checklist & Troubleshooting

### End-to-End Verification Checklist

1. **Cluster health via `curl`** (run on `svm-11` or via SSH tunnel):
   ```sh
   curl -s http://localhost:8001/cluster/status | python3 -m json.tool
   ```
   Confirm:
   - `"quorum_available": true`
   - `"reachable_count": 3` (or `4`/`5`)
   - `"leaders"` has length `1` and `"leader_id"` is non-null.

2. **Web Console visual & interactive walkthrough**:
   Open `http://127.0.0.1:8001/` (via the 3-port `melkki` tunnel, or `:8002/` / `:8003/`, optionally with `?api=<url>`) and verify the 4-section **Distributed Ambulance Dispatch System** console:
   - **Header Controls**: **`Demo Scenarios ▾`** dropdown (Simulate: `A · Race Condition`, `B · Crash Leader`, `D · Partition Leader (2+1)`; Recover & Reset: `C · Restart Crashed Nodes`, `E · Heal Partition`, `Global Reset`) and **`Region`** dropdown (`All Regions` vs `Helsinki (HEL)` / `Tampere (TAM)` / `Turku (TUR)` — filters the top KPI cards from `9` total units down to `3` per individual region, along with Request Queue and Fleet Management rows).
   - **Section 1 — Dispatcher Operations Console**: 4 KPI cards (`Total Ambulances`, `Available`, `Assigned / En Route`, `Active Requests`) and the Request Queue (`All`, `Pending`, `In Progress`, `Completed` tabs, search, `+ New Dispatch` modal with `location`, `priority`, `required_capability`, `incident_type`, and optional `target_node` selector for testing follower `307` redirects, plus `Update`/`View` actions).
   - **Section 2 — Cluster Status & Technical Event Log**:
     - **Cluster Status**: Live SVG topology (`helsinki`, `tampere`, `turku`, or 4/5-node layout) with radial election countdown rings, leader indicator, animated heartbeat/reply/vote pulses, `Current Term` & `Commit Index`, Server/Region table, click-to-crash/restart on server circles, midpoint `Cut`/`Heal` scissor buttons on edges, and `Heal Links` / `Reset Cluster` controls.
     - **Technical Event Log**: Live chronological event stream from `/cluster/events?cursors=...`.
   - **Section 3 — Ambulance Fleet Management**: All 9 live Raft units (`HEL-AMB-1..3`, `TAM-AMB-1..3`, `TUR-AMB-1..3` with `BLS`/`ALS` capabilities), station/status filters, `+ Dispatch Ambulance`, and `Manage` actions.
   - **Section 4 — Shared Record: Rescue Units & Latest Requests**: Live unit cards (`Back` releases an assigned unit via `/cluster/release`; clicking an `Available` card opens dispatch prefilled for that zone) alongside `Latest Requests`.

3. **Scenarios A–E & Global Reset walkthrough** (Header **`Demo Scenarios ▾`** dropdown, Cluster Status controls, or CLI):
   ```sh
   uv run python scripts/demo_scenarios.py --config config.vm.json all
   ```
   - **A (Race)**: Two concurrent `HEL` `high` dispatches — exactly one commits `HEL-AMB-3`, the other returns `409`.
   - **B (Leader crash)**: Click the leader circle in **Cluster Status** (or run Scenario B); crashed leader stops, new leader is elected at higher term, and `+ New Dispatch` commits.
   - **C (Restart)**: Click the crashed server circle again (or run Scenario C); node restarts from WAL and catches up to `commit_index`.
   - **D (Partition)**: Click `Cut` scissors on the leader's links (or run Scenario D); edges show cut state, majority elects a new leader, and targeting the isolated leader returns `504` (with one-click retry using the same `request_id`).
   - **E (Heal)**: Click `Heal` scissors or **`Heal Links`** (or run Scenario E); old leader steps down, uncommitted entry is removed, and all commit indexes match.
   - **Global Reset**: Click **`Global Reset`** in `Demo Scenarios ▾` (or **`Reset Cluster`** in Section 2); heals links, resets delay to `0 ms`, restarts crashed nodes, commits a Raft `RESET` entry via `POST /admin/reset_state`, clears the Request Queue and Technical Event Log, and resets all 9 units to `AVAILABLE` across all nodes (surviving WAL replay on restart).

4. **Real process crash & WAL durability check**:
   - Dispatch an incident via `+ New Dispatch` and note `commit_index` and assigned unit.
   - On the leader VM, kill the process (`kill -9 <pid>` or `Ctrl+C`).
   - Verify on the console (via automatic peer failover, surviving node URL, or re-tunneling from the failover banner) that a new leader is elected and dispatches still work.
   - Restart the killed node with the **exact same `--data-dir`**:
     ```sh
     uv run python -m deds.node --id <node_id> --config config.vm.json --data-dir data/<node_id>
     ```
   - Verify it recovers its `term`/`voted_for`/`wal` from `data/<node_id>/` and catches up to the current `commit_index`, Ambulance Fleet Management table, and Shared Record: Rescue Units cards.

### Clean Stop & Cleanup

Stop each node cleanly (`Ctrl+C` in foreground/`tmux`, or `pkill -f "deds\.node"` on each VM) and verify zero running `deds.node` processes remain:

```sh
# On a single VM:
pkill -f "deds\.node" || true
pgrep -af "deds\.node" || echo STOPPED

# Across all 3 VMs from your laptop (via svm1/svm2/svm3 or ssh -J melkki):
for h in svm1 svm2 svm3; do
  echo "=== $h ==="
  ssh -o BatchMode=yes -o ConnectTimeout=8 "$h" 'pkill -f "deds\.node" || true; sleep 0.3; pgrep -af "deds\.node" || echo STOPPED'
done
```

For a clean state reset while keeping Raft nodes running, use **Global Reset** in the UI (`POST /cluster/admin/reset` -> Raft `RESET`). To wipe persisted Raft WALs (`term`/`commit_index` back to `0`) and event logs before a completely fresh test run (only while nodes are stopped):

```sh
rm -rf data/* logs/*
```

### Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| `GET /` returns `503` mentioning `frontend/dist` | The React/Vite production bundle has not been built (or was not copied to the VM). | Build on your laptop (`cd frontend && npm ci && npm run build`) and copy `frontend/dist/` to `<repo>/frontend/` on each VM via `scp -r` or `rsync`. |
| `OSError: [Errno 98] Address already in use` | A previous `deds.node` process is still listening on `:8001`–`:8005` (or another user took the port). | Find and stop your old process (`pgrep -af deds.node` -> `kill <pid>`), or switch to free ports `>1024` consistently in `config.vm.json` on all 3 VMs. |
| Nodes start, but `reachable_count: 1` and election loops forever | Firewall blocking inter-VM TCP ports, wrong hostname in `--config`, or other VMs not started yet. | Confirm all VMs were started with `--config config.vm.json` (not `config.json` / `config.local.json`), and test reachability from `svm-11`: `curl -s http://svm-11-2.cs.helsinki.fi:8002/status`. |
| Browser fails to load `http://svm-11.cs.helsinki.fi:8001/` (even over eduVPN) | University firewall blocks direct inbound HTTP ports `8001–8003` from outside campus. | Use the verified 3-port `melkki` jump-host tunnel (`ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -N -L 8001:svm-11.cs.helsinki.fi:8001 -L 8002:svm-11-2.cs.helsinki.fi:8002 -L 8003:svm-11-3.cs.helsinki.fi:8003 melkki`) and open `http://127.0.0.1:8001/` (`:8002/`, `:8003/`). |
| Node crashes or behaves inconsistently after changing cluster size (3 -> 5 nodes) | Stale WAL in `data/<id>/` from an earlier cluster topology or mismatched config files across VMs. | Stop all nodes, verify every VM uses the identical `--config` file, clear `data/*` when switching cluster sizes, and restart. |
| `POST /dispatch` returns `503` or `504` | `503`: cluster has no known leader (quorum lost or election in progress). `504`: leader timed out (`2.0s`) waiting for majority ACKs (e.g., isolated minority). | Check `/cluster/status` for `quorum_available` and `leader_id`. For `504`, safely retry with the **exact same `request_id`** (idempotency guarantees no double dispatch). |
| `POST /dispatch` returns `307` in `curl` | Request hit a follower directly (not via `/cluster/dispatch`). | Use `curl -L` to follow the `Location` header, or post to `/cluster/dispatch` which follows `307` server-side. |
