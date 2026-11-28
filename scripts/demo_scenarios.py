"""Demo scenarios A to E (M8): drive a running cluster through the HTTP API and print what happens.

Start the cluster first (locally: uv run python scripts/run_local_cluster.py, or one node per VM),
then in another terminal:

    uv run python scripts/demo_scenarios.py status       # table of all nodes
    uv run python scripts/demo_scenarios.py A            # race: more ALS calls than ALS units
    uv run python scripts/demo_scenarios.py B            # crash the leader
    uv run python scripts/demo_scenarios.py C            # restart the crashed node, it catches up
    uv run python scripts/demo_scenarios.py D            # partition: isolate the leader
    uv run python scripts/demo_scenarios.py E            # heal the partition, logs converge
    uv run python scripts/demo_scenarios.py all          # A to E in order, Enter between steps
    uv run python scripts/demo_scenarios.py reset        # release all busy units

Use --config config.vm.json when the nodes run on the three VMs.
"""
import argparse
import itertools
import json
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

NODES = {}  # node ID -> base URL, filled from the config file in main()
ID_COUNTER = itertools.count(1)


# ---------------------------------------------------------------- HTTP helpers


def http(method, url, body=None, timeout=5.0):
    """Send one request and return (status code, JSON reply). Network errors give (None, {...})."""
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        if e.code == 307:  # follower redirects us to the leader: urllib does not follow it for POST
            return 307, {"location": e.headers["Location"]}
        return e.code, json.loads(e.read() or b"{}")
    except (urllib.error.URLError, OSError) as e:
        return None, {"error": f"unreachable: {e}"}


def client_post(node, path, body):
    """POST a client request to a node and follow one redirect to the leader, like a real client."""
    code, reply = http("POST", NODES[node] + path, body)
    if code == 307:
        print(f"    {node} is a follower -> redirected to {reply['location']}")
        code, reply = http("POST", reply["location"], body)
    return code, reply


def status(node):
    code, reply = http("GET", NODES[node] + "/status", timeout=2.0)
    return reply if code == 200 else None


def admin(node, action, body=None):
    code, reply = http("POST", f"{NODES[node]}/admin/{action}", body or {})
    print(f"    admin {action} on {node}: {code} {reply}")
    return code


# ---------------------------------------------------------------- reading cluster state


def leaders(exclude=()):
    """Nodes that are running (not crashed) and think they are the leader."""
    result = []
    for node in NODES:
        s = status(node)
        if node not in exclude and s and not s["crashed"] and s["role"] == "LEADER":
            result.append(node)
    return result


def wait_for_leader(exclude=(), timeout=15.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        found = leaders(exclude)
        if len(found) == 1:
            return found[0]
        time.sleep(0.3)
    sys.exit("no single leader found; is the cluster running?")


def print_table():
    print(f"    {'node':<10}{'role':<11}{'term':>5}  {'leader':<10}{'commit':>7}{'applied':>8}  {'busy units':<11}notes")
    for node in NODES:
        s = status(node)
        if s is None:
            print(f"    {node:<10}unreachable")
            continue
        busy = sum(1 for u in s["units"].values() if u["status"] == "BUSY")
        notes = []
        if s["crashed"]:
            notes.append("CRASHED")
        blocked = [p for p, info in s["peers"].items() if info["blocked"]]
        if blocked:
            notes.append("blocked: " + ",".join(blocked))
        if s["delay_ms"]:
            notes.append(f"delay {s['delay_ms']}ms")
        print(
            f"    {node:<10}{s['role']:<11}{s['term']:>5}  {str(s['leader_id']):<10}"
            f"{s['commit_index']:>7}{s['last_applied']:>8}  {busy:<11}{' '.join(notes)}"
        )


def new_id(prefix):
    """Unique request/incident IDs, so the script can be run many times against the same cluster.
    The counter keeps IDs different even when several threads ask in the same second."""
    return f"{prefix}-{int(time.time())}-{next(ID_COUNTER)}"


def dispatch(node, location, priority):
    body = {
        "request_id": new_id("req"),
        "incident_id": new_id("INC"),
        "location": location,
        "priority": priority,
    }
    return client_post(node, "/dispatch", body)


def show_dispatch(label, code, reply):
    if code == 200:
        print(f"    {label}: ACCEPTED -> {reply['unit_id']} (eta {reply['eta_minutes']} min)")
    else:
        print(f"    {label}: {code} {reply.get('error')}")


# ---------------------------------------------------------------- scenarios


def reset():
    """Release every busy unit, so each demo starts from a free fleet."""
    leader = wait_for_leader()
    code, state = http("GET", NODES[leader] + "/state")
    busy = [uid for uid, u in state["units"].items() if u["status"] == "BUSY"]
    for uid in busy:
        client_post(leader, "/release", {"request_id": new_id("rel-" + uid), "unit_id": uid})
    print(f"    released {len(busy)} busy unit(s)")


def scenario_a():
    print("A. Race: two dispatchers want the same ambulance at the same moment.")
    print("   Exactly one succeeds, and every node shows the same result.")
    reset()
    leader = wait_for_leader()
    # Setup: send the ALS units of Tampere and Turku out, so the only free ALS is HEL-AMB-3
    for zone in ("TAM", "TUR"):
        show_dispatch(f"setup: high-priority call in {zone}", *dispatch(leader, zone, "high"))

    # Two dispatchers, each talking to a different node, send a high-priority Helsinki call at once.
    # Both calls need ALS, so both can only be served by HEL-AMB-3.
    dispatchers = [node for node in NODES if node != leader][:1] + [leader]
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(dispatch, node, "HEL", "high") for node in dispatchers]
        results = [f.result() for f in futures]
    for node, (code, reply) in zip(dispatchers, results):
        show_dispatch(f"dispatcher at {node}", code, reply)
    winners = [reply["unit_id"] for code, reply in results if code == 200]
    print(f"    exactly one succeeded: {len(winners) == 1}  (unit {winners[0] if winners else '-'})")

    time.sleep(1)  # let followers apply the last commits
    tables = []
    for node in NODES:
        s = status(node)
        tables.append({uid: (u["status"], u["incident"]) for uid, u in s["units"].items()})
    print(f"    all nodes show the same fleet table: {all(t == tables[0] for t in tables)}")
    print_table()


