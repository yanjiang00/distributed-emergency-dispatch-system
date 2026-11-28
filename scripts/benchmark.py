"""Performance evaluation (M11): commit latency, throughput and failover time of a running cluster.

Start the cluster first (locally with scripts/run_local_cluster.py, or one node per VM), then:

    uv run python scripts/benchmark.py --config config.local.json
    .venv/bin/python scripts/benchmark.py --config config.vm.5.json         # on a VM

Workloads (see REQUIREMENTS.md, "Performance experiment"):
  healthy        10, 50 and 100 assignment requests, repeated, with all nodes up
  follower_down  the same with one follower crashed
  failover       crash the leader and measure the time until the first new commit succeeds

How one assignment request is measured:
  - the client sends POST /dispatch straight to the leader and measures the time until the
    committed reply arrives (time.monotonic, so clock changes do not matter)
  - after a successful dispatch the same worker releases the unit again, so the 9-unit fleet
    never runs out; the release is NOT part of the latency, but it IS part of the wall time
  - replies are counted separately: success (200), rejected (409), unknown outcome (504 or
    client timeout) and error (anything else)

After every run the script checks the assignment invariants on all running nodes.
Results are printed as a table and saved in results/: one JSON file with all raw numbers and
one line per run appended to results/benchmark-summary.csv.
"""
import argparse
import csv
import json
import math
import os
import platform
import socket
import statistics
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import demo_scenarios as demo  # same folder: HTTP helpers, leader lookup, unique IDs

ZONES = ["HEL", "TAM", "TUR"]
NODE_SETTINGS = "deds.node defaults: election timeout 1.5-3.0 s, heartbeat 0.5 s, propose timeout 2.0 s"


# ---------------------------------------------------------------- small helpers


def post_follow(url, body):
    """POST and follow one 307 redirect to the leader, without printing anything."""
    code, reply = demo.http("POST", url, body)
    if code == 307:
        code, reply = demo.http("POST", reply["location"], body)
    return code, reply


def percentile(values, p):
    """Nearest-rank percentile, e.g. p=95. Returns None for an empty list."""
    if not values:
        return None
    ordered = sorted(values)
    rank = math.ceil(p / 100 * len(ordered))
    return ordered[max(rank, 1) - 1]


def running_nodes():
    return [node for node in demo.NODES if (demo.status(node) or {"crashed": True}).get("crashed") is False]


