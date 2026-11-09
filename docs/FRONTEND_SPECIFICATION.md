# Frontend UI/UX Specification: Distributed Emergency Dispatch System (DEDS)
**Target: Single-Page Mission Control & Consensus Dashboard**
**Purpose: Comprehensive Figma Design Blueprint for UI/UX Designer**

---

## 1. Executive Summary & UI Concept

The **Distributed Emergency Dispatch System (DEDS)** is a mission-critical, fault-tolerant dispatch platform powered by a 3-node Raft consensus cluster. The frontend serves dual purposes:
1. **Real-World Emergency Dispatch Console**: Managing active emergencies (incidents) and allocating rescue fleets (ambulances, fire engines, police units) with zero risk of double booking.
2. **Distributed Systems Live Visualizer & Chaos Lab**: Demonstrating distributed consensus, live Raft log replication across 3 VMs, leader elections, and real-time fault injection for course grading and 5-minute video demos.

### The Single-Page Layout Concept
The entire UI is built as a **Single-Page Mission Control Dashboard (1440px / 1920px desktop viewport)** with a high-density, real-time dark theme. All vital systems (Cluster Health, Fleet, Incidents, Replicated Log, Chaos Bar) are visible on one cohesive canvas without page refreshes, using modals/drawers for detail views and action forms.

---

## 2. Design System & Style Tokens (For Figma Styles)

### 2.1 Theme & Aesthetics
- **Aesthetic**: Tactical Mission Control / Real-Time Operations Center (Cyber/Dark HUD style, high contrast, clean typography, low visual clutter).
- **Surface Elevation**:
  - `Background Base`: `#0B0F19` (Deep Obsidian Navy)
  - `Card / Panel Surface`: `#111827` (Charcoal Slate)
  - `Card Hover / Elevated`: `#1F2937`
  - `Border / Divider`: `#374151` (Subtle 1px borders)
  - `Accent Border (Active)`: `#3B82F6` (Electric Blue)

### 2.2 Color Palette & Semantic Tokens
| Role / Semantic | Color Hex | Usage |
| :--- | :--- | :--- |
| **Leader Node** | `#10B981` (Emerald Green) | Active cluster leader, healthy quorum, successful action |
| **Follower Node** | `#3B82F6` (Electric Blue) | Replicated followers in sync, normal state |
| **Candidate Node** | `#F59E0B` (Amber Gold) | Nodes during election / voting phase |
| **Crashed / Offline** | `#EF4444` (Vivid Crimson) | Killed node, disconnected VM, error toast |
| **Invariant Warning / Race** | `#EC4899` (Magenta/Rose) | Prevented double-booking attempt, conflict rejection |
| **Critical Incident** | `#DC2626` (Red Badge) | Code-Red emergency (Mass casualty, structural fire) |
| **High Incident** | `#F97316` (Orange Badge) | Serious incident (Multi-vehicle collision) |
| **Medium / Low** | `#FBBF24` / `#10B981` | Minor medical / welfare check |
| **Available Unit** | `#10B981` (Green Pill) | Unit ready for dispatch |
| **Busy Unit** | `#F59E0B` (Amber Pill) | Unit actively assigned to an incident |

### 2.3 Typography
- **Primary Interface Font**: `Inter` or `Plus Jakarta Sans` (Clean, legible tabular numbers).
- **Code / Telemetry Font**: `JetBrains Mono` or `Fira Code` (For Node IDs, Log Indices, Terms, RPC payloads).

---

## 3. High-Level Spatial Wireframe Layout

