"""Run one DEDS node: python -m deds.node --id helsinki [--config config.json]"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
from pathlib import Path
from typing import Dict, Optional, Tuple

from deds.admin import AdminAPI
from deds.api import ClientAPI
from deds.cluster import ClusterAPI, normalize_nodes
from deds.log import EventBuffer, log_event, setup_logger
from deds.messaging import Transport
from deds.raft import RaftNode
from deds.state import StateMachine
from deds.status import StatusAPI
from deds.storage import MetadataStorage


def load_cluster_nodes(path: str) -> Dict[str, dict]:
    with open(path) as f:
        return json.load(f)["nodes"]


def load_config(path: str, node_id: str):
    nodes = load_cluster_nodes(path)
    if node_id not in nodes:
        raise SystemExit(f"node '{node_id}' not in {path}; known: {sorted(nodes)}")
    peers = {nid: f"http://{n['host']}:{n['port']}" for nid, n in nodes.items() if nid != node_id}
    return nodes[node_id], peers


def build_node(
    node_id: str,
    peers: Dict[str, str],
    logger: logging.Logger,
    data_dir: str = "data",
    election_timeout_range: Tuple[float, float] = (1.5, 3.0),
    heartbeat_interval: float = 0.5,
    message_timeout: float = 1.0,
    nodes_config: Optional[Dict[str, dict]] = None,
    local_url: Optional[str] = None,
    ui_dir: Optional[Path] = None,
) -> Tuple[Transport, StatusAPI]:
    """Create all parts of one node and register their HTTP routes (nothing is started yet).

    Returns the transport and the StatusAPI; status_api.raft is always the current RaftNode,
    also after an /admin/restart has replaced it.
    """
    events = EventBuffer()
    logger.addHandler(events)
    transport = Transport(node_id, peers, logger, timeout=message_timeout)

    def make_node() -> Tuple[RaftNode, StateMachine]:
        # Used at startup and again by /admin/restart: everything is loaded from disk
        state = StateMachine()
        raft = RaftNode(
            node_id=node_id,
            peers=peers,
            transport=transport,
            storage=MetadataStorage(data_dir, node_id),
            logger=logger,
            election_timeout_range=election_timeout_range,
            heartbeat_interval=heartbeat_interval,
            apply_fn=state.apply,
        )
        return raft, state

    raft, state = make_node()
    client_api = ClientAPI(raft, state, peers, logger)
    status_api = StatusAPI(raft, state, transport, events)
    admin_api = AdminAPI(transport, make_node, [client_api, status_api], logger)
    cluster_nodes = normalize_nodes(node_id, peers, nodes_config=nodes_config)
    cluster_api = ClusterAPI(
        node_id=node_id,
        nodes=cluster_nodes,
        status_api=status_api,
        admin_api=admin_api,
        local_url=local_url,
        ui_dir=ui_dir,
    )

    # Register StatusAPI before AdminAPI: its CORS middleware must wrap the crash check,
    # so even the "node is crashed" errors reach the browser console
    client_api.register(transport.app)
    status_api.register(transport.app)
    admin_api.register(transport.app)
    cluster_api.register(transport.app)
    return transport, status_api


async def run(
    node_id: str,
    config_path: str,
    bind: str,
    data_dir: str = "data",
    election_min: float = 1.5,
    election_max: float = 3.0,
    heartbeat_interval: float = 0.5,
) -> None:
    all_nodes = load_cluster_nodes(config_path)
    me, peers = load_config(config_path, node_id)
    local_host = "127.0.0.1" if bind in ("0.0.0.0", "::", "") else bind
    local_url = f"http://{local_host}:{me['port']}"
    logger = setup_logger(node_id)
    transport, status_api = build_node(
        node_id,
        peers,
        logger,
        data_dir=data_dir,
        election_timeout_range=(election_min, election_max),
        heartbeat_interval=heartbeat_interval,
        nodes_config=all_nodes,
        local_url=local_url,
    )

    await transport.start(bind, me["port"])
    log_event(
        logger,
        "node_started",
        port=me["port"],
        console_url=f"http://{me['host']}:{me['port']}/",
    )
    await status_api.raft.start()

    try:
        while True:
            await asyncio.sleep(1.0)
    finally:
        await status_api.raft.stop()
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
