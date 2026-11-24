"""Run a 3-node local Raft cluster for interactive testing.

Usage:
    uv run python scripts/run_local_cluster.py
"""
import subprocess
import sys
import time

nodes = ["helsinki", "tampere", "turku"]
procs = []

print("=" * 60)
print("Starting 3 DEDS Raft nodes locally (Helsinki, Tampere, Turku)...")
print("Press Ctrl+C to stop the cluster.")
print("=" * 60)

try:
    for node_id in nodes:
        cmd = [
            sys.executable,
            "-m",
            "deds.node",
            "--id",
            node_id,
            "--config",
            "config.local.json",
            "--data-dir",
            f"data/{node_id}",
        ]
        p = subprocess.Popen(cmd)
        procs.append((node_id, p))
        time.sleep(0.3)

    # Keep alive while child processes run
    while True:
        time.sleep(1)

except KeyboardInterrupt:
    print("\nStopping cluster...")
    for node_id, p in procs:
        p.terminate()
        p.wait()
    print("All nodes stopped cleanly.")