```
+-------------------------------------------------------------------------------------------------------------+
| [TOP NAVBAR]  Logo: DEDS Mission Control | Cluster: 3/3 Healthy | Term: 4 | Leader: Node-1 | SSE: Connected  |
+-------------------------------------------------------------------------------------------------------------+
| [ROW 1: RAFT CLUSTER TOPOLOGY (3 Nodes)]                                                                   |
| +-----------------------------+ +-----------------------------+ +-----------------------------+             |
| | Node 1 (svm-11 CS VM)       | | Node 2 (svm-11-2 CS VM)     | | Node 3 (svm-11-3 CS VM)     |             |
| | [LEADER BADGE - Pulsing]    | | [FOLLOWER BADGE]            | | [FOLLOWER BADGE]            |             |
| | Term: 4 | Last Idx: 18      | | Term: 4 | Last Idx: 18      | | Term: 4 | Last Idx: 18      |             |
| | Commit: 18 | Ping: 1.2ms    | | Commit: 18 | Ping: 2.1ms    | | Commit: 18 | Ping: 1.8ms    |             |
| | [⚡ Kill] [🔄 Restart]       | | [⚡ Kill] [🔄 Restart]       | | [⚡ Kill] [🔄 Restart]       |             |
| +-----------------------------+ +-----------------------------+ +-----------------------------+             |
+-------------------------------------------------------------------------------------------------------------+
| [ROW 2: MAIN DUAL DISPATCH CONSOLE]                                                                         |
| +-----------------------------------------------+ +---------------------------------------------------------+ |
| | ACTIVE EMERGENCY INCIDENTS (60% Width)        | | RESCUE FLEET STATUS (40% Width)                         | |
| | Header: [Filters: All/Open] [+ New Incident]  | | Header: Total: 6 | Available: 4 | Busy: 2               | |
| | --------------------------------------------- | | ------------------------------------------------------- | |
| | [INC-101] Structure Fire - Länsisatama        | | [AMB-01]  Type: Ambulance   | [BUSY -> INC-101]   [Free] | |
| | Severity: CRITICAL | Assigned: AMB-01, FIRE-02| | [AMB-02]  Type: Ambulance   | [AVAILABLE]      [Dispatch] | |
| | Status: [ASSIGNED] | [Assign Unit] [Resolve]  | | [FIRE-01] Type: Fire Engine | [AVAILABLE]      [Dispatch] | |
| | --------------------------------------------- | | [FIRE-02] Type: Fire Engine | [BUSY -> INC-101]   [Free] | |
| | [INC-102] Cardiac Arrest - Kamppi Station     | | [POL-01]  Type: Police Car  | [AVAILABLE]      [Dispatch] | |
| | Severity: HIGH | Status: [OPEN]               | | [POL-02]  Type: Police Car  | [AVAILABLE]      [Dispatch] | |
| | [Assign Unit Modal Button]                    | |                                                         | |
| +-----------------------------------------------+ +---------------------------------------------------------+ |
+-------------------------------------------------------------------------------------------------------------+
| [ROW 3: RAFT REPLICATED LOG & AUDIT STREAM]                                                                 |
| +---------------------------------------------------------------------------------------------------------+ |
| | Live WAL Log Table: Index | Term | Command | Target Unit & Incident | Node 1 | Node 2 | Node 3 | Status   | |
| | ------------------------------------------------------------------------------------------------------- | |
| | #18 | Term 4 | ASSIGN_UNIT     | AMB-01 -> INC-101         | [✓ Synced] | [✓ Synced] | [✓ Synced] | COMMITTED|
| | #17 | Term 4 | REPORT_INCIDENT | INC-102 (Cardiac Arrest)  | [✓ Synced] | [✓ Synced] | [✓ Synced] | COMMITTED|
| | #16 | Term 4 | REGISTER_UNIT   | POL-02 (Base: Kamppi)     | [✓ Synced] | [✓ Synced] | [✓ Synced] | COMMITTED|
| +---------------------------------------------------------------------------------------------------------+ |
+-------------------------------------------------------------------------------------------------------------+
| [ROW 4: INTERACTIVE CHAOS DEMO BAR (FIXED DOCK AT BOTTOM OR BOTTOM PANEL)]                                  |
| [🔥 Simulate Race (Double Booking)] | [💀 Kill Leader] | [⚡ Network Partition] | [🔄 Auto-Failover Demo]    |
+-------------------------------------------------------------------------------------------------------------+
```

---

## 4. Detailed Component & Section Specifications

### Component 1: Top Global Navigation Bar
* **Left**:
  * System Title: `DEDS` logo icon + `Distributed Emergency Dispatch Console`.
  * Environment Badge: `Cluster: CS Helsinki 3-VM Testbed` (`svm-11.cs.helsinki.fi`).