def wait_until_caught_up(timeout=15.0):
    """Wait until every running node has applied everything the leader has committed."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        leader = demo.wait_for_leader()
        target = demo.status(leader)["commit_index"]
        if all(demo.status(node)["last_applied"] >= target for node in running_nodes()):
            return
        time.sleep(0.2)
    sys.exit("running nodes did not catch up with the leader")


def check_invariants():
    """Same fleet and incidents on every running node, and no unit assigned twice."""
    wait_until_caught_up()
    statuses = [demo.status(node) for node in running_nodes()]
    first = statuses[0]
    same_state = all(s["units"] == first["units"] and s["incidents"] == first["incidents"] for s in statuses)

    assigned = {}
    no_double = True
    for incident_id, incident in first["incidents"].items():
        if incident["status"] == "ASSIGNED":
            if incident["unit"] in assigned:
                no_double = False
            assigned[incident["unit"]] = incident_id
    for unit_id, unit in first["units"].items():
        if (unit["status"] == "BUSY") != (unit_id in assigned):
            no_double = False
    return same_state and no_double


# ---------------------------------------------------------------- one assignment run


def one_assignment(leader_url, index):
    """Dispatch one incident, measure the latency, then release the unit (not timed)."""
    body = {
        "request_id": demo.new_id("bench"),
        "incident_id": demo.new_id("BENCH"),
        "location": ZONES[index % len(ZONES)],
        "priority": "low",
    }
    start = time.monotonic()
    code, reply = post_follow(leader_url + "/dispatch", body)
    latency_ms = (time.monotonic() - start) * 1000

    if code == 200:
        release = {"request_id": demo.new_id("bench-rel"), "unit_id": reply["unit_id"]}
        post_follow(leader_url + "/release", release)
        outcome = "success"
    elif code == 409:
        outcome = "rejected"
    elif code in (504, None):
        outcome = "unknown"
    else:
        outcome = "error"
    return outcome, latency_ms


def run_assignments(workload, requests, concurrency, repeat):
    demo.reset()
    leader = demo.wait_for_leader()
    leader_url = demo.NODES[leader]

    start = time.monotonic()
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        results = list(pool.map(lambda i: one_assignment(leader_url, i), range(requests)))
    wall_s = time.monotonic() - start

    counts = {name: 0 for name in ("success", "rejected", "unknown", "error")}
    for outcome, _ in results:
        counts[outcome] += 1
    # Latency of committed replies only (200 and 409): those went through the whole Raft round
    committed_ms = [ms for outcome, ms in results if outcome in ("success", "rejected")]

    return {
        "workload": workload,
        "requests": requests,
        "concurrency": concurrency,
        "repeat": repeat,
        "leader": leader,
        **counts,
        "latency_median_ms": round(statistics.median(committed_ms), 1) if committed_ms else None,
        "latency_p95_ms": round(percentile(committed_ms, 95), 1) if committed_ms else None,
        "wall_s": round(wall_s, 3),
        "assignments_per_s": round(counts["success"] / wall_s, 1),
        "invariants_ok": check_invariants(),
        "raw_latencies_ms": [round(ms, 2) for _, ms in results],
    }


# ---------------------------------------------------------------- leader failover


def one_failover(trial):
    """Crash the leader; measure time to a new leader and to the first successful commit."""
    wait_until_caught_up()
    old = demo.wait_for_leader()
    old_term = demo.status(old)["term"]
    others = [node for node in demo.NODES if node != old and node in running_nodes()]
    # The same request ID for every attempt: a retry after an unknown outcome cannot assign twice
    body = {"request_id": demo.new_id("fo"), "incident_id": demo.new_id("FAILOVER"), "location": "HEL", "priority": "low"}

    start = time.monotonic()
    demo.admin(old, "crash")
    new_leader_s = None
    attempt = 0
    while time.monotonic() - start < 30:
        if new_leader_s is None:
            found = [n for n in others if (demo.status(n) or {}).get("role") == "LEADER"]
            if found and demo.status(found[0])["term"] > old_term:
                new_leader_s = time.monotonic() - start
        code, reply = post_follow(demo.NODES[others[attempt % len(others)]] + "/dispatch", body)
        attempt += 1
        if code == 200:
            break
        time.sleep(0.05)
    else:
        sys.exit("no commit within 30 s after the leader crash")
    first_commit_s = time.monotonic() - start
    if new_leader_s is None:
        # The new leader was elected between our last status check and the request that
        # succeeded, so we only know it appeared no later than the first commit
        new_leader_s = first_commit_s

    post_follow(demo.NODES[others[0]] + "/release", {"request_id": demo.new_id("fo-rel"), "unit_id": reply["unit_id"]})
    demo.admin(old, "restart")
    wait_until_caught_up()
    return {
        "workload": "failover",
        "trial": trial,
        "old_leader": old,
        "new_leader_s": round(new_leader_s, 3) if new_leader_s is not None else None,
        "first_commit_s": round(first_commit_s, 3),
        "attempts": attempt,
        "invariants_ok": check_invariants(),
    }


# ---------------------------------------------------------------- reporting


def environment(config_path):
    mem_total = None
    if os.path.exists("/proc/meminfo"):
        with open("/proc/meminfo") as f:
            mem_total = f.readline().split(":")[1].strip()
    return {
        "date": datetime.now().isoformat(timespec="seconds"),
        "client_host": socket.gethostname(),
        "platform": platform.platform(),
        "python": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "mem_total": mem_total,
        "config": config_path,
        "nodes": list(demo.NODES),
        "node_count": len(demo.NODES),
        "node_settings": NODE_SETTINGS,
    }


def print_runs(runs):
    print(f"\n{'workload':<14}{'req':>5}{'conc':>5}{'rep':>4}{'ok':>5}{'rej':>5}{'unk':>5}{'err':>5}"
          f"{'median ms':>11}{'p95 ms':>9}{'assign/s':>10}  invariants")
    for r in runs:
        print(f"{r['workload']:<14}{r['requests']:>5}{r['concurrency']:>5}{r['repeat']:>4}{r['success']:>5}"
              f"{r['rejected']:>5}{r['unknown']:>5}{r['error']:>5}{str(r['latency_median_ms']):>11}"
              f"{str(r['latency_p95_ms']):>9}{r['assignments_per_s']:>10}  {'ok' if r['invariants_ok'] else 'FAILED'}")


def print_failovers(trials):
    if not trials:
        return
    print(f"\n{'failover trial':<16}{'old leader':<12}{'new leader s':>13}{'first commit s':>16}  invariants")
    for t in trials:
        print(f"{t['trial']:<16}{t['old_leader']:<12}{str(t['new_leader_s']):>13}{t['first_commit_s']:>16}"
              f"  {'ok' if t['invariants_ok'] else 'FAILED'}")
    commits = [t["first_commit_s"] for t in trials]
    print(f"first commit after leader crash: median {statistics.median(commits):.3f} s, "
          f"min {min(commits):.3f} s, max {max(commits):.3f} s over {len(commits)} trials")


def save(results, out_dir):
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    name = Path(results["environment"]["config"]).stem
    json_path = out_dir / f"benchmark-{name}-{stamp}.json"
    json_path.write_text(json.dumps(results, indent=2))

    summary_path = out_dir / "benchmark-summary.csv"
    fields = ["date", "config", "node_count", "workload", "requests", "concurrency", "repeat", "success",
              "rejected", "unknown", "error", "latency_median_ms", "latency_p95_ms", "wall_s",
              "assignments_per_s", "first_commit_s", "new_leader_s", "invariants_ok"]
    new_file = not summary_path.exists()
    with open(summary_path, "a", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        if new_file:
            writer.writeheader()
        env = results["environment"]
        for row in results["runs"] + results["failovers"]:
            writer.writerow({"date": env["date"], "config": env["config"], "node_count": env["node_count"], **row})
    print(f"\nsaved {json_path} and appended to {summary_path}")


# ---------------------------------------------------------------- main


def main():
    parser = argparse.ArgumentParser(description="Measure latency, throughput and failover time of a DEDS cluster")
    parser.add_argument("--config", default="config.local.json")
    parser.add_argument("--requests", default="10,50,100", help="comma-separated request counts per run")
    parser.add_argument("--repeats", type=int, default=3, help="how often each request count is run")
    parser.add_argument("--concurrency", type=int, default=4, help="parallel clients (at most 9: one unit each)")
    parser.add_argument("--failover-trials", type=int, default=5)
    parser.add_argument("--skip-follower-down", action="store_true")
    parser.add_argument("--skip-failover", action="store_true")
    parser.add_argument("--out-dir", default="results")
    args = parser.parse_args()
    if not 1 <= args.concurrency <= 9:
        sys.exit("--concurrency must be between 1 and 9: each client holds one of the 9 units at a time")

    with open(args.config) as f:
        for node, info in json.load(f)["nodes"].items():
            demo.NODES[node] = f"http://{info['host']}:{info['port']}"
    request_counts = [int(n) for n in args.requests.split(",")]

    results = {"environment": environment(args.config), "runs": [], "failovers": []}
    print(f"benchmarking {len(demo.NODES)} nodes from {args.config}")

    print("\n== healthy cluster ==")
    for n in request_counts:
        for repeat in range(1, args.repeats + 1):
            results["runs"].append(run_assignments("healthy", n, args.concurrency, repeat))

    if not args.skip_follower_down:
        print("\n== one follower down ==")
        leader = demo.wait_for_leader()
        follower = next(node for node in demo.NODES if node != leader)
        demo.admin(follower, "crash")
        for n in request_counts:
            for repeat in range(1, args.repeats + 1):
                results["runs"].append(run_assignments("follower_down", n, args.concurrency, repeat))
        demo.admin(follower, "restart")
        wait_until_caught_up()

    if not args.skip_failover:
        print("\n== leader failover ==")
        for trial in range(1, args.failover_trials + 1):
            results["failovers"].append(one_failover(trial))

    print_runs(results["runs"])
    print_failovers(results["failovers"])
    save(results, Path(args.out_dir))


if __name__ == "__main__":
    main()
