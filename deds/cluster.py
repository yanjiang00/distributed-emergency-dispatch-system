"""Cluster aggregation, proxy, and embedded static UI hosting on every DEDS node.

Every node exposes:
  GET  /                              console UI (frontend/dist/index.html)
  GET  /assets/{path}                 Vite bundle and public assets (frontend/dist/assets/{path})
  GET  /static/{path}                 legacy static assets (ui_dir/{path})
  GET  /cluster/status                aggregated cluster status across all configured nodes
  GET  /cluster/events                chronologically merged events with per-node cursors
  GET  /cluster/state                 leader-confirmed state proxy (auto-follows 307)
  POST /cluster/dispatch              proxied dispatch with optional target_node / follow_redirects
  POST /cluster/release               proxied release with optional target_node / follow_redirects
  POST /cluster/admin/{node}/{action} proxy crash/restart/link/delay to any node
  POST /cluster/admin/delay           broadcast delay_ms to all reachable nodes
  POST /cluster/admin/heal            clear all blocked links across all reachable nodes
  POST /cluster/admin/reset           operational reset (restart, heal, delay=0, release busy units)

Uses a dedicated management ClientSession completely decoupled from Raft's Transport,
so simulated delay_ms, blocked_peers, or crashed state never block control-plane observability.
"""
from __future__ import annotations

import asyncio
import time
import uuid
from pathlib import Path
from typing import Dict, List, Optional, Tuple
from urllib.parse import urlparse

import aiohttp
from aiohttp import web

from deds.admin import AdminAPI, read_body
from deds.status import StatusAPI

DEFAULT_UI_DIR = Path(__file__).resolve().parent.parent / "frontend" / "dist"
ADMIN_ACTIONS = ("crash", "restart", "link", "delay")
MAX_REDIRECT_HOPS = 2


def normalize_nodes(
    node_id: str,
    peers: Dict[str, str],
    nodes_config: Optional[Dict[str, dict]] = None,
) -> Dict[str, dict]:
    """Build an ordered map of node metadata: id -> {id, label, host, port, url}."""
    result: Dict[str, dict] = {}
    if nodes_config:
        for nid, info in nodes_config.items():
            host = info["host"]
            port = int(info["port"])
            result[nid] = {
                "id": nid,
                "label": info.get("label") or nid.capitalize(),
                "host": host,
                "port": port,
                "url": f"http://{host}:{port}",
            }
        return result

    all_ids = sorted([node_id, *peers.keys()])
    for nid in all_ids:
        if nid == node_id:
            result[nid] = {
                "id": nid,
                "label": nid.capitalize(),
                "host": None,
                "port": None,
                "url": None,
            }
        else:
            url = peers[nid].rstrip("/")
            parsed = urlparse(url)
            result[nid] = {
                "id": nid,
                "label": nid.capitalize(),
                "host": parsed.hostname,
                "port": parsed.port,
                "url": url,
            }
    return result


