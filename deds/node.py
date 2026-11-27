"""Run one DEDS node: python -m deds.node --id helsinki [--config config.json]"""
from __future__ import annotations

import argparse
import asyncio
import json

from deds.api import ClientAPI
from deds.log import log_event, setup_logger
from deds.messaging import Transport
from deds.raft import RaftNode
from deds.state import StateMachine
from deds.storage import MetadataStorage


def load_config(path: str, node_id: str):
    with open(path) as f:
        nodes = json.load(f)["nodes"]
    if node_id not in nodes:
        raise SystemExit(f"node '{node_id}' not in {path}; known: {sorted(nodes)}")
    peers = {nid: f"http://{n['host']}:{n['port']}" for nid, n in nodes.items() if nid != node_id}
    return nodes[node_id], peers


async def run(
    node_id: str,
    config_path: str,
    bind: str,
    data_dir: str = "data",
    election_min: float = 1.5,
    election_max: float = 3.0,
    heartbeat_interval: float = 0.5,
) -> None:
    me, peers = load_config(config_path, node_id)
    logger = setup_logger(node_id)
    storage = MetadataStorage(data_dir, node_id)
    transport = Transport(node_id, peers, logger)
    state = StateMachine()
    raft = RaftNode(
        node_id=node_id,
        peers=peers,
        transport=transport,
        storage=storage,
        logger=logger,
        election_timeout_range=(election_min, election_max),
        heartbeat_interval=heartbeat_interval,
        apply_fn=state.apply,
    )
    ClientAPI(raft, state, peers, logger).register(transport.app)

    await transport.start(bind, me["port"])
    log_event(logger, "node_started", port=me["port"])
    await raft.start()

    try:
        while True:
            await asyncio.sleep(1.0)
    finally:
        await raft.stop()
        await transport.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Run a DEDS node")
    parser.add_argument("--id", required=True, help="node ID from the config file")
    parser.add_argument("--config", default="config.json")
    parser.add_argument("--bind", default="0.0.0.0", help="address to listen on")
    parser.add_argument("--data-dir", default="data", help="directory to store persistent metadata")
    parser.add_argument("--election-min", type=float, default=1.5, help="minimum election timeout in seconds")
    parser.add_argument("--election-max", type=float, default=3.0, help="maximum election timeout in seconds")
    parser.add_argument("--heartbeat", type=float, default=0.5, help="heartbeat interval in seconds")
    args = parser.parse_args()
    try:
        asyncio.run(
            run(
                node_id=args.id,
                config_path=args.config,
                bind=args.bind,
                data_dir=args.data_dir,
                election_min=args.election_min,
                election_max=args.election_max,
                heartbeat_interval=args.heartbeat,
            )
        )
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