def scenario_b():
    print("B. Leader crash: the leader stops, the remaining nodes elect a new leader with a higher term.")
    old = wait_for_leader()
    old_term = status(old)["term"]
    print_table()
    admin(old, "crash")
    new = wait_for_leader(exclude=[old])
    print(f"    new leader {new}, term {status(new)['term']} (was {old} in term {old_term})")
    show_dispatch("dispatch after failover", *dispatch(new, "TAM", "low"))
    print_table()


def scenario_c():
    print("C. Restart: the crashed node reloads term, vote and log from disk and catches up.")
    crashed = [node for node in NODES if (status(node) or {}).get("crashed")]
    if not crashed:
        print("    no crashed node; run scenario B first")
        return
    for node in crashed:
        admin(node, "restart")
    leader = wait_for_leader()
    target = status(leader)["commit_index"]
    for _ in range(50):
        if all(status(node)["last_applied"] >= target for node in crashed):
            break
        time.sleep(0.3)
    print(f"    leader commit index {target}; restarted node(s) caught up")
    print_table()


def scenario_d():
    print("D. Partition: the leader is cut off from all other nodes.")
    print("   The majority side elects a new leader; the isolated old leader cannot commit.")
    old = wait_for_leader()
    for peer in NODES:
        if peer != old:
            admin(old, "link", {"peer": peer, "blocked": True})
    new = wait_for_leader(exclude=[old])
    print(f"    majority side elected {new}")
    show_dispatch("dispatch on the majority side", *dispatch(new, "TUR", "low"))
    print(f"    dispatch on the isolated old leader {old} (waits for a majority that never answers)...")
    code, reply = http("POST", NODES[old] + "/dispatch", {
        "request_id": new_id("req"), "incident_id": new_id("INC-LOST"), "location": "HEL", "priority": "low",
    })
    show_dispatch("dispatch on the minority side", code, reply)
    print_table()


def scenario_e():
    print("E. Heal: links are restored, the old leader sees the higher term and steps down,")
    print("   its uncommitted entry is overwritten, and all logs converge.")
    for node in NODES:
        s = status(node)
        for peer, info in (s["peers"] if s else {}).items():
            if info["blocked"]:
                admin(node, "link", {"peer": peer, "blocked": False})
    leader = wait_for_leader()
    for _ in range(50):
        commits = {status(node)["commit_index"] for node in NODES}
        if len(commits) == 1:
            break
        time.sleep(0.3)
    lost = [inc for inc in status(leader)["incidents"] if inc.startswith("INC-LOST")]
    print(f"    single leader {leader}; uncommitted minority incidents in the state: {lost or 'none'}")
    print_table()


SCENARIOS = {"A": scenario_a, "B": scenario_b, "C": scenario_c, "D": scenario_d, "E": scenario_e}


def main():
    parser = argparse.ArgumentParser(description="Run DEDS demo scenarios against a running cluster")
    parser.add_argument("scenario", choices=["status", "reset", "all", *SCENARIOS])
    parser.add_argument("--config", default="config.local.json")
    args = parser.parse_args()

    with open(args.config) as f:
        for node, info in json.load(f)["nodes"].items():
            NODES[node] = f"http://{info['host']}:{info['port']}"

    if args.scenario == "status":
        print_table()
    elif args.scenario == "reset":
        reset()
    elif args.scenario == "all":
        for i, run in enumerate(SCENARIOS.values()):
            if i > 0:
                input("\n--- press Enter for the next scenario ---\n")
            run()
    else:
        SCENARIOS[args.scenario]()


if __name__ == "__main__":
    main()
