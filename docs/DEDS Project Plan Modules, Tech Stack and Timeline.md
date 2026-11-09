# DEDS Project Plan: Modules, Tech Stack and Timeline

Distributed Emergency Dispatch System (DEDS), Distributed Systems Project 2026. Prepared 9 November 2026. Submission deadline: 10 December 2026.

## 1. Project summary

DEDS is a replicated dispatch service for emergency ambulances. Several server nodes keep one shared fleet state (which ambulance is free or busy, and which incident it serves). The nodes use the Raft consensus algorithm so that they agree on one leader and on one ordered history of changes. No ambulance can ever be assigned to two incidents, even when two operators send requests at the same time or a node crashes.

The focus is on the server side and the distribution features, as the course requires. The user interface is only a thin console used for the demonstration.

### How DEDS covers the course requirements

| Course requirement | How DEDS covers it | Where it lives |
| --- | --- | --- |
| Shared distributed state | Fleet table and incident records replicated on every node | M5 State machine |
| Synchronization and consistency | Replicated log, commit after majority, deterministic apply | M3, M5 |
| Consensus | Leader election and majority commit | M2, M3 |
| Fault tolerance | Leader crash leads to a new election; restarted nodes recover from disk and catch up; a minority partition cannot commit | M2, M3, M4, M8 |
| Scalability (discussed in report) | One Raft group per region; cluster sizes 3, 4 and 5 shown in the prototype | M9, report |
| Logging of important events | Structured log on every node plus a live event stream | M1, M7 |
| Three separate machines with own IP | One node per VM, message passing over the network | M0, M11 |

## 2. Architecture

The prototype has three server nodes. Every node runs the same program and can act as leader or follower. Each node talks to both other nodes, so every node has at least two communication partners.

| Node label | Machine | Role at start |
| --- | --- | --- |
| Helsinki | VM 1 (own IP, to be filled in) | Becomes leader through election |
| Tampere | VM 2 (own IP, to be filled in) | Follower |
| Turku | VM 3 (own IP, to be filled in) | Follower |

The course provides svm-11.cs.helsinki.fi, svm-11-2.cs.helsinki.fi and svm-11-3.cs.helsinki.fi for testing. The city names are only labels. The addresses 10.0.0.x used in the mockup are placeholders and must be replaced by the real IPs. Running all three nodes as containers on one computer is not allowed.

Three kinds of traffic exist:

1. **Peer traffic** between nodes: Raft messages (RequestVote, AppendEntries and their replies).
2. **Client traffic**: the console or any client sends dispatch requests to any node; followers redirect to the leader.
3. **Admin traffic**: fault-injection commands used for the demo (crash, restart, cut link, delay).

The client only reaches the system through one node at a time, so the client is not counted as one of the three required nodes.

## 3. Technology stack

The machines provided by the course give no root access and do not allow containers. The stack is therefore chosen to run in a normal user account with as few dependencies as possible. These are recommendations. The team makes the final decision, and each decision with its reason must be written into the report, as the course requires.

| Layer | Choice | Why |
| --- | --- | --- |
| Language | Python 3 with asyncio | Recommended by the course, quick to write, and runs without root. Check the installed version on the svm machines first. |
| Node HTTP server and client | aiohttp | One library for both the server side and the calls between nodes; supports streaming for the event feed. |
| Message format | JSON over HTTP | Easy to read, easy to debug with curl, easy for the browser frontend. |
| Persistence | Append-only log file (one JSON entry per line, flushed with fsync) and a small metadata file for current term and vote, written atomically | No database to install; matches how Raft needs durable storage. |
| Logging | Python logging with JSON lines, one file per node, plus an in-memory buffer streamed to the console | Meets the logging requirement and feeds the event feed. |
| Frontend | Single static HTML and JavaScript page (already prototyped), served by the nodes | No build tools; the same file works against the simulator and the real nodes. |
| Fault injection | Software layer inside each node (drop or delay messages per peer, crash mode) | Tools such as traffic shaping need root, which is not available. A real kill of the process can still be used as an extra demo. |
| Testing | pytest with pytest-asyncio, plus shell scripts using curl | Automates the consistency checks and the scenarios. |
| Load measurement | Own asyncio load generator writing CSV results | Gives latency and throughput numbers for the report. |
| Version control | Git on GitHub or version.helsinki.fi | Teachers must be able to access the repository. |
| Deployment | git pull on each VM, a start script, tmux for long-running processes | Simple and works without root. |
| Reports and diagrams | Docs for the report, a diagram tool (for example draw.io or Mermaid) for architecture and message flow | Needed for the design plan and the final report. |

