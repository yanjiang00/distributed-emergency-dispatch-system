"""Run one DEDS node: python -m deds.node --id helsinki [--config config.json]"""
from __future__ import annotations

import argparse
import asyncio
import json

from deds.log import log_event, setup_logger
from deds.messaging import Message, Transport


def load_config(path: str, node_id: str):
    with open(path) as f:
        nodes = json.load(f)["nodes"]
    if node_id not in nodes:
        raise SystemExit(f"node '{node_id}' not in {path}; known: {sorted(nodes)}")
    peers = {nid: f"http://{n['host']}:{n['port']}" for nid, n in nodes.items() if nid != node_id}
    return nodes[node_id], peers


async def run(node_id: str, config_path: str, bind: str, interval: float) -> None:
    me, peers = load_config(config_path, node_id)
    logger = setup_logger(node_id)
    transport = Transport(node_id, peers, logger)

    async def on_hello(msg: Message) -> Message:
        return transport.message("HelloReply", msg.src, {"seq": msg.payload.get("seq")})

    transport.on("Hello", on_hello)
    await transport.start(bind, me["port"])
    log_event(logger, "node_started", port=me["port"])
    # shortcut: hello loop only proves connectivity for M1; M2 heartbeats replace it
    seq = 0
    try:
        while True:
            seq += 1
            await asyncio.gather(*(transport.send(transport.message("Hello", p, {"seq": seq})) for p in peers))
            await asyncio.sleep(interval)
    finally:
        await transport.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Run a DEDS node")
    parser.add_argument("--id", required=True, help="node ID from the config file")
    parser.add_argument("--config", default="config.json")
    parser.add_argument("--bind", default="0.0.0.0", help="address to listen on")
    parser.add_argument("--hello-interval", type=float, default=2.0)
    args = parser.parse_args()
    try:
        asyncio.run(run(args.id, args.config, args.bind, args.hello_interval))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