* **Center Telemetry Pills**:
  * **Cluster State**: `🟢 3/3 Nodes Quorum Healthy` (or `🟡 2/3 Degraded`, `🔴 1/3 No Quorum`).
  * **Current Term**: Tag `Term: 4`.
  * **Active Leader**: Tag `Leader: Node-1 (Port 8001)`.
* **Right**:
  * **Live Feed Status**: Blinking green dot `SSE: Connected (15ms latency)`.
  * **Manual Refresh / Poll Interval**: `Live (Auto-Push)` with manual refresh icon.
  * **Leader Switch Selector** (Dropdown to manually test sending requests to Follower nodes to verify automatic 307 Redirection to Leader).

---

### Component 2: 3-Node Raft Cluster Topology Panel
A row of 3 interactive cards representing the 3 independent virtual machines / processes:

* **Node Card Elements (Each Node: Node 1, Node 2, Node 3)**:
  * **Header**: Node Identifier (`Node 1 - svm-11`, `Node 2 - svm-11-2`, `Node 3 - svm-11-3`).
  * **Status Badge**:
    * If Leader: Emerald Green badge with animated radar pulse: `LEADER (Current Term 4)`.
    * If Follower: Solid Blue badge: `FOLLOWER (Voted For: Node 1)`.
    * If Candidate: Amber Yellow badge: `CANDIDATE (Seeking Votes...)`.
    * If Crashed / Killed: Dark Grey / Crimson Border: `OFFLINE / UNREACHABLE`.
  * **Internal Metrics Grid (2x2)**:
    * `Commit Index`: e.g., `18`.
    * `Last Log Index`: e.g., `18`.
    * `Heartbeat Pulse`: e.g., `48ms ago (Every 50ms)`.
    * `Disk WAL Status`: `Synced (state.json, log.jsonl)`.
  * **Quick Process Actions (Interactive buttons on the card)**:
    * `[⚡ Kill Node]` (Sends SIGKILL to test election timeout).
    * `[🔄 Restart Node]` (Spawns node to verify state recovery & log catch-up).
    * `[✂️ Network Partition]` (Drops incoming/outgoing peer traffic).

---

### Component 3: Emergency Incidents Management Panel
The operational heart of emergency dispatchers.

* **Top Toolbar**:
  * Title: `Active Emergency Incidents` with count badge `(2 Active)`.
  * Filters: Segmented pill tabs `[All (3)]` `[Open (1)]` `[Assigned (1)]` `[Resolved (1)]`.
  * Primary Call to Action Button: `+ Report New Incident` (Primary Blue button with plus icon).
* **Incident Card Items**:
  * **Header Row**:
    * Incident ID tag: `INC-101` (Monospace font).
    * Severity Badge: `CRITICAL` (Red background), `HIGH` (Orange), `MEDIUM` (Yellow).
    * Elapsed Time: `04:12 mins ago`.
  * **Body**:
    * Title: `Structure Fire - 4-Story Residential Building`.
    * Location: `Tyynenmerenkatu 11, Länsisatama`.
    * Required Support: `FIRE_TRUCK`, `AMBULANCE`.
  * **Allocated Fleet**:
    * Chips showing linked units: `🚑 AMB-01` `🚒 FIRE-02`.
    * If empty: Yellow dashed outline `⚠️ No Units Assigned Yet`.
  * **Footer Action Buttons**:
    * `[+ Assign Unit]` (Opens modal or dropdown of available units).
    * `[Resolve Incident]` (Releases all assigned units back to AVAILABLE and commits resolution to Raft).
    * `[Audit History]` (Views log entries associated with this incident).

---

### Component 4: Rescue Fleet Management Panel
Visual inventory of all registered emergency response vehicles.

* **Top Toolbar**:
  * Title: `Rescue Fleet` with live counters: `Total: 6 | Available: 4 | Busy: 2`.
  * Quick Action: `[+ Register Unit]` button.