Things to verify on day one:

- Which Python version is installed on each svm machine, and whether pip install works in a virtual environment.
- Whether the machines can reach each other on the chosen ports (use ports above 1024, for example 8001 to 8005) and whether you need the university network or VPN.
- Whether the browser can reach all three nodes. If it can, the nodes need to send CORS headers so the page can call them.

## 4. Backend modules

Each module depends only on the ones before it. Test each module before moving on.

| Module | Input to Output | Main tasks | Done when |
| --- | --- | --- | --- |
| M0 Setup | Machines, repo, decisions to repo skeleton, config file, start script | Create repo and add teachers; write config with node IDs, IPs, ports; write run script; record language and protocol decisions | Each VM runs the program and can reach the other two |
| M1 Messaging and logging | Message (type, from, to, payload) to delivered message and log line | Define the message format; write send and receive with timeouts; write the logger | All three nodes exchange hello messages and log them with timestamps |
| M2 Persistence and leader election | Term, vote, timeouts, RequestVote messages to one leader per term and heartbeats | Save and load term and vote; random election timeout; vote rules; leader heartbeats; step down on higher term | Start three nodes and a leader appears; kill it and a new leader appears with a higher term |
| M3 Log replication | Client command at the leader, AppendEntries to entry on all nodes and advanced commit index | Append entry; send AppendEntries with previous index and term check; back up on mismatch; advance commit at majority; add a no-op entry on election; commit only entries of the current term | Logs are identical on all nodes; a lagging node catches up; a minority cannot commit |
| M4 Disk log (WAL) | Log entries to the same entries after restart | Write entries before replying; replay at startup; truncate conflicting uncommitted entries | Kill and restart a node and its log and term are unchanged |
| M5 State machine | Committed entries in order to the fleet table (9 ambulances) and incident records | Define commands (ASSIGN, RELEASE); deterministic apply; reject assignment of a busy unit | Two conflicting assignments give the same accept and reject result on every node |
| M6 Client API | HTTP request with request ID to reply after commit, or redirect | Endpoints for dispatch, release and read state; follower returns 307 to the leader; remember request IDs to avoid duplicates | A retried request does not create a second assignment |
| M7 Status and event stream | Status request to JSON with role, term, vote, commit and last index, timer, log, fleet and recent events | Status endpoint; event feed endpoint; CORS headers | The console shows live data from the real nodes |
| M8 Fault injection | Admin command to simulated fault | Crash and restart mode; cut or heal link to a peer; add delay; scripts for scenarios A to E | Each scenario runs from a button or script |
| M9 Cluster size | Larger peer list to working cluster of 4 and 5 nodes | Make majority size depend on the peer list; run extra node processes; verify elections and commits at each size | Leader election and commits work at 3, 4 and 5 nodes |
| M10 Testing | Repeated faults during writes to test report | Automate checks: one leader per term, matching logs, no double assignment; test partition rejoin | Tests pass repeatedly |
| M11 Evaluation and packaging | Load generator and cluster to numbers and final README | Measure commit latency, throughput and election time at each size; write README with node and IP table | Results table ready and repo instructions work on a clean machine |

### Peer and client interface

Peer messages: RequestVote, VoteReply, AppendEntries, AppendReply.

Client and console endpoints: dispatch, release, state, status and the event stream.

Admin endpoints: crash, restart, block or unblock a peer link, and set message delay.

The exact JSON fields must be fixed in the design plan and kept identical in the code and the report.

## 5. Frontend features

The frontend stays thin. The interactive prototype already exists and runs against a simulator. To connect it to the real cluster, the simulator calls are replaced by calls to the nodes (M6, M7, M8).

