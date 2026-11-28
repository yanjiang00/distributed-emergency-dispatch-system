"""Turn the raw benchmark JSON files into the summary tables used in the report (M11).

    uv run python scripts/summarize_results.py results/vm/benchmark-*.json

Prints Markdown tables, one row per cluster size, so every number in the report can be
traced back to the raw measurements:
  - latency: all committed-reply latencies of the 50- and 100-request runs pooled together
    (the 10-request runs are left out: they are too short, fixed start-up costs dominate)
  - throughput: median and range of assignments/s over the same runs
  - failover: median, min and max time from leader crash to the first new commit
"""
import json
import math
import statistics
import sys

MEASURED_REQUEST_COUNTS = (50, 100)


def percentile(values, p):
    ordered = sorted(values)
    rank = math.ceil(p / 100 * len(ordered))
    return ordered[max(rank, 1) - 1]


def load(paths):
    runs = []
    for path in paths:
        with open(path) as f:
            runs.append(json.load(f))
    return sorted(runs, key=lambda r: r["environment"]["node_count"])


def workload_row(result, workload):
    selected = [r for r in result["runs"] if r["workload"] == workload and r["requests"] in MEASURED_REQUEST_COUNTS]
    latencies = [ms for r in selected for ms in r["raw_latencies_ms"]]
    throughput = [r["assignments_per_s"] for r in selected]
    failed = sum(r["rejected"] + r["unknown"] + r["error"] for r in selected)
    return (
        f"| {result['environment']['node_count']} | {len(selected)} | {len(latencies)} | {failed} "
        f"| {statistics.median(latencies):.1f} | {percentile(latencies, 95):.1f} "
        f"| {statistics.median(throughput):.1f} ({min(throughput):.1f}–{max(throughput):.1f}) "
        f"| {'yes' if all(r['invariants_ok'] for r in selected) else 'NO'} |"
    )


def main():
    results = load(sys.argv[1:])
    if not results:
        sys.exit("usage: summarize_results.py results/vm/benchmark-*.json")

    env = results[0]["environment"]
    print(f"Client host: {env['client_host']}, {env['cpu_count']} CPUs, {env['mem_total']} RAM, "
          f"{env['platform']}, Python {env['python']}. {env['node_settings']}.\n")

    for workload, title in (("healthy", "All nodes up"), ("follower_down", "One follower crashed")):
        print(f"**{title}** (50- and 100-request runs, concurrency {results[0]['runs'][0]['concurrency']})\n")
        print("| Nodes | Runs | Requests | Not 200 | Median latency (ms) | p95 latency (ms) "
              "| Assignments/s, median (range) | Invariants hold |")
        print("|---|---|---|---|---|---|---|---|")
        for result in results:
            print(workload_row(result, workload))
        print()

    print("**Leader failover** (time from leader crash to the first successful new commit)\n")
    print("| Nodes | Trials | Median (s) | Min (s) | Max (s) | Invariants hold |")
    print("|---|---|---|---|---|---|")
    for result in results:
        times = [t["first_commit_s"] for t in result["failovers"]]
        ok = all(t["invariants_ok"] for t in result["failovers"])
        print(f"| {result['environment']['node_count']} | {len(times)} | {statistics.median(times):.2f} "
              f"| {min(times):.2f} | {max(times):.2f} | {'yes' if ok else 'NO'} |")


if __name__ == "__main__":
    main()
