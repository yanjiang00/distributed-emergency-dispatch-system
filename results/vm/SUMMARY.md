# VM measurements (M11)

Measured on 28 November 2026 on the three course VMs (svm-11, svm-11-2, svm-11-3) with `scripts/benchmark.py`, one run per cluster size. The client ran on svm-11 in all three runs. Node placement: 3 nodes = one per VM; 4 nodes adds `oulu` on svm-11; 5 nodes also adds `espoo` on svm-11-2 (see `config.vm*.json`). Data and logs were deleted before each run.

The tables below are generated from the raw files in this folder, not typed by hand:

```sh
uv run python scripts/summarize_results.py results/vm/benchmark-*.json
```

Notes for reading the numbers:

- Each successful dispatch is followed by a release of the same unit, so the cluster commits about two entries per assignment; assignments/s counts dispatches only.
- Leader at the start of the healthy and follower-down workloads: helsinki (3 nodes, same VM as the client), tampere (4 nodes, svm-11-2), helsinki (5 nodes, same VM as the client). The `leader` field of each run in the JSON files records it.
- A crash is simulated inside the node process (`/admin/crash`): the crashed node answers peer messages immediately with 503. A real process crash would make peer messages wait for the 1 s client timeout instead.
- In the failover trials of the 3- and 5-node runs, one trial each has `new_leader_s: null`: the new leader was elected between two status checks of the script, so only the first-commit time was recorded. The script now records the first-commit time as an upper bound in that case. `first_commit_s` is exact in every trial.
- With one follower down, latency grows during the run (for example 25.8, 29.4, 31.2 ms in the three 100-request runs with 5 nodes). The leader sends every new entry to the crashed follower as well, together with all entries the follower has missed, so these messages get larger as the run continues.

Client host: svm-11.cs.helsinki.fi, 4 CPUs, 8132200 kB RAM, Linux-6.8.0-138-generic-x86_64-with-glibc2.35, Python 3.10.12. deds.node defaults: election timeout 1.5-3.0 s, heartbeat 0.5 s, propose timeout 2.0 s.

**All nodes up** (50- and 100-request runs, concurrency 4)

| Nodes | Runs | Requests | Not 200 | Median latency (ms) | p95 latency (ms) | Assignments/s, median (range) | Invariants hold |
|---|---|---|---|---|---|---|---|
| 3 | 6 | 450 | 0 | 15.0 | 20.6 | 124.2 (119.4–128.6) | yes |
| 4 | 6 | 450 | 0 | 17.0 | 22.8 | 109.0 (102.5–119.4) | yes |
| 5 | 6 | 450 | 0 | 20.3 | 26.8 | 95.8 (91.2–98.4) | yes |

**One follower crashed** (50- and 100-request runs, concurrency 4)

| Nodes | Runs | Requests | Not 200 | Median latency (ms) | p95 latency (ms) | Assignments/s, median (range) | Invariants hold |
|---|---|---|---|---|---|---|---|
| 3 | 6 | 450 | 0 | 24.0 | 32.1 | 87.8 (70.9–99.4) | yes |
| 4 | 6 | 450 | 0 | 22.7 | 34.1 | 89.2 (71.8–106.3) | yes |
| 5 | 6 | 450 | 0 | 27.1 | 34.2 | 75.5 (63.9–91.0) | yes |

**Leader failover** (time from leader crash to the first successful new commit)

| Nodes | Trials | Median (s) | Min (s) | Max (s) | Invariants hold |
|---|---|---|---|---|---|
| 3 | 5 | 1.59 | 1.45 | 2.45 | yes |
| 4 | 5 | 1.58 | 1.55 | 2.32 | yes |
| 5 | 5 | 1.39 | 1.32 | 1.84 | yes |