- Header: target node, term, number of active nodes, cluster health, delay setting.
- Topology graph: nodes by role, packet animation from real events, click a link to cut it.
- Scenario buttons A to E: race condition, crash leader, restart node, partition leader, heal links.
- Dispatch form for creating an incident.
- Node cards: role, term, vote, commit and last index, timer, log entries, crash and restart button.
- Fleet table for the 9 ambulances with dispatch and release.
- Event feed from all nodes.
- Result messages for success, rejection and redirect.

## 6. Timeline: 9 November to 10 December 2026

Plan to finish by 9 December so the last day is a buffer.

| Week | Dates | Goals | Output |
| --- | --- | --- | --- |
| 1 | 9 to 15 Nov | Decide language and protocol; create repo; check the machines and ports; write the design plan; build M0 and M1 | Design plan submitted; three nodes exchange messages |
| 2 | 16 to 22 Nov | M2, M3 and M4: election, replication and disk log | Leader election works; a log entry reaches all three nodes |
| 3 | 23 to 29 Nov | M5 to M8: state machine, client API, status stream, fault injection; connect the frontend | Full demo of scenarios A to E on the three VMs |
| 4 | 30 Nov to 6 Dec | M9 and M10: 4 and 5 nodes, automated tests; start M11 measurements and the report | Feature freeze on Friday 4 Dec; test results |
| 5 | 7 to 10 Dec | Final measurements, demo video or rehearsal, report, AI usage section, README | Everything submitted by 9 Dec; 10 Dec as a buffer |

The course description lists 15 November as the design plan deadline. Check Moodle to confirm the date, because it falls on a Sunday this year and may be an old date. If it applies, the design plan must be done in the first week.

### Suggested split for three people

| Person | Modules |
| --- | --- |
| Person 1 | M2, M3, M4 (Raft core) |
| Person 2 | M1, M5, M6, M9 |
| Person 3 | M7, M8, M10, M11&#32; |
| Person 4 | frontend |

M0, the design plan, the demo and the report are shared. Keep a note of who did what for the work division section of the report.

## 7. Deliverables checklist

| Deliverable | Points | What it must contain |
| --- | --- | --- |
| Design plan (PDF in Moodle) | up to 4 | Team names; topic paragraph; architecture figure; node roles; message descriptions; a large-scale view of the system |
| Demo or video (max 5 minutes for video) | 3 | System setup, all key functions, scaling from 3 to 5 nodes |
| Source code in repository | 3 | Readable code with comments; clear mapping from the report to the code; teachers have access |
| Final report | 15 | Cover page and table of contents; goals; design and where it is in the code; global state, consistency, consensus and fault tolerance with reasons; scalability; performance numbers; lessons learned; AI usage report; group contributions |

AI use must be documented clearly, including prompts where AI produced material. The team makes all design decisions and AI is used only as a consultant.

## 8. Scalability and performance discussion (for the report)

- Think big: a national service would run one Raft group per region or shard, each with its own leader, so that load spreads out and a failure affects only one region.
- A single Raft group is limited by the leader, which handles every write. Batching entries and pipelining messages are the main ways to raise throughput.
- More nodes per group make the majority larger and raise commit latency, while improving fault tolerance (3 nodes tolerate 1 failure, 5 nodes tolerate 2).
- Reads can be served by the leader for strong consistency or by followers when slightly stale data is acceptable.
- Metrics to measure in the prototype: commit latency, throughput, and election time after a leader crash, at 3, 4 and 5 nodes.

## 9. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Ports or network between the svm machines are blocked | Test connectivity in week 1 before writing any Raft code |
| Raft bugs take longer than planned | Build and test election before replication; write the consistency tests early |
| Frontend consumes time that should go to the backend | Reuse the existing page; add only what the demo needs |
| Demo fails live | Scripted scenarios; a recorded backup video |
| Report and AI usage notes left to the end | Write notes weekly; each person records their own AI usage as they go |
| Uneven workload | Track tasks weekly and agree on any percentage split before the final report |