class ClusterAPI:
    def __init__(
        self,
        node_id: str,
        nodes: Dict[str, dict],
        status_api: StatusAPI,
        admin_api: AdminAPI,
        local_url: Optional[str] = None,
        ui_dir: Optional[Path] = None,
        peer_timeout: float = 0.8,
        write_timeout: float = 5.0,
    ):
        self.node_id = node_id
        self.nodes = nodes
        self.status_api = status_api
        self.admin_api = admin_api
        self.local_url = local_url.rstrip("/") if local_url else None
        self.ui_dir = Path(ui_dir) if ui_dir is not None else DEFAULT_UI_DIR
        self.peer_timeout = peer_timeout
        self.write_timeout = write_timeout
        self._session: Optional[aiohttp.ClientSession] = None

    def register(self, app: web.Application) -> None:
        app.on_startup.append(self._on_startup)
        app.on_cleanup.append(self._on_cleanup)

        app.router.add_get("/", self.serve_index)
        app.router.add_get("/assets/{path:.*}", self.serve_asset)
        app.router.add_get("/static/{path:.*}", self.serve_static)

        app.router.add_get("/cluster/status", self.get_cluster_status)
        app.router.add_get("/cluster/events", self.get_cluster_events)
        app.router.add_get("/cluster/state", self.get_cluster_state)
        app.router.add_post("/cluster/dispatch", self.post_cluster_dispatch)
        app.router.add_post("/cluster/release", self.post_cluster_release)

        app.router.add_post("/cluster/admin/delay", self.post_cluster_delay)
        app.router.add_post("/cluster/admin/heal", self.post_cluster_heal)
        app.router.add_post("/cluster/admin/reset", self.post_cluster_reset)
        app.router.add_post("/cluster/admin/{node_id}/{action}", self.post_cluster_node_admin)

    async def _on_startup(self, app: web.Application) -> None:
        self._session = aiohttp.ClientSession()

    async def _on_cleanup(self, app: web.Application) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    # ---------------------------------------------------------------- Static UI

    async def serve_index(self, request: web.Request) -> web.StreamResponse:
        index_path = self.ui_dir / "index.html"
        if not index_path.is_file():
            return web.json_response(
                {
                    "ok": False,
                    "error": (
                        f"UI build not found at {index_path}. "
                        "Build frontend/dist first: cd frontend && npm ci && npm run build"
                    ),
                },
                status=503,
            )
        resp = web.FileResponse(index_path)
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    def _serve_file_from(self, root: Path, rel: str) -> web.StreamResponse:
        if not rel:
            return web.json_response({"ok": False, "error": "file not found"}, status=404)
        base = root.resolve()
        try:
            target = (base / rel).resolve()
            target.relative_to(base)
        except ValueError:
            return web.json_response({"ok": False, "error": "forbidden path"}, status=403)
        if not target.is_file():
            return web.json_response({"ok": False, "error": "file not found"}, status=404)
        resp = web.FileResponse(target)
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    async def serve_asset(self, request: web.Request) -> web.StreamResponse:
        return self._serve_file_from(self.ui_dir / "assets", request.match_info.get("path", ""))

    async def serve_static(self, request: web.Request) -> web.StreamResponse:
        return self._serve_file_from(self.ui_dir, request.match_info.get("path", ""))

    # ---------------------------------------------------------------- Internal helpers

    def _self_metadata(self, request: Optional[web.Request] = None) -> dict:
        meta = dict(self.nodes[self.node_id])
        if meta["url"] is None and request is not None:
            host = request.url.host or "127.0.0.1"
            port = request.url.port or 80
            meta["host"] = host
            meta["port"] = port
            meta["url"] = f"{request.scheme}://{host}:{port}"
        return meta

    def _http_base_for(self, nid: str, request: Optional[web.Request] = None) -> str:
        """HTTP base URL to reach a node from this server process (avoids external hairpinning for self)."""
        if nid == self.node_id:
            if self.local_url:
                return self.local_url
            if request is not None:
                port = request.url.port
                if port is not None:
                    return f"http://127.0.0.1:{port}"
            meta = self.nodes[nid]
            if meta["port"] is not None:
                return f"http://127.0.0.1:{meta['port']}"
            return meta["url"] or "http://127.0.0.1:8001"
        return self.nodes[nid]["url"]

    def _node_id_for_url(self, url: str) -> Optional[str]:
        parsed = urlparse(url)
        target_host = parsed.hostname
        target_port = parsed.port
        for nid, meta in self.nodes.items():
            if meta["url"] and url.startswith(meta["url"]):
                return nid
            if meta["port"] is not None and meta["port"] == target_port:
                if meta["host"] == target_host or (
                    nid == self.node_id and target_host in ("127.0.0.1", "localhost")
                ):
                    return nid
        return None

    async def _fetch_node_status(self, nid: str, request: Optional[web.Request] = None) -> dict:
        meta = self._self_metadata(request) if nid == self.node_id else dict(self.nodes[nid])
        if nid == self.node_id:
            return {
                **meta,
                "reachable": True,
                "error": None,
                "status": self.status_api.snapshot(),
            }
        url = f"{meta['url']}/status"
        try:
            timeout = aiohttp.ClientTimeout(total=self.peer_timeout)
            async with self._session.get(url, timeout=timeout) as resp:
                data = await resp.json(content_type=None)
                if resp.status != 200 or not isinstance(data, dict):
                    return {
                        **meta,
                        "reachable": False,
                        "error": f"HTTP {resp.status}",
                        "status": None,
                    }
                return {
                    **meta,
                    "reachable": True,
                    "error": None,
                    "status": data,
                }
        except (asyncio.TimeoutError, aiohttp.ClientError, ValueError, OSError) as exc:
            err = "timeout" if isinstance(exc, asyncio.TimeoutError) else str(exc) or exc.__class__.__name__
            return {
                **meta,
                "reachable": False,
                "error": err,
                "status": None,
            }

    async def _collect_cluster_status(self, request: Optional[web.Request] = None) -> dict:
        node_ids = list(self.nodes.keys())
        node_entries = list(await asyncio.gather(*(self._fetch_node_status(nid, request) for nid in node_ids)))
        by_id = {entry["id"]: entry for entry in node_entries}

        cluster_size = len(node_entries)
        quorum_size = (cluster_size // 2) + 1
        reachable_count = sum(1 for entry in node_entries if entry["reachable"])
        active_entries = [
            entry for entry in node_entries if entry["reachable"] and not entry["status"].get("crashed", False)
        ]
        active_count = len(active_entries)
        leaders = [entry["id"] for entry in active_entries if entry["status"].get("role") == "LEADER"]
        leader_id = leaders[0] if len(leaders) == 1 else None
        max_term = max(
            (entry["status"].get("term", 0) for entry in node_entries if entry["reachable"] and entry["status"]),
            default=0,
        )

        # Merge bidirectional blocked-link state across both endpoints
        links = []
        for i in range(cluster_size):
            a = node_ids[i]
            for j in range(i + 1, cluster_size):
                b = node_ids[j]
                blocked_by: List[str] = []
                entry_a = by_id[a]
                if entry_a["reachable"] and entry_a["status"].get("peers", {}).get(b, {}).get("blocked"):
                    blocked_by.append(a)
                entry_b = by_id[b]
                if entry_b["reachable"] and entry_b["status"].get("peers", {}).get(a, {}).get("blocked"):
                    blocked_by.append(b)
                links.append({
                    "a": a,
                    "b": b,
                    "blocked": bool(blocked_by),
                    "blocked_by": blocked_by,
                })

        return {
            "observed_by": self.node_id,
            "cluster_size": cluster_size,
            "quorum_size": quorum_size,
            "heartbeat_ms": int(round(self.status_api.raft.heartbeat_interval * 1000)),
            "reachable_count": reachable_count,
            "active_count": active_count,
            "quorum_available": active_count >= quorum_size,
            "leaders": leaders,
            "leader_id": leader_id,
            "max_term": max_term,
            "nodes": node_entries,
            "links": links,
        }

    def _pick_best_leader_from_snapshot(self, snapshot: dict) -> Optional[str]:
        """Select the best active leader (highest term, fewest blocked peers) for auto-routing."""
        candidates = []
        for entry in snapshot["nodes"]:
            if not entry["reachable"] or not entry["status"] or entry["status"].get("crashed"):
                continue
            st = entry["status"]
            if st.get("role") == "LEADER":
                blocked_count = sum(1 for p in st.get("peers", {}).values() if p.get("blocked"))
                candidates.append((st.get("term", 0), -blocked_count, entry["id"]))
        if candidates:
            candidates.sort(reverse=True)
            return candidates[0][2]

        # Fall back to a leader_id hint reported by any active follower
        for entry in snapshot["nodes"]:
            if not entry["reachable"] or not entry["status"] or entry["status"].get("crashed"):
                continue
            hint = entry["status"].get("leader_id")
            if hint in self.nodes:
                return hint

        # Fall back to any active node
        for entry in snapshot["nodes"]:
            if entry["reachable"] and entry["status"] and not entry["status"].get("crashed"):
                return entry["id"]
        return None

    async def _choose_auto_target(self, request: Optional[web.Request] = None) -> str:
        local_raft = self.status_api.raft
        if not self.admin_api.transport.crashed:
            if local_raft.role.value == "LEADER":
                return self.node_id
            if local_raft.leader_id in self.nodes:
                return local_raft.leader_id
        snapshot = await self._collect_cluster_status(request)
        return self._pick_best_leader_from_snapshot(snapshot) or self.node_id

    async def _proxy_client_request(
        self,
        method: str,
        path_qs: str,
        body: Optional[dict],
        target_node: Optional[str],
        follow_redirects: bool,
        request: Optional[web.Request] = None,
    ) -> Tuple[int, dict, Optional[str]]:
        """Forward a client API call (/dispatch, /release, /state) with redirect tracing.

        Returns (http_status, json_body_with_metadata, location_header_if_307).
        """
        auto_mode = target_node is None
        current = target_node if target_node is not None else await self._choose_auto_target(request)
        initial_target = current
        redirected_from: Optional[str] = None
        retried_discovery = False

        hops = 0
        while True:
            base = self._http_base_for(current, request)
            url = f"{base}{path_qs}"
            try:
                timeout = aiohttp.ClientTimeout(total=self.write_timeout)
                req_kwargs = {"allow_redirects": False, "timeout": timeout}
                if body is not None:
                    req_kwargs["json"] = body
                async with self._session.request(method, url, **req_kwargs) as resp:
                    if resp.status == 307:
                        location = resp.headers.get("Location", "")
                        next_nid = self._node_id_for_url(location)
                        if follow_redirects and hops < MAX_REDIRECT_HOPS and location:
                            if redirected_from is None:
                                redirected_from = current
                            hops += 1
                            if next_nid is not None:
                                current = next_nid
                                continue
                            # Fallback: follow raw Location URL if not mapped to a known node
                            async with self._session.request(
                                method, location, allow_redirects=False, timeout=timeout,
                                **({"json": body} if body is not None else {}),
                            ) as resp2:
                                data2 = await _safe_json(resp2)
                                data2["target_node"] = initial_target
                                data2["handled_by"] = next_nid or location
                                data2["redirected_from"] = redirected_from
                                return resp2.status, data2, None
                        return 307, {
                            "ok": False,
                            "error": f"redirected by {current} to {next_nid or location}",
                            "location": location,
                            "target_node": initial_target,
                            "handled_by": current,
                            "redirected_from": redirected_from,
                        }, location

                    data = await _safe_json(resp)
                    # In auto mode, if the initially chosen node is crashed or lost leadership,
                    # rediscover once via /cluster/status before giving up.
                    if auto_mode and not retried_discovery and resp.status == 503:
                        retried_discovery = True
                        snapshot = await self._collect_cluster_status(request)
                        better = self._pick_best_leader_from_snapshot(snapshot)
                        if better and better != current:
                            current = better
                            initial_target = better
                            redirected_from = None
                            hops = 0
                            continue

                    data["target_node"] = initial_target
                    data["handled_by"] = current
                    data["redirected_from"] = redirected_from
                    return resp.status, data, None

            except (asyncio.TimeoutError, aiohttp.ClientError, OSError) as exc:
                if auto_mode and not retried_discovery:
                    retried_discovery = True
                    snapshot = await self._collect_cluster_status(request)
                    better = self._pick_best_leader_from_snapshot(snapshot)
                    if better and better != current:
                        current = better
                        initial_target = better
                        redirected_from = None
                        hops = 0
                        continue
                err = "timeout" if isinstance(exc, asyncio.TimeoutError) else str(exc) or exc.__class__.__name__
                return 503, {
                    "ok": False,
                    "error": f"node {current} unreachable: {err}",
                    "target_node": initial_target,
                    "handled_by": current,
                    "redirected_from": redirected_from,
                }, None

    async def _call_node_admin(self, nid: str, action: str, body: dict) -> Tuple[int, dict]:
        if nid == self.node_id:
            if action == "crash":
                return await self.admin_api.do_crash()
            if action == "restart":
                return await self.admin_api.do_restart()
            if action == "link":
                return self.admin_api.do_link(body.get("peer"), body.get("blocked"))
            if action == "delay":
                return self.admin_api.do_delay(body.get("ms"))
            return 400, {"ok": False, "error": f"unknown admin action '{action}'"}

        url = f"{self.nodes[nid]['url']}/admin/{action}"
        try:
            timeout = aiohttp.ClientTimeout(total=self.write_timeout)
            async with self._session.post(url, json=body, timeout=timeout) as resp:
                data = await _safe_json(resp)
                return resp.status, data
        except (asyncio.TimeoutError, aiohttp.ClientError, OSError) as exc:
            err = "timeout" if isinstance(exc, asyncio.TimeoutError) else str(exc) or exc.__class__.__name__
            return 502, {"ok": False, "error": f"node {nid} unreachable: {err}"}

    # ---------------------------------------------------------------- Cluster Endpoints

    async def get_cluster_status(self, request: web.Request) -> web.Response:
        snapshot = await self._collect_cluster_status(request)
        return web.json_response(snapshot)

    async def get_cluster_events(self, request: web.Request) -> web.Response:
        raw_cursors = request.query.get("cursors", "").strip()
        requested: Dict[str, int] = {nid: 0 for nid in self.nodes}
        if raw_cursors:
            for item in raw_cursors.split(","):
                item = item.strip()
                if not item:
                    continue
                if ":" not in item:
                    return web.json_response(
                        {"ok": False, "error": f"invalid cursor '{item}'; expected node:seq"},
                        status=400,
                    )
                nid, seq_str = item.split(":", 1)
                nid = nid.strip()
                try:
                    seq = int(seq_str.strip())
                except ValueError:
                    return web.json_response(
                        {"ok": False, "error": f"cursor sequence for '{nid}' must be an integer"},
                        status=400,
                    )
                if nid in requested:
                    requested[nid] = seq

        async def fetch_events(nid: str) -> Tuple[str, bool, int, list]:
            since = requested[nid]
            if nid == self.node_id:
                return nid, True, self.status_api.events.last_seq, self.status_api.events.since(since)
            url = f"{self.nodes[nid]['url']}/events?since={since}"
            try:
                timeout = aiohttp.ClientTimeout(total=self.peer_timeout)
                async with self._session.get(url, timeout=timeout) as resp:
                    data = await resp.json(content_type=None)
                    if resp.status != 200 or not isinstance(data, dict):
                        return nid, False, since, []
                    return nid, True, int(data.get("last_seq", since)), list(data.get("events", []))
            except (asyncio.TimeoutError, aiohttp.ClientError, ValueError, OSError):
                return nid, False, since, []

        results = await asyncio.gather(*(fetch_events(nid) for nid in self.nodes))
        merged: list = []
        cursors_out: Dict[str, int] = {}
        unreachable: List[str] = []
        for nid, ok, last_seq, evs in results:
            cursors_out[nid] = last_seq
            if ok:
                for ev in evs:
                    merged.append({**ev, "node": nid})
            else:
                unreachable.append(nid)

        merged.sort(key=lambda e: (e.get("ts", ""), e.get("node", ""), e.get("seq", 0)))
        return web.json_response({
            "events": merged,
            "cursors": cursors_out,
            "unreachable": unreachable,
        })

    async def get_cluster_state(self, request: web.Request) -> web.Response:
        target_node = request.query.get("target_node") or None
        if target_node is not None and target_node not in self.nodes:
            return web.json_response({"ok": False, "error": f"unknown target_node '{target_node}'"}, status=400)
        local_flag = request.query.get("local")
        path_qs = "/state?local=1" if local_flag else "/state"
        status, data, location = await self._proxy_client_request(
            method="GET",
            path_qs=path_qs,
            body=None,
            target_node=target_node,
            follow_redirects=not bool(local_flag),
            request=request,
        )
        headers = {"Location": location} if location else None
        return web.json_response(data, status=status, headers=headers)

    async def post_cluster_dispatch(self, request: web.Request) -> web.Response:
        return await self._handle_cluster_write(request, "/dispatch")

    async def post_cluster_release(self, request: web.Request) -> web.Response:
        return await self._handle_cluster_write(request, "/release")

    async def _handle_cluster_write(self, request: web.Request, path: str) -> web.Response:
        try:
            raw = await request.json()
        except ValueError:
            return web.json_response({"ok": False, "error": "body must be JSON"}, status=400)
        if not isinstance(raw, dict):
            return web.json_response({"ok": False, "error": "body must be a JSON object"}, status=400)

        body = dict(raw)
        target_node = body.pop("target_node", None)
        follow_redirects = body.pop("follow_redirects", True)

        if target_node is not None and target_node not in self.nodes:
            return web.json_response(
                {"ok": False, "error": f"unknown target_node '{target_node}'; expected one of {list(self.nodes)}"},
                status=400,
            )
        if not isinstance(follow_redirects, bool):
            return web.json_response(
                {"ok": False, "error": "field 'follow_redirects' must be true or false"},
                status=400,
            )

        status, data, location = await self._proxy_client_request(
            method="POST",
            path_qs=path,
            body=body,
            target_node=target_node,
            follow_redirects=follow_redirects,
            request=request,
        )
        headers = {"Location": location} if location else None
        return web.json_response(data, status=status, headers=headers)

    async def post_cluster_node_admin(self, request: web.Request) -> web.Response:
        nid = request.match_info["node_id"]
        action = request.match_info["action"]
        if nid not in self.nodes:
            return web.json_response(
                {"ok": False, "error": f"unknown node '{nid}'; expected one of {list(self.nodes)}"},
                status=400,
            )
        if action not in ADMIN_ACTIONS:
            return web.json_response(
                {"ok": False, "error": f"unknown admin action '{action}'; expected one of {list(ADMIN_ACTIONS)}"},
                status=400,
            )
        body = await read_body(request)
        status, data = await self._call_node_admin(nid, action, body)
        return web.json_response(data, status=status)

    async def post_cluster_delay(self, request: web.Request) -> web.Response:
        body = await read_body(request)
        ms = body.get("ms")
        if not isinstance(ms, int) or isinstance(ms, bool) or ms < 0:
            return web.json_response(
                {"ok": False, "error": "field 'ms' must be a non-negative integer"},
                status=400,
            )

        async def apply_delay(nid: str) -> Tuple[str, dict]:
            status, data = await self._call_node_admin(nid, "delay", {"ms": ms})
            return nid, {"status": status, **data}

        pairs = await asyncio.gather(*(apply_delay(nid) for nid in self.nodes))
        results = dict(pairs)
        return web.json_response({"ok": True, "ms": ms, "results": results})

    async def post_cluster_heal(self, request: web.Request) -> web.Response:
        snapshot = await self._collect_cluster_status(request)
        results = await self._heal_all_links(snapshot)
        return web.json_response({"ok": True, "results": results})

    async def _heal_all_links(self, snapshot: dict) -> dict:
        results: Dict[str, dict] = {}
        tasks = []

        async def unblock(nid: str, peer: str) -> Tuple[str, str, int, dict]:
            status, data = await self._call_node_admin(nid, "link", {"peer": peer, "blocked": False})
            return nid, peer, status, data

        for entry in snapshot["nodes"]:
            nid = entry["id"]
            if not entry["reachable"] or not entry["status"]:
                results[nid] = {"ok": False, "error": entry["error"], "unblocked": []}
                continue
            results[nid] = {"ok": True, "unblocked": []}
            for peer, info in entry["status"].get("peers", {}).items():
                if info.get("blocked"):
                    tasks.append(unblock(nid, peer))

        if tasks:
            for nid, peer, status, data in await asyncio.gather(*tasks):
                if status == 200 and data.get("ok"):
                    results[nid]["unblocked"].append(peer)
                else:
                    results[nid]["ok"] = False
                    results[nid]["error"] = data.get("error", f"HTTP {status}")
        return results

    async def post_cluster_reset(self, request: web.Request) -> web.Response:
        restarted: List[str] = []
        healed: List[str] = []
        delay_reset: List[str] = []
        released: List[str] = []
        errors: List[str] = []

        snapshot = await self._collect_cluster_status(request)

        # 1. Heal all blocked links on reachable nodes
        heal_results = await self._heal_all_links(snapshot)
        for nid, res in heal_results.items():
            for peer in res.get("unblocked", []):
                healed.append(f"{nid}->{peer}")
            if not res.get("ok") and res.get("error"):
                errors.append(f"heal {nid}: {res['error']}")

        # 2. Reset delay to 0 ms on all reachable nodes
        async def reset_delay(nid: str) -> Tuple[str, int, dict]:
            status, data = await self._call_node_admin(nid, "delay", {"ms": 0})
            return nid, status, data

        reachable_ids = [entry["id"] for entry in snapshot["nodes"] if entry["reachable"]]
        for nid, status, data in await asyncio.gather(*(reset_delay(nid) for nid in reachable_ids)):
            if status == 200 and data.get("ok"):
                delay_reset.append(nid)
            else:
                errors.append(f"delay {nid}: {data.get('error', f'HTTP {status}')}")

        # 3. Restart all crashed reachable nodes
        crashed_ids = [
            entry["id"]
            for entry in snapshot["nodes"]
            if entry["reachable"] and entry["status"] and entry["status"].get("crashed")
        ]

        async def restart_node(nid: str) -> Tuple[str, int, dict]:
            status, data = await self._call_node_admin(nid, "restart", {})
            return nid, status, data

        if crashed_ids:
            for nid, status, data in await asyncio.gather(*(restart_node(nid) for nid in crashed_ids)):
                if status == 200 and data.get("ok"):
                    restarted.append(nid)
                else:
                    errors.append(f"restart {nid}: {data.get('error', f'HTTP {status}')}")

        # 4. Wait up to 4.0s for a single active leader
        leader: Optional[str] = None
        deadline = time.monotonic() + 4.0
        while True:
            cur = await self._collect_cluster_status(request)
            if cur["leader_id"] is not None:
                leader = cur["leader_id"]
                break
            if time.monotonic() >= deadline:
                leader = self._pick_best_leader_from_snapshot(cur)
                break
            await asyncio.sleep(0.15)

        if leader is None:
            errors.append("no active leader available to reset cluster state")
            return web.json_response({
                "ok": False,
                "restarted": restarted,
                "healed": healed,
                "delay_reset": delay_reset,
                "released": released,
                "cleared_incidents": 0,
                "reset_index": None,
                "errors": errors,
            })

        # 5. Forward POST /admin/reset_state (auto-following 307) to commit Raft RESET
        req_id = f"reset-{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}"
        r_code, r_data, _ = await self._proxy_client_request(
            method="POST",
            path_qs="/admin/reset_state",
            body={"request_id": req_id},
            target_node=leader,
            follow_redirects=True,
            request=request,
        )
        cleared_incidents = 0
        reset_index: Optional[int] = None
        if r_code == 200 and r_data.get("ok"):
            released = list(r_data.get("released_units", []))
            cleared_incidents = int(r_data.get("cleared_incidents", 0))
            reset_index = r_data.get("index")
        else:
            errors.append(f"reset_state: {r_data.get('error', f'HTTP {r_code}')}")

        # 6. Wait briefly (up to ~1s) for all reachable active nodes to apply the RESET entry
        if reset_index is not None:
            apply_deadline = time.monotonic() + 1.0
            while time.monotonic() < apply_deadline:
                cur = await self._collect_cluster_status(request)
                active = [
                    e for e in cur["nodes"]
                    if e["reachable"] and e["status"] and not e["status"].get("crashed")
                ]
                if active and all(e["status"].get("last_applied", 0) >= reset_index for e in active):
                    break
                await asyncio.sleep(0.05)

        return web.json_response({
            "ok": len(errors) == 0,
            "restarted": restarted,
            "healed": healed,
            "delay_reset": delay_reset,
            "released": released,
            "cleared_incidents": cleared_incidents,
            "reset_index": reset_index,
            "errors": errors,
        })


async def _safe_json(resp: aiohttp.ClientResponse) -> dict:
    try:
        data = await resp.json(content_type=None)
        if isinstance(data, dict):
            return data
        return {"ok": resp.status < 400, "data": data}
    except ValueError:
        text = await resp.text()
        return {"ok": False, "error": text or f"HTTP {resp.status}"}