* **Unit List / Cards**:
  * **Unit Card Breakdown**:
    * **Icon**: Vehicle silhouette (Ambulance 🚑, Fire Engine 🚒, Police Car 🚓).
    * **Unit ID & Call Sign**: `AMB-01` (Ambulance Alpha 1).
    * **Station / Base**: `Central Station / Kallio`.
    * **Availability Badge**:
      * `AVAILABLE` (Green pill, ready for dispatch).
      * `BUSY / DISPATCHED` (Amber pill, displays assigned Incident link: `-> INC-101`).
    * **Contextual Action**:
      * If Available: `[Dispatch]` button (triggers assignment flow).
      * If Busy: `[Force Release]` button (triggers `RELEASE_UNIT` command via Raft).

---

### Component 5: Replicated Raft Log & State Machine Audit Visualizer
This table is crucial for the course evaluation because it proves distributed state replication.

* **Header Toolbar**:
  * Title: `Replicated Write-Ahead Log (WAL) & Commit Stream`.
  * Subtext: `Total Committed Entries: 18 | Strict Linearizable Ordering`.
  * Search/Filter: Input field to search by `Request ID` or `Incident ID`.
* **Table Columns**:
  1. `Log Index`: `#18`, `#17`, `#16`...
  2. `Term`: `T4`.
  3. `Command Type`: Badges for `ASSIGN_UNIT`, `REPORT_INCIDENT`, `RELEASE_UNIT`, `REGISTER_UNIT`.
  4. `Command Payload`: Clean summary, e.g. `AMB-01 -> INC-101 (Req: req-9842)`.
  5. `Node 1 (svm-11)`: `✓ Replicated (idx: 18)`.
  6. `Node 2 (svm-11-2)`: `✓ Replicated (idx: 18)`.
  7. `Node 3 (svm-11-3)`: `✓ Replicated (idx: 18)`.
  8. `Commit Status`: `COMMITTED` (Green) or `UNCOMMITTED / PENDING` (Yellow).

---

### Component 6: Interactive Chaos Demonstration Bar (The Demo Dock)
A dedicated, high-visibility control bar at the bottom of the viewport. Designed specifically to run the **5 required demo scenarios in under 5 minutes** during presentation:

1. **`[⚡ Simulate Race Condition]` (Double Booking Invariant Test)**:
   - When clicked, immediately sends two concurrent dispatch requests from two separate client threads targeting the **exact same ambulance** (`AMB-01`) for two different incidents (`INC-101` and `INC-102`).
   - UI instantly triggers the **Race Simulation Modal / Banner** (see below).
2. **`[💀 Kill Leader]`**:
   - Immediately kills the current Leader node process via SIGKILL.
   - Shows the live countdown as Follower election timers fire (~200ms) and a new Leader is elected with `Term: Term + 1`.
3. **`[🔄 Recover & Catch-Up]`**:
   - Spawns the killed node back up.
   - Shows the newly reconnected follower catching up its missing log entries from the current Leader.
4. **`[✂️ Split Quorum (Partition)]`**:
   - Isolates 1 node into a minority partition; demonstrates that writes to the minority partition fail to commit, upholding safety.

---

## 5. Critical Modals & Visual States (To Design in Figma)

### 5.1 Modal 1: "+ Report New Incident"
- **Title**: `File Emergency Incident`.
- **Form Inputs**:
  - `Incident ID`: Auto-generated e.g. `INC-103` (editable if needed).
  - `Incident Type`: Dropdown (`Structure Fire`, `Traffic Accident`, `Medical Emergency`, `Hazardous Material`).
  - `Severity Level`: Segmented Radio Picker:
    - `[Low (Green)]` `[Medium (Yellow)]` `[High (Orange)]` `[Critical (Red)]`.
  - `Location`: Text input (e.g., `Mannerheimintie 14, Kamppi`).
  - `Description`: Multiline textarea.
  - `Required Vehicle Types`: Checkbox pills (`[Ambulance]` `[Fire Engine]` `[Police]`).
- **Footer Buttons**:
  - `[Cancel]` (Ghost)
  - `[Submit Incident & Replicate]` (Primary Blue with lightning icon).

---

### 5.2 Modal 2: "Assign Rescue Unit"
- **Header**: `Dispatch Unit to Incident INC-101 (Structure Fire)`.
- **Unit Selection Table / Radio Cards**:
  - Shows list of units filtered by required type.
  - **Crucial Invariant UI**:
    - **Available Units**: Radio select enabled, glowing green status badge.
    - **Busy Units**: Disabled / Greyed out, red warning badge: `BUSY - Assigned to INC-99 (Ineligible)`.
