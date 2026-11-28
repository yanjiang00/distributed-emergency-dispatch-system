"""Run a local Raft cluster (3, 4, or 5 nodes) for interactive testing.

Usage:
    uv run python scripts/run_local_cluster.py                          # 3 nodes (config.local.json)
    uv run python scripts/run_local_cluster.py --config config.local.4.json
    uv run python scripts/run_local_cluster.py --config config.local.5.json
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description="Run a local DEDS Raft cluster from a config file")
    parser.add_argument("--config", default="config.local.json", help="cluster config JSON (default: config.local.json)")
    parser.add_argument("--data-dir", default="data", help="base directory for node WAL/metadata (default: data)")
    args = parser.parse_args()

    with open(args.config) as f:
        nodes_cfg = json.load(f)["nodes"]
    nodes = list(nodes_cfg)

    procs = []
    print("=" * 60)
    print(f"Starting {len(nodes)} DEDS Raft nodes locally ({', '.join(nodes)}) using {args.config}...")
    print("Console UI (open any node in your browser):")
    for node_id, info in nodes_cfg.items():
        print(f"  {node_id:<10} http://{info['host']}:{info['port']}/")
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
                args.config,
                "--data-dir",
                str(Path(args.data_dir) / node_id),
            ]
            p = subprocess.Popen(cmd)
            procs.append((node_id, p))
            time.sleep(0.3)

        # Keep alive while child processes run
        while True:
            time.sleep(1)

    except KeyboardInterrupt:
        print("\nStopping cluster...")
        for _, p in procs:
            p.terminate()
        for _, p in procs:
            p.wait()
        print("All nodes stopped cleanly.")


if __name__ == "__main__":
    main()