- **Idempotency Token Display**:
  - `Request ID`: `req-d89f7a...` (shows that client creates unique request UUID for deduplication).
- **Footer Buttons**:
  - `[Cancel]`
  - `[Dispatch Unit]` (Submits proposal to Raft leader).

---

### 5.3 Modal 3: "Race Condition & Invariant Verification View" (STAR DEMO FEATURE)
This is the single most important view for presenting the **Distributed Systems Invariant**:

- **Layout**: Split Side-by-Side Comparison:
  - **Left Box (Request A)**:
    - `Thread A`: Dispatch `AMB-01` -> `INC-101`.
    - `Status`: `200 OK - COMMITTED (Log Index 19)`.
    - `Result`: `SUCCESS - AMB-01 marked BUSY`.
  - **Right Box (Request B)**:
    - `Thread B`: Dispatch `AMB-01` -> `INC-102`.
    - `Status`: `409 CONFLICT - INVARIANT REJECTED`.
    - `Result`: `FAILED - "Unit AMB-01 is already assigned to INC-101. Double booking prevented!"`.
  - **Bottom Banner**:
    - `🛡️ State Machine Invariant Upheld`: `Strict 1-to-1 Unit Assignment Guaranteed across all 3 Replicas`.

---

### 5.4 Toast Notifications & System Alerts
1. **Invariant Conflict Toast**:
   - Crimson / Magenta border: `⛔ Invariant Blocked: Unit AMB-01 is currently BUSY. Assignment rejected.`
2. **Follower Redirection Toast**:
   - Electric Blue banner: `ℹ️ Follower Redirect: Proposal sent to Node-2 was automatically routed to Cluster Leader (Node-1).`
3. **Leader Failover Toast**:
   - Amber alert: `⚡ Leader Node-1 Terminated! Node-2 won election for Term 5 in 194ms.`
4. **Log Replication Success Toast**:
   - Emerald Green: `✅ Entry #19 committed across majority quorum (Nodes 1, 2).`

---

## 6. Figma Frames Checklist for the Teammate

Your teammate should build the following specific Figma frames and components:

### Master Screen Frames
1. **Frame 1: `Desktop - Main Dashboard (Normal Steady State)`**
   - 1440x900 or 1920x1080.
   - Shows all 3 nodes healthy (Node 1 = Leader, Nodes 2 & 3 = Followers).
   - Shows active incidents, available fleet, and replicated WAL log table.
   - Bottom Chaos Demo bar idle.

2. **Frame 2: `Desktop - Leader Crash & Failover State`**
   - Node 1 card is red / offline (`CRASHED / SIGKILL`).
   - Node 2 card is glowing emerald (`NEW LEADER - Term 5`).
   - Yellow alert banner: `Failover complete in 194ms`.

3. **Frame 3: `Desktop - Race Condition Simulation (Double Booking Rejection)`**
   - Shows Modal 3 open on top of the dashboard.
   - Side-by-side Request A (Success) vs Request B (Deterministic Invariant Rejection).

### Overlay / Modal Frames
4. **Frame 4: `Modal - Report New Incident`** (Form with severity selector & location).
5. **Frame 5: `Modal - Assign Unit`** (Unit selector showing available vs disabled busy units).

### Component Variants to Build in Figma Component Set
- **Node Card Component**:
  - Variants: `State=Leader`, `State=Follower`, `State=Candidate`, `State=Offline`.
- **Status Badges**:
  - Severity: `Critical`, `High`, `Medium`, `Low`.
  - Fleet State: `Available`, `Busy`, `Maintenance`.
  - Quorum: `Healthy (3/3)`, `Degraded (2/3)`, `No Quorum (1/3)`.
- **Button System**:
  - Primary (Blue), Success (Green), Danger (Red), Ghost / Secondary, Chaos Buttons (Gradient border).
- **Log Row Component**:
  - Variants: `Status=Committed`, `Status=Pending`, `Status=Conflict_Rejected`.

