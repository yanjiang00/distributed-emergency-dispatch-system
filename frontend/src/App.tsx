/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
  ChevronDown,
  Search,
  Plus,
  MoreHorizontal,
  Check,
  Clock,
  AlertTriangle,
  Layers,
  Monitor,
  ClipboardList,
  X,
  Scissors,
  RotateCcw,
  Link2,
  RefreshCw,
  WifiOff,
  ArrowRightLeft,
} from 'lucide-react';
import {
  ClusterGatewayClient,
  ClusterStatusResponse,
  ClusterNodeEntry,
  ClusterLinkEntry,
  ClusterEventItem,
  BackendPriority,
  Capability,
  ZoneCode,
  DispatchRequestPayload,
  ReleaseRequestPayload,
  generateRequestId,
} from './api';

// --- UI Domain Types ---

type PriorityBadge = 'P1' | 'P2' | 'P3';
type RequestStatus = 'Pending' | 'En Route' | 'Completed';
type FleetStatus = 'Assigned' | 'Available';
type RegionFilter = 'All Regions' | 'Helsinki (HEL)' | 'Tampere (TAM)' | 'Turku (TUR)';

interface DispatchRequestRow {
  id: string;
  incidentType: string;
  locationZone: ZoneCode;
  locationLabel: string;
  priority: PriorityBadge;
  backendPriority: BackendPriority;
  requiredCapability: Capability;
  status: RequestStatus;
  assignedUnit: string | null;
  etaMinutes: number | null;
  reason: string;
  retryPayload?: DispatchRequestPayload;
}

interface AmbulanceUnitRow {
  id: string;
  capability: Capability;
  typeEquipment: string;
  driver: string;
  paramedic: string;
  baseZone: ZoneCode;
  currentZone: ZoneCode;
  station: string;
  status: FleetStatus;
  assignedRequest: string | null;
  idleSince: number;
}

interface EventLogEntry {
  id: string;
  time: string;
  city: string;
  message: string;
}

type PacketType = 'heartbeat' | 'reply' | 'vote';

interface NetworkPacket {
  id: string;
  from: string;
  to: string;
  edgeKey: string;
  type: PacketType;
  label?: string;
  progress: number; // 0 to 1
}

interface ToastItem {
  id: string;
  tone: 'success' | 'warning' | 'error' | 'info';
  title: string;
  detail?: string;
  redirectBadge?: string;
  retryAction?: () => void;
  retryLabel?: string;
}

interface PendingDispatchRetry {
  payload: DispatchRequestPayload;
  createdAt: number;
}

// --- Static Zone & Crew Metadata (maps deterministic Raft 9-unit fleet to rich display labels) ---

const ZONE_INFO: Record<ZoneCode, { city: string; station: string; regionLabel: RegionFilter }> = {
  HEL: { city: 'Helsinki', station: 'Helsinki Central Base', regionLabel: 'Helsinki (HEL)' },
  TAM: { city: 'Tampere', station: 'Tampere Medical Base', regionLabel: 'Tampere (TAM)' },
  TUR: { city: 'Turku', station: 'Turku Regional Base', regionLabel: 'Turku (TUR)' },
};

const UNIT_CREWS: Record<string, { driver: string; paramedic: string }> = {
  'HEL-AMB-1': { driver: 'Marcus Vance', paramedic: 'Sarah Chen (BLS)' },
  'HEL-AMB-2': { driver: 'Mikko Virtanen', paramedic: 'Aino Korhonen (BLS)' },
  'HEL-AMB-3': { driver: 'Elena Rostova', paramedic: 'Dr. Lauri Nieminen (ALS)' },
  'TAM-AMB-1': { driver: 'Karen Hill', paramedic: 'Leon Torres (BLS)' },
  'TAM-AMB-2': { driver: 'Olli Laine', paramedic: 'Noora Heikkinen (BLS)' },
  'TAM-AMB-3': { driver: 'Robert Miller', paramedic: 'Dr. Sofia Koskinen (ALS)' },
  'TUR-AMB-1': { driver: 'David Patel', paramedic: 'Elena Woods (BLS)' },
  'TUR-AMB-2': { driver: 'Jari Mäkinen', paramedic: 'Katri Salonen (BLS)' },
  'TUR-AMB-3': { driver: 'James Wilson', paramedic: 'Dr. Henri Lindholm (ALS)' },
};

const INCIDENT_PRESETS = [
  'Cardiac arrest, Kamppi',
  'Traffic collision, E12',
  'Respiratory distress, Kaleva',
  'Trauma fall, Aurajoki',
  'Stroke symptoms, Kallio',
];

function priorityToBadge(p: BackendPriority): PriorityBadge {
  if (p === 'high') return 'P1';
  if (p === 'medium') return 'P2';
  return 'P3';
}

function regionFilterToZone(region: RegionFilter): ZoneCode | null {
  if (region === 'Helsinki (HEL)') return 'HEL';
  if (region === 'Tampere (TAM)') return 'TAM';
  if (region === 'Turku (TUR)') return 'TUR';
  return null;
}

function makeEdgeKey(a: string, b: string): string {
  return a < b ? `${a}--${b}` : `${b}--${a}`;
}

// Compute SVG node coordinates inside 520 x 180 viewBox.
// For 3 nodes, preserves Ahnaf Rahman's exact triangle layout (top center, bottom left, bottom right).
function computeNodePositions(nodeIds: string[]): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {};
  if (nodeIds.length === 0) return positions;
  if (nodeIds.length === 1) {
    positions[nodeIds[0]] = { x: 260, y: 90 };
    return positions;
  }
  if (nodeIds.length === 2) {
    positions[nodeIds[0]] = { x: 140, y: 90 };
    positions[nodeIds[1]] = { x: 380, y: 90 };
    return positions;
  }
  if (nodeIds.length === 3) {
    // Place tampere at top center (matching Ahnaf's design) if present, else node[1]
    const topIdx = nodeIds.indexOf('tampere') >= 0 ? nodeIds.indexOf('tampere') : 1;
    const others = nodeIds.filter((_, idx) => idx !== topIdx);
    const leftId = others.includes('helsinki') ? 'helsinki' : others[0];
    const rightId = others.find((id) => id !== leftId) || others[1];
    positions[nodeIds[topIdx]] = { x: 260, y: 42 };
    positions[leftId] = { x: 95, y: 138 };
    positions[rightId] = { x: 425, y: 138 };
    return positions;
  }
  // 4 or 5+ nodes: symmetric ellipse layout within 520 x 180
  const cx = 260;
  const cy = 92;
  const rx = 185;
  const ry = 56;
  nodeIds.forEach((id, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / nodeIds.length;
    positions[id] = {
      x: Math.round(cx + rx * Math.cos(angle)),
      y: Math.round(cy + ry * Math.sin(angle)),
    };
  });
  return positions;
}

function computeEdgeGeometry(
  posA: { x: number; y: number },
  posB: { x: number; y: number },
  radius: number
) {
  const dx = posB.x - posA.x;
  const dy = posB.y - posA.y;
  const dist = Math.hypot(dx, dy) || 1;
  const offset = radius + 4;
  const ux = dx / dist;
  const uy = dy / dist;
  const x1 = posA.x + ux * offset;
  const y1 = posA.y + uy * offset;
  const x2 = posB.x - ux * offset;
  const y2 = posB.y - uy * offset;
  return {
    x1,
    y1,
    x2,
    y2,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2,
  };
}

function formatEventTime(ts: string): string {
  if (!ts) return '--:--:--';
  const match = ts.match(/(\d{2}:\d{2}:\d{2})/);
  if (match) return match[1];
  return ts.slice(0, 8);
}

function capitalizeNode(id: string): string {
  if (!id) return 'Cluster';
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function formatEventMessage(ev: ClusterEventItem): string {
  const name = ev.event || 'event';
  const term = ev.term !== undefined ? `T${ev.term}` : '';
  const idx = ev.index !== undefined ? `#${ev.index}` : '';

  if (name === 'elected_leader' || name === 'became_leader') {
    return `elected LEADER (${term || 'new term'})`;
  }
  if (name === 'election_started' || name === 'start_election') {
    return `started election (${term})`;
  }
  if (name === 'vote_granted') {
    return `granted vote to ${String(ev.candidate || ev.to || '?')} (${term})`;
  }
  if (name === 'step_down') {
    return `stepped down to Follower (${term})`;
  }
  if (name === 'commit_advanced' || name === 'entry_committed') {
    return `${idx || 'entry'} COMMITTED (${term})`;
  }
  if (name === 'client_request') {
    const res = ev.result as Record<string, unknown> | undefined;
    if (res && res.ok) {
      if (res.unit_id && res.returned_to) {
        return `applied ${idx}: released ${String(res.unit_id)} -> ${String(res.returned_to)}`;
      }
      if (res.unit_id) {
        return `applied ${idx}: dispatched ${String(res.unit_id)} (ETA ${String(res.eta_minutes ?? '?')}m)`;
      }
      return `applied ${idx}: committed`;
    }
    if (res && res.error) {
      return `rejected ${idx}: ${String(res.error)}`;
    }
    return `client request ${idx}`;
  }
  if (name === 'admin_crash') {
    return `crashed via fault injection (${term})`;
  }
  if (name === 'admin_restart') {
    return `restarted from disk (${term}, log #${String(ev.last_log_index ?? 0)})`;
  }
  if (name === 'admin_link') {
    return ev.blocked
      ? `cut link to ${capitalizeNode(String(ev.peer || '?'))}`
      : `healed link to ${capitalizeNode(String(ev.peer || '?'))}`;
  }
  if (name === 'admin_delay') {
    return `network delay set to ${String(ev.ms ?? 0)} ms`;
  }
  if (name === 'node_started') {
    return `node started on port ${String(ev.port ?? '')}`;
  }

  // Generic readable summary for all other Raft events
  const extras: string[] = [];
  for (const [k, v] of Object.entries(ev)) {
    if (['seq', 'ts', 'level', 'event', 'node', 'msg'].includes(k) || v === null || v === undefined) {
      continue;
    }
    if (typeof v === 'object') {
      extras.push(`${k}=${JSON.stringify(v)}`);
    } else {
      extras.push(`${k}=${String(v)}`);
    }
  }
  const cleanName = name.replace(/_/g, ' ');
  return extras.length > 0 ? `${cleanName} (${extras.slice(0, 4).join(', ')})` : cleanName;
}

// --- Custom SVG Icons (preserved verbatim from Ahnaf Rahman's UI) ---

function AmbulanceSideIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M10 10H6" />
      <path d="M8 8v4" />
      <path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2" />
      <path d="M19 18h2a1 1 0 0 0 1-1v-3.28a1 1 0 0 0-.684-.948l-1.923-.641a1 1 0 0 1-.578-.502l-1.539-3.076A1 1 0 0 0 16.382 8H14" />
      <circle cx="7" cy="18" r="2" />
      <circle cx="17" cy="18" r="2" />
    </svg>
  );
}

function AmbulanceFrontIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <rect x="4" y="3" width="16" height="15" rx="2.5" />
      <path d="M4 11h16" />
      <path d="M8 15h.01" />
      <path d="M16 15h.01" />
      <path d="M6 18v2" />
      <path d="M18 18v2" />
      <path d="M2 7v3" />
      <path d="M22 7v3" />
    </svg>
  );
}

function QueueClusterIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className}>
      <circle cx="12" cy="12" r="2.2" />
      <circle cx="12" cy="5" r="2" />
      <circle cx="12" cy="19" r="2" />
      <circle cx="5.8" cy="8.5" r="2" />
      <circle cx="18.2" cy="8.5" r="2" />
      <circle cx="5.8" cy="15.5" r="2" />
      <circle cx="18.2" cy="15.5" r="2" />
    </svg>
  );
}

export default function App() {
  // Gateway client instance (persistent across renders)
  const gatewayRef = useRef<ClusterGatewayClient | null>(null);
  if (!gatewayRef.current) {
    gatewayRef.current = new ClusterGatewayClient();
  }
  const gateway = gatewayRef.current;

  // Live Cluster State
  const [clusterStatus, setClusterStatus] = useState<ClusterStatusResponse | null>(null);
  const [activeOrigin, setActiveOrigin] = useState<string>(() => gateway.getActiveOrigin());
  const [knownPeers, setKnownPeers] = useState<string[]>(() => gateway.getKnownPeers());
  const [gatewayDisconnected, setGatewayDisconnected] = useState<boolean>(false);
  const [retryingConnection, setRetryingConnection] = useState<boolean>(false);

  // Live Event Log State
  const [eventLog, setEventLog] = useState<EventLogEntry[]>([]);
  const cursorsRef = useRef<Record<string, number>>({});
  const seenEventKeysRef = useRef<Set<string>>(new Set());

  // Smooth SVG Animation State (driven by live /cluster/status, never mutates real Raft roles)
  const [packets, setPackets] = useState<NetworkPacket[]>([]);
  const [visualTimers, setVisualTimers] = useState<Record<string, { timer: number; maxTimer: number }>>({});
  const clusterStatusRef = useRef<ClusterStatusResponse | null>(null);
  clusterStatusRef.current = clusterStatus;
  const visualTimersRef = useRef<Record<string, { timer: number; maxTimer: number }>>({});
  const packetsRef = useRef<NetworkPacket[]>([]);

  // Header & Filter State
  const [selectedRegion, setSelectedRegion] = useState<RegionFilter>('All Regions');
  const [regionDropdownOpen, setRegionDropdownOpen] = useState(false);
  const [queueTab, setQueueTab] = useState<'All' | 'Pending' | 'In Progress' | 'Completed'>('All');
  const [queueSearch, setQueueSearch] = useState('');
  const [fleetSearch, setFleetSearch] = useState('');
  const [stationFilter, setStationFilter] = useState('All Stations');
  const [statusFilter, setStatusFilter] = useState('All Status');

  // Pending 504 Retryable Dispatches (for idempotent retry with same request_id)
  const [pendingRetries, setPendingRetries] = useState<Record<string, PendingDispatchRetry>>({});

  // Action busy flags
  const [dispatchSubmitting, setDispatchSubmitting] = useState(false);
  const [releaseSubmitting, setReleaseSubmitting] = useState<string | null>(null);
  const [clusterActionBusy, setClusterActionBusy] = useState<'heal' | 'reset' | null>(null);
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);
  const [busyEdgeKey, setBusyEdgeKey] = useState<string | null>(null);

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Modals State
  const [dispatchModalOpen, setDispatchModalOpen] = useState(false);
  const [newIncidentId, setNewIncidentId] = useState('');
  const [newLocation, setNewLocation] = useState<ZoneCode>('HEL');
  const [newPriority, setNewPriority] = useState<BackendPriority>('high');
  const [newCapability, setNewCapability] = useState<'AUTO' | Capability>('AUTO');
  const [newIncidentType, setNewIncidentType] = useState('');
  const [newTargetNode, setNewTargetNode] = useState<string>('AUTO');

  const [updateModalRequest, setUpdateModalRequest] = useState<DispatchRequestRow | null>(null);
  const [updateTargetNode, setUpdateTargetNode] = useState<string>('AUTO');
  const [viewModalRequest, setViewModalRequest] = useState<DispatchRequestRow | null>(null);
  const [activeFleetActionUnit, setActiveFleetActionUnit] = useState<AmbulanceUnitRow | null>(null);

  // Polling refs
  const consecutiveFailuresRef = useRef<number>(0);
  const statusInFlightRef = useRef<boolean>(false);
  const eventsInFlightRef = useRef<boolean>(false);
  const incidentCounterRef = useRef<number>(1);

  const pushToast = useCallback((toast: Omit<ToastItem, 'id'>, durationMs = 6000) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [{ ...toast, id }, ...prev].slice(0, 4));
    if (durationMs > 0) {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, durationMs);
    }
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // --- Authoritative Snapshot Selection (Leader -> Highest Commit Active Node -> Any Reachable Node) ---

  const authoritativeNode: ClusterNodeEntry | null = useMemo(() => {
    if (!clusterStatus || clusterStatus.nodes.length === 0) return null;
    if (clusterStatus.leader_id) {
      const leaderNode = clusterStatus.nodes.find(
        (n) => n.id === clusterStatus.leader_id && n.reachable && n.status && !n.status.crashed
      );
      if (leaderNode) return leaderNode;
    }
    const activeNodes = clusterStatus.nodes.filter((n) => n.reachable && n.status && !n.status.crashed);
    if (activeNodes.length > 0) {
      return [...activeNodes].sort(
        (a, b) =>
          (b.status?.commit_index ?? 0) - (a.status?.commit_index ?? 0) ||
          (b.status?.term ?? 0) - (a.status?.term ?? 0)
      )[0];
    }
    const reachableNodes = clusterStatus.nodes.filter((n) => n.reachable && n.status);
    if (reachableNodes.length > 0) {
      return [...reachableNodes].sort(
        (a, b) => (b.status?.commit_index ?? 0) - (a.status?.commit_index ?? 0)
      )[0];
    }
    return null;
  }, [clusterStatus]);

  // --- Sync Visual Countdown Timers From Live Status ---

  const syncVisualTimersFromStatus = useCallback((status: ClusterStatusResponse) => {
    const nextTimers: Record<string, { timer: number; maxTimer: number }> = { ...visualTimersRef.current };
    const hbSec = Math.max(0.25, (status.heartbeat_ms || 500) / 1000);

    for (const node of status.nodes) {
      const st = node.status;
      if (!node.reachable || !st || st.crashed) {
        nextTimers[node.id] = { timer: 0, maxTimer: hbSec };
        continue;
      }
      if (st.role === 'LEADER') {
        const existing = nextTimers[node.id];
        const remaining =
          existing && existing.maxTimer === hbSec && existing.timer > 0 && existing.timer <= hbSec
            ? existing.timer
            : hbSec;
        nextTimers[node.id] = { timer: remaining, maxTimer: hbSec };
      } else {
        const maxT = st.election_timeout_range?.[1] || 3.0;
        const liveTimer = st.election_timer !== null && st.election_timer !== undefined ? st.election_timer : maxT;
        nextTimers[node.id] = { timer: Math.min(liveTimer, maxT), maxTimer: maxT };
      }
    }
    visualTimersRef.current = nextTimers;
    setVisualTimers(nextTimers);
  }, []);

  // --- Poll /cluster/status with 2-Failure Peer Failover ---

  const pollStatusNow = useCallback(async () => {
    if (statusInFlightRef.current) return;
    statusInFlightRef.current = true;
    try {
      const res = await gateway.fetchStatus(2000);
      if (res.httpStatus === 200 && res.data && Array.isArray(res.data.nodes)) {
        consecutiveFailuresRef.current = 0;
        setClusterStatus(res.data);
        setActiveOrigin(gateway.getActiveOrigin());
        setKnownPeers(gateway.getKnownPeers());
        setGatewayDisconnected(false);
        syncVisualTimersFromStatus(res.data);
      } else {
        throw new Error(`HTTP ${res.httpStatus}`);
      }
    } catch {
      consecutiveFailuresRef.current += 1;
      if (consecutiveFailuresRef.current >= 2) {
        const failover = await gateway.probeAndFailover(1500);
        if (failover) {
          consecutiveFailuresRef.current = 0;
          setClusterStatus(failover.status);
          setActiveOrigin(failover.switchedTo);
          setKnownPeers(gateway.getKnownPeers());
          setGatewayDisconnected(false);
          syncVisualTimersFromStatus(failover.status);
          if (failover.switchedTo !== failover.previousOrigin) {
            pushToast({
              tone: 'warning',
              title: 'Peer Failover Active',
              detail: `Switched console gateway from ${failover.previousOrigin} to ${failover.switchedTo}`,
            });
          }
        } else {
          setKnownPeers(gateway.getKnownPeers());
          setGatewayDisconnected(true);
        }
      }
    } finally {
      statusInFlightRef.current = false;
    }
  }, [gateway, pushToast, syncVisualTimersFromStatus]);

  // --- Poll /cluster/events with Per-Node Cursors ---

  const pollEventsNow = useCallback(async () => {
    if (eventsInFlightRef.current || gatewayDisconnected) return;
    eventsInFlightRef.current = true;
    try {
      const res = await gateway.fetchEvents(cursorsRef.current, 2000);
      if (res.httpStatus === 200 && res.data) {
        if (res.data.cursors) {
          cursorsRef.current = { ...cursorsRef.current, ...res.data.cursors };
        }
        if (Array.isArray(res.data.events) && res.data.events.length > 0) {
          const fresh: EventLogEntry[] = [];
          for (const ev of res.data.events) {
            const dedupeKey = `${ev.node}:${ev.seq}:${ev.ts}`;
            if (seenEventKeysRef.current.has(dedupeKey)) continue;
            seenEventKeysRef.current.add(dedupeKey);
            fresh.push({
              id: dedupeKey,
              time: formatEventTime(ev.ts),
              city: capitalizeNode(ev.node),
              message: formatEventMessage(ev),
            });
          }
          if (fresh.length > 0) {
            // Keep newest at top, cap at 120 entries
            fresh.reverse();
            setEventLog((prev) => [...fresh, ...prev].slice(0, 120));
          }
        }
      }
    } catch {
      // Status poller owns failover detection
    } finally {
      eventsInFlightRef.current = false;
    }
  }, [gateway, gatewayDisconnected]);

  useEffect(() => {
    pollStatusNow();
    pollEventsNow();
    const statusInterval = window.setInterval(pollStatusNow, 400);
    const eventsInterval = window.setInterval(pollEventsNow, 750);
    return () => {
      window.clearInterval(statusInterval);
      window.clearInterval(eventsInterval);
    };
  }, [pollStatusNow, pollEventsNow]);

  // Clear pending 504 retries automatically if the incident eventually appeared in Raft state
  useEffect(() => {
    const liveIncidents = authoritativeNode?.status?.incidents;
    if (!liveIncidents) return;
    setPendingRetries((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const incId of Object.keys(next)) {
        if (liveIncidents[incId]) {
          delete next[incId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [authoritativeNode]);

  // --- Smooth 50ms SVG Animation Loop (strictly mirrors live Raft state) ---

  useEffect(() => {
    const DT = 0.05;
    const PACKET_SPEED = 1.05;

    const interval = window.setInterval(() => {
      const status = clusterStatusRef.current;
      if (!status || status.nodes.length === 0) return;

      const blockedSet = new Set<string>();
      for (const link of status.links) {
        if (link.blocked) {
          blockedSet.add(makeEdgeKey(link.a, link.b));
        }
      }

      const nodeMap = new Map<string, ClusterNodeEntry>();
      for (const n of status.nodes) {
        nodeMap.set(n.id, n);
      }

      const nextPackets: NetworkPacket[] = [];
      const spawnedPackets: NetworkPacket[] = [];

      // 1. Advance active packets along unblocked edges
      for (const pkt of packetsRef.current) {
        if (blockedSet.has(pkt.edgeKey)) continue;
        const nextProg = pkt.progress + DT * PACKET_SPEED;
        if (nextProg >= 1) {
          const target = nodeMap.get(pkt.to);
          const source = nodeMap.get(pkt.from);
          const targetUp = target && target.reachable && target.status && !target.status.crashed;
          const sourceUp = source && source.reachable && source.status && !source.status.crashed;
          if (pkt.type === 'heartbeat' && targetUp && sourceUp) {
            spawnedPackets.push({
              id: `reply-${Date.now()}-${Math.random()}`,
              from: pkt.to,
              to: pkt.from,
              edgeKey: pkt.edgeKey,
              type: 'reply',
              progress: 0,
            });
          }
        } else {
          nextPackets.push({ ...pkt, progress: nextProg });
        }
      }

      // 2. Interpolate countdown rings & emit visual pulses from real live Leader / Candidate
      const nextTimers: Record<string, { timer: number; maxTimer: number }> = { ...visualTimersRef.current };
      const hbSec = Math.max(0.25, (status.heartbeat_ms || 500) / 1000);
      const allIds = status.nodes.map((n) => n.id);

      for (const node of status.nodes) {
        const st = node.status;
        if (!node.reachable || !st || st.crashed) {
          nextTimers[node.id] = { timer: 0, maxTimer: hbSec };
          continue;
        }
        const cur = nextTimers[node.id] || {
          timer: st.role === 'LEADER' ? hbSec : st.election_timer ?? 2.0,
          maxTimer: st.role === 'LEADER' ? hbSec : st.election_timeout_range?.[1] ?? 3.0,
        };
        const decremented = Math.max(0, cur.timer - DT);

        if (st.role === 'LEADER') {
          if (decremented <= 0) {
            nextTimers[node.id] = { timer: hbSec, maxTimer: hbSec };
            const peers = allIds.filter((id) => id !== node.id);
            peers.forEach((peerId, idx) => {
              const edgeKey = makeEdgeKey(node.id, peerId);
              if (!blockedSet.has(edgeKey)) {
                spawnedPackets.push({
                  id: `hb-${Date.now()}-${node.id}-${peerId}-${Math.random()}`,
                  from: node.id,
                  to: peerId,
                  edgeKey,
                  type: 'heartbeat',
                  label: idx === peers.length - 1 ? 'heartbeat' : undefined,
                  progress: 0,
                });
              }
            });
          } else {
            nextTimers[node.id] = { timer: decremented, maxTimer: hbSec };
          }
        } else if (st.role === 'CANDIDATE') {
          if (decremented <= 0) {
            nextTimers[node.id] = { timer: cur.maxTimer, maxTimer: cur.maxTimer };
            const peers = allIds.filter((id) => id !== node.id);
            peers.forEach((peerId) => {
              const edgeKey = makeEdgeKey(node.id, peerId);
              if (!blockedSet.has(edgeKey)) {
                spawnedPackets.push({
                  id: `vote-${Date.now()}-${node.id}-${peerId}-${Math.random()}`,
                  from: node.id,
                  to: peerId,
                  edgeKey,
                  type: 'vote',
                  progress: 0,
                });
              }
            });
          } else {
            nextTimers[node.id] = { timer: decremented, maxTimer: cur.maxTimer };
          }
        } else {
          nextTimers[node.id] = { timer: decremented, maxTimer: cur.maxTimer };
        }
      }

      const combined = [...nextPackets, ...spawnedPackets].slice(-24);
      visualTimersRef.current = nextTimers;
      packetsRef.current = combined;
      setVisualTimers(nextTimers);
      setPackets(combined);
    }, 50);

    return () => window.clearInterval(interval);
  }, []);

  // --- Derived Live Fleet & Requests ---

  const fleet: AmbulanceUnitRow[] = useMemo(() => {
    const rawUnits = authoritativeNode?.status?.units || {};
    return Object.entries(rawUnits)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([uid, info]) => {
        const crew = UNIT_CREWS[uid] || { driver: 'Duty Driver', paramedic: `Paramedic (${info.type})` };
        const baseStation = ZONE_INFO[info.base_zone]?.station || `${info.base_zone} Base`;
        const currentStation =
          info.status === 'BUSY' && info.zone !== info.base_zone
            ? `${ZONE_INFO[info.zone]?.city || info.zone} (from ${info.base_zone})`
            : `${baseStation} (${info.base_zone})`;
        return {
          id: uid,
          capability: info.type,
          typeEquipment: info.type === 'ALS' ? 'Type III – ALS' : 'Type II – BLS',
          driver: crew.driver,
          paramedic: crew.paramedic,
          baseZone: info.base_zone,
          currentZone: info.zone,
          station: currentStation,
          status: info.status === 'BUSY' ? 'Assigned' : 'Available',
          assignedRequest: info.incident,
          idleSince: info.idle_since,
        };
      });
  }, [authoritativeNode]);

  const requests: DispatchRequestRow[] = useMemo(() => {
    const rawIncidents = authoritativeNode?.status?.incidents || {};
    const liveRows: DispatchRequestRow[] = Object.entries(rawIncidents).map(([incId, info]) => ({
      id: incId,
      incidentType: info.incident_type || `${info.required_capability} Emergency Call`,
      locationZone: info.location,
      locationLabel: `${ZONE_INFO[info.location]?.city || info.location} (${info.location})`,
      priority: priorityToBadge(info.priority),
      backendPriority: info.priority,
      requiredCapability: info.required_capability,
      status: info.status === 'ASSIGNED' ? 'En Route' : 'Completed',
      assignedUnit: info.unit,
      etaMinutes: info.eta_minutes,
      reason: info.reason,
    }));

    // Include any timed-out (504) requests awaiting idempotent retry as "Pending"
    const pendingRows: DispatchRequestRow[] = Object.values(pendingRetries)
      .filter((item) => !rawIncidents[item.payload.incident_id])
      .map((item) => {
        const p = item.payload;
        const cap: Capability = p.required_capability || (p.priority === 'high' ? 'ALS' : 'BLS');
        return {
          id: p.incident_id,
          incidentType: p.incident_type || 'Pending Raft Commit (504 Retry)',
          locationZone: p.location,
          locationLabel: `${ZONE_INFO[p.location]?.city || p.location} (${p.location})`,
          priority: priorityToBadge(p.priority),
          backendPriority: p.priority,
          requiredCapability: cap,
          status: 'Pending',
          assignedUnit: null,
          etaMinutes: null,
          reason: 'Timed out waiting for majority commit; retry safely with the same request_id.',
          retryPayload: p,
        };
      });

    // Show Pending first, then newest incidents (reverse insertion order)
    return [...pendingRows, ...liveRows.reverse()];
  }, [authoritativeNode, pendingRetries]);

  // Apply Region Filter from Header
  const activeRegionZone = regionFilterToZone(selectedRegion);

  const regionRequests = useMemo(() => {
    if (!activeRegionZone) return requests;
    return requests.filter((r) => r.locationZone === activeRegionZone);
  }, [requests, activeRegionZone]);

  const regionFleet = useMemo(() => {
    if (!activeRegionZone) return fleet;
    return fleet.filter((u) => u.baseZone === activeRegionZone || u.currentZone === activeRegionZone);
  }, [fleet, activeRegionZone]);

  // Derived Top KPI Metrics
  const totalAmbulances = regionFleet.length;
  const availableAmbulances = regionFleet.filter((u) => u.status === 'Available').length;
  const assignedAmbulances = regionFleet.filter((u) => u.status === 'Assigned').length;
  const activeRequestsCount = regionRequests.filter((r) => r.status !== 'Completed').length;

  // Derived Request Queue Tab Counts
  const allCount = regionRequests.length;
  const pendingCount = regionRequests.filter((r) => r.status === 'Pending').length;
  const inProgressCount = regionRequests.filter((r) => r.status === 'En Route').length;
  const completedCount = regionRequests.filter((r) => r.status === 'Completed').length;

  // Filtered Request Queue
  const filteredRequests = useMemo(() => {
    return regionRequests.filter((req) => {
      const matchesTab =
        queueTab === 'All' ||
        (queueTab === 'Pending' && req.status === 'Pending') ||
        (queueTab === 'In Progress' && req.status === 'En Route') ||
        (queueTab === 'Completed' && req.status === 'Completed');

      const q = queueSearch.trim().toLowerCase();
      const matchesSearch =
        !q ||
        req.id.toLowerCase().includes(q) ||
        req.incidentType.toLowerCase().includes(q) ||
        req.locationLabel.toLowerCase().includes(q) ||
        (req.assignedUnit && req.assignedUnit.toLowerCase().includes(q));

      return matchesTab && matchesSearch;
    });
  }, [regionRequests, queueTab, queueSearch]);

  // Unique Stations for Fleet Filter
  const stationsList = useMemo(() => {
    const set = new Set(regionFleet.map((u) => `${ZONE_INFO[u.baseZone]?.station || u.baseZone} (${u.baseZone})`));
    return ['All Stations', ...Array.from(set)];
  }, [regionFleet]);

  // Filtered Fleet Table
  const filteredFleet = useMemo(() => {
    return regionFleet.filter((unit) => {
      const baseLabel = `${ZONE_INFO[unit.baseZone]?.station || unit.baseZone} (${unit.baseZone})`;
      const matchesStation = stationFilter === 'All Stations' || baseLabel === stationFilter;
      const matchesStatus = statusFilter === 'All Status' || unit.status === statusFilter;
      const q = fleetSearch.trim().toLowerCase();
      const matchesSearch =
        !q ||
        unit.id.toLowerCase().includes(q) ||
        unit.driver.toLowerCase().includes(q) ||
        unit.paramedic.toLowerCase().includes(q) ||
        unit.typeEquipment.toLowerCase().includes(q) ||
        unit.baseZone.toLowerCase().includes(q);
      return matchesStation && matchesStatus && matchesSearch;
    });
  }, [regionFleet, fleetSearch, stationFilter, statusFilter]);

  // Topology Derived Data
  const nodesList = clusterStatus?.nodes || [];
  const linksList = clusterStatus?.links || [];
  const nodeIds = useMemo(() => nodesList.map((n) => n.id), [nodesList]);
  const nodePositions = useMemo(() => computeNodePositions(nodeIds), [nodeIds]);
  const nodeRadius = nodesList.length <= 3 ? 34 : 28;

  const currentTerm = clusterStatus?.max_term ?? 0;
  const commitIndex = authoritativeNode?.status?.commit_index ?? 0;

  const clusterHealthBadge = useMemo(() => {
    if (gatewayDisconnected || !clusterStatus) {
      return {
        label: 'Cluster: Offline',
        cls: 'bg-red-500/15 text-red-400 border border-red-500/30',
      };
    }
    if (!clusterStatus.quorum_available || !clusterStatus.leader_id) {
      return {
        label: clusterStatus.quorum_available ? 'Cluster: Electing' : 'Cluster: No Quorum',
        cls: 'bg-red-500/15 text-red-400 border border-red-500/30',
      };
    }
    const anyBlocked = clusterStatus.links.some((l) => l.blocked);
    if (clusterStatus.active_count < clusterStatus.cluster_size || anyBlocked) {
      return {
        label: 'Cluster: Degraded',
        cls: 'bg-amber-500/15 text-amber-300 border border-amber-500/30',
      };
    }
    return {
      label: 'Cluster: Healthy',
      cls: 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30',
    };
  }, [clusterStatus, gatewayDisconnected]);

  // --- Helper: Generate Next Incident ID ---

  const nextIncidentId = useCallback(() => {
    const existing = new Set(Object.keys(authoritativeNode?.status?.incidents || {}));
    for (const k of Object.keys(pendingRetries)) existing.add(k);
    let n = Math.max(incidentCounterRef.current, existing.size + 1);
    while (existing.has(`INC-${String(n).padStart(3, '0')}`)) {
      n += 1;
    }
    incidentCounterRef.current = n + 1;
    return `INC-${String(n).padStart(3, '0')}`;
  }, [authoritativeNode, pendingRetries]);

  // --- Open New Dispatch Modal (optionally prefilled for a zone/capability) ---

  const openNewDispatchModal = useCallback(
    (prefillZone?: ZoneCode, prefillCap?: 'AUTO' | Capability) => {
      setNewIncidentId(nextIncidentId());
      setNewLocation(prefillZone || activeRegionZone || 'HEL');
      setNewPriority(prefillCap === 'ALS' ? 'high' : 'high');
      setNewCapability(prefillCap || 'AUTO');
      setNewIncidentType(INCIDENT_PRESETS[Math.floor(Math.random() * INCIDENT_PRESETS.length)]);
      setNewTargetNode('AUTO');
      setDispatchModalOpen(true);
    },
    [activeRegionZone, nextIncidentId]
  );

  // --- Live Write Handlers (Dispatch, Release, Fault Injection, Heal, Reset) ---

  const executeDispatch = useCallback(
    async (payload: DispatchRequestPayload) => {
      setDispatchSubmitting(true);
      try {
        const res = await gateway.postDispatch(payload);
        if (res.failedOverFrom) {
          setActiveOrigin(res.origin);
          pushToast({
            tone: 'warning',
            title: 'Peer Failover Active',
            detail: `Switched gateway to ${res.origin} during dispatch`,
          });
        }

        const redirectBadge = res.data.redirected_from
          ? `307 Redirect: ${capitalizeNode(res.data.redirected_from)} → ${capitalizeNode(res.data.handled_by || 'Leader')}`
          : undefined;

        if (res.httpStatus === 200 && res.data.ok) {
          setPendingRetries((prev) => {
            if (!prev[payload.incident_id]) return prev;
            const next = { ...prev };
            delete next[payload.incident_id];
            return next;
          });
          setDispatchModalOpen(false);
          pushToast({
            tone: 'success',
            title: `Dispatched ${res.data.unit_id || 'Unit'} → ${payload.incident_id}`,
            detail: `ETA ${res.data.eta_minutes ?? '?'} min · Raft log #${res.data.index ?? '?'} (${payload.location})`,
            redirectBadge,
          });
          pollStatusNow();
          pollEventsNow();
          return;
        }

        if (res.httpStatus === 409) {
          pushToast({
            tone: 'warning',
            title: `Dispatch Rejected (409 Conflict)`,
            detail: res.data.error || 'No eligible unit available or duplicate incident.',
            redirectBadge,
          });
          return;
        }

        if (res.httpStatus === 504) {
          setPendingRetries((prev) => ({
            ...prev,
            [payload.incident_id]: { payload, createdAt: Date.now() },
          }));
          setDispatchModalOpen(false);
          pushToast(
            {
              tone: 'error',
              title: `Commit Timed Out (504) · ${payload.incident_id}`,
              detail: res.data.error || 'No quorum committed in time. Outcome unknown — retry safely with same request_id.',
              redirectBadge,
              retryLabel: 'Retry (same ID)',
              retryAction: () => {
                void executeDispatch(payload);
              },
            },
            15000
          );
          return;
        }

        pushToast({
          tone: 'error',
          title: `Dispatch Failed (HTTP ${res.httpStatus})`,
          detail: res.data.error || 'Cluster unable to accept dispatch.',
          redirectBadge,
        });
      } catch (err) {
        pushToast({
          tone: 'error',
          title: 'Gateway Unreachable',
          detail: err instanceof Error ? err.message : 'Network error sending dispatch.',
        });
      } finally {
        setDispatchSubmitting(false);
      }
    },
    [gateway, pollEventsNow, pollStatusNow, pushToast]
  );

  const handleSubmitDispatchForm = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedId = newIncidentId.trim();
    if (!trimmedId) return;
    const payload: DispatchRequestPayload = {
      request_id: generateRequestId('disp'),
      incident_id: trimmedId,
      location: newLocation,
      priority: newPriority,
      required_capability: newCapability === 'AUTO' ? undefined : newCapability,
      incident_type: newIncidentType.trim() || undefined,
      target_node: newTargetNode === 'AUTO' ? undefined : newTargetNode,
      follow_redirects: true,
    };
    void executeDispatch(payload);
  };

  const executeRelease = useCallback(
    async (payload: ReleaseRequestPayload) => {
      setReleaseSubmitting(payload.unit_id);
      try {
        const res = await gateway.postRelease(payload);
        if (res.failedOverFrom) {
          setActiveOrigin(res.origin);
        }
        const redirectBadge = res.data.redirected_from
          ? `307 Redirect: ${capitalizeNode(res.data.redirected_from)} → ${capitalizeNode(res.data.handled_by || 'Leader')}`
          : undefined;

        if (res.httpStatus === 200 && res.data.ok) {
          setUpdateModalRequest(null);
          setActiveFleetActionUnit(null);
          pushToast({
            tone: 'success',
            title: `Released ${payload.unit_id}`,
            detail: `Returned to ${res.data.returned_to || 'base'} · Raft log #${res.data.index ?? '?'}`,
            redirectBadge,
          });
          pollStatusNow();
          pollEventsNow();
          return;
        }

        if (res.httpStatus === 504) {
          pushToast(
            {
              tone: 'error',
              title: `Release Timed Out (504) · ${payload.unit_id}`,
              detail: res.data.error || 'Outcome unknown — retry safely with same request_id.',
              redirectBadge,
              retryLabel: 'Retry (same ID)',
              retryAction: () => {
                void executeRelease(payload);
              },
            },
            15000
          );
          return;
        }

        pushToast({
          tone: res.httpStatus === 409 ? 'warning' : 'error',
          title: `Release Failed (HTTP ${res.httpStatus})`,
          detail: res.data.error || `Could not release ${payload.unit_id}.`,
          redirectBadge,
        });
      } catch (err) {
        pushToast({
          tone: 'error',
          title: 'Gateway Unreachable',
          detail: err instanceof Error ? err.message : 'Network error releasing unit.',
        });
      } finally {
        setReleaseSubmitting(null);
      }
    },
    [gateway, pollEventsNow, pollStatusNow, pushToast]
  );

  const handleToggleServerStatus = async (node: ClusterNodeEntry) => {
    if (!node.reachable || !node.status) {
      pushToast({
        tone: 'error',
        title: `${node.label} Server Unreachable (502)`,
        detail: `Process appears terminated (${node.error || 'connection refused'}). Restart it on its host to rejoin.`,
      });
      return;
    }

    const action: 'crash' | 'restart' = node.status.crashed ? 'restart' : 'crash';
    setBusyNodeId(node.id);
    try {
      const res = await gateway.postNodeAdmin(node.id, action, {});
      if (res.failedOverFrom) {
        setActiveOrigin(res.origin);
      }
      if (res.httpStatus === 200 && res.data.ok) {
        pushToast({
          tone: action === 'crash' ? 'warning' : 'success',
          title: `${node.label} Server ${action === 'crash' ? 'Crashed' : 'Restarted'}`,
          detail:
            action === 'crash'
              ? 'Simulated crash injected; remaining nodes will hold election if leader.'
              : `Rejoined cluster from persisted disk WAL (term ${String(res.data.term ?? '')}).`,
        });
        pollStatusNow();
        pollEventsNow();
      } else {
        pushToast({
          tone: 'error',
          title: `${node.label} ${action} failed (HTTP ${res.httpStatus})`,
          detail: res.data.error || 'Admin request failed.',
        });
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: `Cannot reach ${node.label}`,
        detail: err instanceof Error ? err.message : 'Network error.',
      });
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleToggleLink = async (link: ClusterLinkEntry) => {
    const edgeKey = makeEdgeKey(link.a, link.b);
    setBusyEdgeKey(edgeKey);
    try {
      if (!link.blocked) {
        // Cut link: blocking on one endpoint cuts it bidirectionally in Transport
        const res = await gateway.postNodeAdmin(link.a, 'link', { peer: link.b, blocked: true });
        if (res.httpStatus === 200 && res.data.ok) {
          pushToast({
            tone: 'warning',
            title: `Link Cut: ${capitalizeNode(link.a)} ✕ ${capitalizeNode(link.b)}`,
            detail: 'Bidirectional partition active between these two servers.',
          });
        } else {
          // Try the other endpoint if node A is unreachable
          const resB = await gateway.postNodeAdmin(link.b, 'link', { peer: link.a, blocked: true });
          if (resB.httpStatus === 200 && resB.data.ok) {
            pushToast({
              tone: 'warning',
              title: `Link Cut: ${capitalizeNode(link.a)} ✕ ${capitalizeNode(link.b)}`,
              detail: 'Bidirectional partition active between these two servers.',
            });
          } else {
            pushToast({
              tone: 'error',
              title: 'Failed to cut link',
              detail: resB.data.error || res.data.error || 'Both endpoints unreachable.',
            });
          }
        }
      } else {
        // Heal link: unblock EVERY endpoint listed in blocked_by
        const endpoints = link.blocked_by.length > 0 ? link.blocked_by : [link.a, link.b];
        const errors: string[] = [];
        for (const nid of endpoints) {
          const peer = nid === link.a ? link.b : link.a;
          const res = await gateway.postNodeAdmin(nid, 'link', { peer, blocked: false });
          if (res.httpStatus !== 200 || !res.data.ok) {
            errors.push(`${nid}: ${res.data.error || `HTTP ${res.httpStatus}`}`);
          }
        }
        if (errors.length === 0) {
          pushToast({
            tone: 'success',
            title: `Link Healed: ${capitalizeNode(link.a)} ↔ ${capitalizeNode(link.b)}`,
            detail: 'Raft heartbeats and log replication restored.',
          });
        } else {
          pushToast({
            tone: 'error',
            title: 'Partial Heal Error',
            detail: errors.join('; '),
          });
        }
      }
      pollStatusNow();
      pollEventsNow();
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Link Operation Failed',
        detail: err instanceof Error ? err.message : 'Network error.',
      });
    } finally {
      setBusyEdgeKey(null);
    }
  };

  const handleHealAllLinks = async () => {
    setClusterActionBusy('heal');
    try {
      const res = await gateway.postHealLinks();
      if (res.httpStatus === 200 && res.data.ok) {
        pushToast({
          tone: 'success',
          title: 'All Links Healed',
          detail: 'Cleared all simulated network partitions across reachable nodes.',
        });
        pollStatusNow();
        pollEventsNow();
      } else {
        pushToast({
          tone: 'error',
          title: `Heal Links Failed (HTTP ${res.httpStatus})`,
          detail: res.data.error || 'Could not heal links.',
        });
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Heal Links Error',
        detail: err instanceof Error ? err.message : 'Network error.',
      });
    } finally {
      setClusterActionBusy(null);
    }
  };

  const handleResetCluster = async () => {
    setClusterActionBusy('reset');
    try {
      const res = await gateway.postResetCluster();
      if (res.httpStatus === 200) {
        const d = res.data;
        const parts: string[] = [];
        if (d.restarted?.length) parts.push(`restarted ${d.restarted.length}`);
        if (d.healed?.length) parts.push(`healed ${d.healed.length} link(s)`);
        if (d.released?.length) parts.push(`released ${d.released.length} unit(s)`);
        setPendingRetries({});
        pushToast({
          tone: d.ok ? 'success' : 'warning',
          title: d.ok ? 'Cluster Reset Complete' : 'Cluster Reset Completed with Warnings',
          detail:
            d.errors?.length > 0
              ? d.errors.join('; ')
              : parts.length > 0
              ? parts.join(' · ')
              : 'All nodes healthy, links open, units available.',
        });
        pollStatusNow();
        pollEventsNow();
      } else {
        pushToast({
          tone: 'error',
          title: `Reset Failed (HTTP ${res.httpStatus})`,
          detail: 'Could not reset cluster.',
        });
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Reset Cluster Error',
        detail: err instanceof Error ? err.message : 'Network error.',
      });
    } finally {
      setClusterActionBusy(null);
    }
  };

  const handleManualReconnect = async (specificOrigin?: string) => {
    setRetryingConnection(true);
    try {
      if (specificOrigin) {
        gateway.setActiveOrigin(specificOrigin);
      }
      const failover = await gateway.probeAndFailover(2000);
      if (failover) {
        consecutiveFailuresRef.current = 0;
        setClusterStatus(failover.status);
        setActiveOrigin(failover.switchedTo);
        setKnownPeers(gateway.getKnownPeers());
        setGatewayDisconnected(false);
        syncVisualTimersFromStatus(failover.status);
        pushToast({
          tone: 'success',
          title: 'Reconnected to Cluster',
          detail: `Connected via ${failover.switchedTo}`,
        });
      } else {
        pushToast({
          tone: 'error',
          title: 'No Reachable Nodes',
          detail: 'All known cluster URLs timed out or refused connection.',
        });
      }
    } finally {
      setRetryingConnection(false);
    }
  };

  // Helper for Server Table Replication Lag display
  const formatReplicationLag = (node: ClusterNodeEntry): string => {
    if (!node.reachable || !node.status || node.status.crashed) return '—';
    const st = node.status;
    if (st.role === 'LEADER') {
      return st.delay_ms > 0 ? `${st.delay_ms} ms` : '0 ms';
    }
    const leaderCommit = authoritativeNode?.status?.commit_index ?? 0;
    const behind = Math.max(0, leaderCommit - st.commit_index);
    if (behind > 0) {
      return `${behind} ${behind === 1 ? 'entry' : 'entries'} behind`;
    }
    if (st.delay_ms > 0) {
      return `${st.delay_ms} ms`;
    }
    // Look up seconds_since_reply from leader if available
    const leaderPeer = authoritativeNode?.status?.peers?.[node.id];
    if (leaderPeer && leaderPeer.seconds_since_reply !== null) {
      return `${Math.round(leaderPeer.seconds_since_reply * 1000)} ms`;
    }
    return '0 ms';
  };

  return (
    <div className="min-h-screen flex bg-[#09090B] text-zinc-100">
      {/* MAIN WORKSPACE */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* TOP HEADER BAR */}
        <header className="bg-[#111113] border-b border-zinc-800/90 px-6 py-3 flex items-center justify-between gap-4 sticky top-0 z-40">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-2.5 h-5 rounded-xs bg-[#F97316] inline-block shrink-0" />
            <h1 className="text-[19px] font-extrabold tracking-tight text-white whitespace-nowrap truncate">
              Distributed Ambulance Dispatch System
            </h1>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {/* Subtle Live Gateway Indicator */}
            {clusterStatus && !gatewayDisconnected && (
              <div
                title={`Active API gateway: ${activeOrigin}`}
                className="hidden md:flex items-center gap-1.5 bg-[#18181B] border border-zinc-800 rounded-full px-3 py-1.5 text-[11.5px] text-zinc-400 font-mono whitespace-nowrap"
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    activeOrigin !== gateway.getInitialOrigin() ? 'bg-amber-400' : 'bg-emerald-400'
                  }`}
                />
                <span>
                  {activeOrigin !== gateway.getInitialOrigin() ? 'failover:' : 'via'}{' '}
                  <strong className="text-zinc-200">{clusterStatus.observed_by}</strong>
                </span>
              </div>
            )}

            {/* Region Selector Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setRegionDropdownOpen((o) => !o)}
                className="flex items-center gap-2 bg-[#18181B] hover:bg-zinc-800 border border-zinc-700/80 rounded-full px-4 py-1.5 text-[13px] text-zinc-300 transition-colors cursor-pointer whitespace-nowrap"
              >
                <span>
                  Region: <strong className="font-bold text-[#F97316]">{selectedRegion}</strong>
                </span>
                <ChevronDown className="w-4 h-4 text-zinc-400" />
              </button>

              {regionDropdownOpen && (
                <div className="absolute right-0 mt-1.5 w-48 bg-[#18181B] rounded-xl shadow-2xl border border-zinc-700 py-1.5 z-50">
                  {(['All Regions', 'Helsinki (HEL)', 'Tampere (TAM)', 'Turku (TUR)'] as RegionFilter[]).map(
                    (region) => (
                      <button
                        key={region}
                        type="button"
                        onClick={() => {
                          setSelectedRegion(region);
                          setStationFilter('All Stations');
                          setRegionDropdownOpen(false);
                        }}
                        className={`w-full text-left px-4 py-2 text-xs font-medium hover:bg-zinc-800 flex items-center justify-between cursor-pointer ${
                          selectedRegion === region ? 'text-[#F97316] font-bold' : 'text-zinc-200'
                        }`}
                      >
                        <span>{region}</span>
                        {selectedRegion === region && <Check className="w-3.5 h-3.5" />}
                      </button>
                    )
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        {/* SLEEK PEER FAILOVER BANNER (only shown when all known gateways are unreachable) */}
        {gatewayDisconnected && (
          <div className="px-4 md:px-5 pt-4 max-w-[1400px] w-full mx-auto">
            <div className="bg-[#18181B] border border-red-500/40 rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-[0_4px_24px_rgba(0,0,0,0.5)]">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-full bg-red-500/15 text-red-400 border border-red-500/30 flex items-center justify-center shrink-0 mt-0.5">
                  <WifiOff className="w-4 h-4" />
                </div>
                <div className="space-y-1">
                  <div className="text-[13.5px] font-extrabold text-white">
                    Cluster Gateway Unreachable — Auto-Failover Exhausted
                  </div>
                  <div className="text-[12px] text-zinc-400">
                    None of the known DEDS nodes responded. If running on course VMs over a single SSH tunnel whose host stopped, re-tunnel to a surviving node:
                  </div>
                  <div className="font-mono text-[11.5px] bg-[#09090B] border border-zinc-800 rounded-lg px-2.5 py-1.5 text-[#FB923C] inline-block">
                    ssh -L 8001:127.0.0.1:8002 &lt;user&gt;@svm-11.cs.helsinki.fi
                  </div>
                  {knownPeers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-[11px] text-zinc-500">Known peers:</span>
                      {knownPeers.map((peerUrl) => (
                        <button
                          key={peerUrl}
                          type="button"
                          onClick={() => void handleManualReconnect(peerUrl)}
                          className="text-[11px] font-mono bg-[#09090B] hover:border-[#F97316] border border-zinc-700 text-zinc-300 px-2 py-0.5 rounded-full transition-colors cursor-pointer"
                        >
                          {peerUrl}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={retryingConnection}
                onClick={() => void handleManualReconnect()}
                className="bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-black text-[12px] font-bold px-4 py-2 rounded-full flex items-center gap-1.5 shrink-0 cursor-pointer self-start md:self-center"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${retryingConnection ? 'animate-spin' : ''}`} />
                <span>{retryingConnection ? 'Probing…' : 'Retry Connection'}</span>
              </button>
            </div>
          </div>
        )}

        {/* MAIN SCROLLABLE CONTENT */}
        <main className="p-4 md:p-5 space-y-4 max-w-[1400px] w-full mx-auto">
          {/* 1. DISPATCHER OPERATIONS CONSOLE */}
          <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5">
            {/* Section Title */}
            <div className="flex items-center gap-2.5">
              <Monitor className="w-5 h-5 text-[#F97316] stroke-[2.2]" />
              <h2 className="text-[17px] font-extrabold text-white tracking-tight">
                Dispatcher Operations Console
              </h2>
            </div>

            {/* 4 KPI Stat Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 mt-4">
              {/* Total Ambulances */}
              <div className="bg-[#18181B] border border-zinc-800 rounded-2xl px-4 py-3.5 flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-full bg-[#F97316]/15 text-[#F97316] border border-[#F97316]/30 flex items-center justify-center shrink-0">
                  <AmbulanceFrontIcon className="w-5 h-5" />
                </div>
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-400">Total Ambulances</div>
                  <div className="text-[28px] font-extrabold text-white leading-tight tabular-nums">
                    {totalAmbulances}
                  </div>
                </div>
              </div>

              {/* Available */}
              <div className="bg-[#18181B] border border-zinc-800 rounded-2xl px-4 py-3.5 flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/25 flex items-center justify-center shrink-0">
                  <Check className="w-5 h-5 stroke-[2.8]" />
                </div>
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-400">Available</div>
                  <div className="text-[28px] font-extrabold text-white leading-tight tabular-nums">
                    {availableAmbulances}
                  </div>
                </div>
              </div>

              {/* Assigned / En Route */}
              <div className="bg-[#18181B] border border-zinc-800 rounded-2xl px-4 py-3.5 flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-full bg-amber-500/15 text-[#FB923C] border border-amber-500/25 flex items-center justify-center shrink-0">
                  <Clock className="w-5 h-5 stroke-[2.4]" />
                </div>
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-400">Assigned / En Route</div>
                  <div className="text-[28px] font-extrabold text-white leading-tight tabular-nums">
                    {assignedAmbulances}
                  </div>
                </div>
              </div>

              {/* Active Requests */}
              <div className="bg-[#18181B] border border-zinc-800 rounded-2xl px-4 py-3.5 flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-full bg-red-500/15 text-red-400 border border-red-500/25 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 stroke-[2.3]" />
                </div>
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-400">Active Requests</div>
                  <div className="text-[28px] font-extrabold text-white leading-tight tabular-nums">
                    {activeRequestsCount}
                  </div>
                </div>
              </div>
            </div>

            {/* Request Queue Sub-Container */}
            <div className="mt-4 bg-[#161619] border border-zinc-800/90 rounded-2xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <QueueClusterIcon className="w-5 h-5 text-[#F97316]" />
                  <h3 className="text-[15.5px] font-extrabold text-white">Request Queue</h3>
                </div>

                <button
                  type="button"
                  onClick={() => openNewDispatchModal()}
                  className="bg-[#F97316] hover:bg-[#EA580C] text-black text-[12.5px] font-bold px-4 py-1.5 rounded-full flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-4 h-4 stroke-[2.5]" />
                  <span>New Dispatch</span>
                </button>
              </div>

              {/* Filter Tabs & Search Bar */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      { key: 'All', label: `All (${allCount})` },
                      { key: 'Pending', label: `Pending (${pendingCount})` },
                      { key: 'In Progress', label: `In Progress (${inProgressCount})` },
                      { key: 'Completed', label: `Completed (${completedCount})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setQueueTab(tab.key)}
                      className={`px-3.5 py-1 rounded-full text-[12.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                        queueTab === tab.key
                          ? 'bg-[#F97316] text-black font-bold shadow-xs'
                          : 'text-zinc-300 hover:bg-zinc-800'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {/* Search Input */}
                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    placeholder="Search by ID, incident or zone..."
                    className="w-full bg-[#09090B] border border-zinc-800 rounded-full pl-9 pr-3.5 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                  />
                </div>
              </div>

              {/* Request Queue Table */}
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-zinc-800 text-[12px] font-medium text-zinc-400">
                      <th className="py-2.5 px-2 font-medium">Request ID</th>
                      <th className="py-2.5 px-2 font-medium">Incident / Type</th>
                      <th className="py-2.5 px-2 font-medium">Location</th>
                      <th className="py-2.5 px-2 font-medium text-center">Priority</th>
                      <th className="py-2.5 px-2 font-medium text-center">Status</th>
                      <th className="py-2.5 px-2 font-medium text-center">Assigned Unit</th>
                      <th className="py-2.5 px-2 font-medium text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/80 text-[13px]">
                    {filteredRequests.map((req) => (
                      <tr key={req.id} className="hover:bg-zinc-800/40 transition-colors">
                        <td className="py-3 px-2 font-extrabold text-white whitespace-nowrap tabular-nums">
                          {req.id}
                        </td>
                        <td className="py-3 px-2 font-medium text-zinc-200">
                          <div>{req.incidentType}</div>
                          <div className="text-[11px] text-zinc-500 font-mono">
                            Req: {req.requiredCapability}
                            {req.etaMinutes !== null ? ` · ETA ${req.etaMinutes} min` : ''}
                          </div>
                        </td>
                        <td className="py-3 px-2 font-medium text-zinc-300 max-w-[160px] leading-snug">
                          {req.locationLabel}
                        </td>
                        <td className="py-3 px-2 text-center whitespace-nowrap">
                          {req.priority === 'P1' && (
                            <span className="inline-block bg-red-500/15 text-red-400 border border-red-500/30 font-bold text-[12px] px-3 py-0.5 rounded-full tabular-nums">
                              &bull; P1
                            </span>
                          )}
                          {req.priority === 'P2' && (
                            <span className="inline-block bg-[#F97316]/15 text-[#FB923C] border border-[#F97316]/35 font-bold text-[12px] px-3 py-0.5 rounded-full tabular-nums">
                              &bull; P2
                            </span>
                          )}
                          {req.priority === 'P3' && (
                            <span className="inline-block bg-zinc-800 text-zinc-300 border border-zinc-700 font-bold text-[12px] px-3 py-0.5 rounded-full tabular-nums">
                              &bull; P3
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-2 text-center whitespace-nowrap">
                          {req.status === 'Pending' && (
                            <span className="inline-block bg-amber-500/15 text-amber-300 border border-amber-500/30 font-bold text-[12px] px-3.5 py-0.5 rounded-full">
                              Pending
                            </span>
                          )}
                          {req.status === 'En Route' && (
                            <span className="inline-block bg-[#F97316]/20 text-[#FB923C] border border-[#F97316]/40 font-bold text-[12px] px-3.5 py-0.5 rounded-full">
                              En Route
                            </span>
                          )}
                          {req.status === 'Completed' && (
                            <span className="inline-block bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-bold text-[12px] px-3.5 py-0.5 rounded-full">
                              Completed
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-2 text-center font-extrabold text-white whitespace-nowrap tabular-nums">
                          {req.assignedUnit ? req.assignedUnit : '—'}
                        </td>
                        <td className="py-3 px-2 text-center whitespace-nowrap">
                          {req.status === 'Pending' && req.retryPayload && (
                            <button
                              type="button"
                              disabled={dispatchSubmitting}
                              onClick={() => void executeDispatch(req.retryPayload!)}
                              className="w-24 py-1.5 rounded-full bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-black font-bold text-[12px] transition-colors cursor-pointer"
                            >
                              Retry
                            </button>
                          )}
                          {req.status === 'En Route' && (
                            <button
                              type="button"
                              onClick={() => {
                                setUpdateModalRequest(req);
                                setUpdateTargetNode('AUTO');
                              }}
                              className="w-24 py-1.5 rounded-full border border-[#F97316] text-[#FB923C] hover:bg-[#F97316]/15 font-semibold text-[12px] transition-colors cursor-pointer bg-transparent"
                            >
                              Update
                            </button>
                          )}
                          {req.status === 'Completed' && (
                            <button
                              type="button"
                              onClick={() => setViewModalRequest(req)}
                              className="w-24 py-1.5 rounded-full border border-zinc-700 text-zinc-200 hover:bg-zinc-800 font-semibold text-[12px] transition-colors cursor-pointer bg-transparent"
                            >
                              View
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {filteredRequests.length === 0 && (
                      <tr>
                        <td colSpan={7} className="py-6 text-center text-xs text-zinc-500">
                          {requests.length === 0
                            ? 'No incidents dispatched yet. Click "+ New Dispatch" to commit a live emergency request via Raft.'
                            : 'No dispatch requests match the current filter.'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* 2. MIDDLE TWO-COLUMN ROW: CLUSTER STATUS & TECHNICAL EVENT LOG */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
            {/* Left Card: Cluster Status (Distributed System) */}
            <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5 flex flex-col justify-between">
              <div>
                {/* Header */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="w-5 h-5 text-[#F97316] stroke-[2.2]" />
                    <h2 className="text-[15.5px] font-extrabold text-white">
                      Cluster Status (Distributed System)
                    </h2>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={clusterActionBusy !== null}
                      onClick={() => void handleHealAllLinks()}
                      className="flex items-center gap-1 bg-[#18181B] hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700/80 text-zinc-200 text-[11px] font-semibold px-2.5 py-1 rounded-full transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Link2 className="w-3 h-3 text-[#FB923C]" />
                      <span>{clusterActionBusy === 'heal' ? 'Healing…' : 'Heal Links'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={clusterActionBusy !== null}
                      onClick={() => void handleResetCluster()}
                      className="flex items-center gap-1 bg-[#18181B] hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700/80 text-zinc-200 text-[11px] font-semibold px-2.5 py-1 rounded-full transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className={`w-3 h-3 text-[#FB923C] ${clusterActionBusy === 'reset' ? 'animate-spin' : ''}`} />
                      <span>{clusterActionBusy === 'reset' ? 'Resetting…' : 'Reset Cluster'}</span>
                    </button>
                    <span className={`${clusterHealthBadge.cls} text-[12px] font-bold px-3 py-1 rounded-full whitespace-nowrap`}>
                      {clusterHealthBadge.label}
                    </span>
                  </div>
                </div>

                {/* Compact Animated Small Circular Servers & Connections */}
                <div className="mt-3.5 bg-[#09090B] border border-zinc-800 rounded-xl px-3 pt-2.5 pb-2">
                  <div className="flex items-center justify-between text-[10.5px] text-zinc-400 px-1">
                    <span className="font-bold uppercase tracking-wider text-[#FB923C]">
                      Live Server Connections
                    </span>
                    <span>Click server circle to crash/restart &middot; Cut links</span>
                  </div>

                  <div className="relative w-full max-w-[520px] h-[180px] mx-auto select-none isolate">
                    {/* SVG Connections & Moving Message Dots */}
                    <svg
                      viewBox="0 0 520 180"
                      className="absolute inset-0 w-full h-full pointer-events-none z-0"
                    >
                      {/* Connecting Lines */}
                      {linksList.map((link) => {
                        const posA = nodePositions[link.a];
                        const posB = nodePositions[link.b];
                        if (!posA || !posB) return null;
                        const geom = computeEdgeGeometry(posA, posB, nodeRadius);
                        const edgeKey = makeEdgeKey(link.a, link.b);
                        return (
                          <line
                            key={edgeKey}
                            x1={geom.x1}
                            y1={geom.y1}
                            x2={geom.x2}
                            y2={geom.y2}
                            stroke={link.blocked ? '#EF4444' : '#3F3F46'}
                            strokeWidth={link.blocked ? '1.6' : '2'}
                            strokeDasharray={link.blocked ? '5 5' : undefined}
                            opacity={link.blocked ? 0.55 : 1}
                          />
                        );
                      })}

                      {/* Animated Message Dots */}
                      {packets.map((pkt) => {
                        const posFrom = nodePositions[pkt.from];
                        const posTo = nodePositions[pkt.to];
                        if (!posFrom || !posTo) return null;
                        const geom = computeEdgeGeometry(posFrom, posTo, nodeRadius);
                        const cx = geom.x1 + (geom.x2 - geom.x1) * pkt.progress;
                        const cy = geom.y1 + (geom.y2 - geom.y1) * pkt.progress;

                        return (
                          <g key={pkt.id} transform={`translate(${cx}, ${cy})`}>
                            {pkt.type === 'heartbeat' && (
                              <>
                                <circle r="6.5" fill="#F97316" opacity="0.28" />
                                <circle r="4.5" fill="#F97316" />
                                {pkt.label && (
                                  <text
                                    x="8"
                                    y="-5"
                                    fill="#FB923C"
                                    fontSize="9.5"
                                    fontFamily="JetBrains Mono, monospace"
                                  >
                                    {pkt.label}
                                  </text>
                                )}
                              </>
                            )}
                            {pkt.type === 'reply' && (
                              <>
                                <circle r="4.5" fill="#FB923C" />
                                <circle r="1.8" fill="#18181B" />
                              </>
                            )}
                            {pkt.type === 'vote' && (
                              <>
                                <circle r="5" fill="#FACC15" />
                                <circle r="2" fill="#18181B" />
                              </>
                            )}
                          </g>
                        );
                      })}

                      {/* Small Server Circles with Radial Progress Rings */}
                      {nodesList.map((node) => {
                        const pos = nodePositions[node.id];
                        if (!pos) return null;
                        const st = node.status;
                        const isOffline = !node.reachable || !st || st.crashed;
                        const isLeader = !isOffline && st.role === 'LEADER';
                        const isCandidate = !isOffline && st.role === 'CANDIDATE';
                        const circumference = 2 * Math.PI * nodeRadius;
                        const vt = visualTimers[node.id];
                        const pct =
                          isOffline || !vt || vt.maxTimer <= 0
                            ? 0
                            : Math.max(0, Math.min(1, vt.timer / vt.maxTimer));
                        const dashOffset = circumference * (1 - pct);

                        return (
                          <g key={node.id} transform={`translate(${pos.x}, ${pos.y})`}>
                            {isLeader && (
                              <circle
                                r={nodeRadius + 4}
                                fill="none"
                                stroke="#F97316"
                                strokeWidth="2"
                                opacity="0.35"
                              />
                            )}
                            <circle
                              r={nodeRadius}
                              fill="#141417"
                              stroke={
                                isOffline
                                  ? '#EF4444'
                                  : isLeader
                                  ? '#F97316'
                                  : isCandidate
                                  ? '#FACC15'
                                  : '#27272A'
                              }
                              strokeWidth="2.5"
                            />
                            {!isOffline && (
                              <circle
                                r={nodeRadius}
                                fill="none"
                                stroke={isLeader ? '#F97316' : isCandidate ? '#FACC15' : '#A1A1AA'}
                                strokeWidth="2.5"
                                strokeDasharray={circumference}
                                strokeDashoffset={dashOffset}
                                strokeLinecap="round"
                                transform="rotate(-90)"
                              />
                            )}
                          </g>
                        );
                      })}
                    </svg>

                    {/* Cut / Heal Link Buttons on Connecting Lines */}
                    {linksList.map((link) => {
                      const posA = nodePositions[link.a];
                      const posB = nodePositions[link.b];
                      if (!posA || !posB) return null;
                      const geom = computeEdgeGeometry(posA, posB, nodeRadius);
                      const edgeKey = makeEdgeKey(link.a, link.b);
                      const isBusy = busyEdgeKey === edgeKey;
                      return (
                        <button
                          key={edgeKey}
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleToggleLink(link)}
                          style={{
                            left: `${(geom.midX / 520) * 100}%`,
                            top: `${(geom.midY / 180) * 100}%`,
                          }}
                          className={`-translate-x-1/2 -translate-y-1/2 absolute z-10 flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[9.5px] font-semibold border transition-colors cursor-pointer disabled:opacity-50 ${
                            link.blocked
                              ? 'bg-red-950/90 border-red-500/60 text-red-300'
                              : 'bg-[#141417] border-zinc-700 text-zinc-400 hover:text-white hover:border-[#F97316]'
                          }`}
                        >
                          <Scissors className="w-2.5 h-2.5" />
                          <span>{link.blocked ? 'Heal' : 'Cut'}</span>
                        </button>
                      );
                    })}

                    {/* Interactive HTML Overlay inside each Small Server Circle */}
                    {nodesList.map((node) => {
                      const pos = nodePositions[node.id];
                      if (!pos) return null;
                      const st = node.status;
                      const isOffline = !node.reachable || !st || st.crashed;
                      const isLeader = !isOffline && st.role === 'LEADER';
                      const isCandidate = !isOffline && st.role === 'CANDIDATE';
                      const roleLabel = isOffline
                        ? !node.reachable
                          ? 'Down'
                          : 'Offline'
                        : isLeader
                        ? 'Leader'
                        : isCandidate
                        ? 'Candidate'
                        : 'Follower';
                      const vt = visualTimers[node.id];
                      const timerText = isOffline ? 'off' : `${(vt?.timer ?? 0).toFixed(1)}s`;
                      const diameter = nodeRadius * 2;

                      return (
                        <button
                          key={node.id}
                          type="button"
                          disabled={busyNodeId === node.id}
                          onClick={() => void handleToggleServerStatus(node)}
                          style={{
                            left: `${(pos.x / 520) * 100}%`,
                            top: `${(pos.y / 180) * 100}%`,
                            width: `${diameter}px`,
                            height: `${diameter}px`,
                          }}
                          title={
                            !node.reachable
                              ? `${node.label} Server is unreachable (${node.error || 'down'})`
                              : `Click to ${st?.crashed ? 'restart' : 'crash'} ${node.label} Server`
                          }
                          className="-translate-x-1/2 -translate-y-1/2 absolute z-10 rounded-full flex flex-col items-center justify-center text-center cursor-pointer group disabled:opacity-60"
                        >
                          <span className="text-[11px] font-extrabold text-white leading-tight group-hover:text-[#FB923C] transition-colors">
                            {node.label}
                          </span>
                          <span
                            className={`text-[8.5px] font-bold uppercase tracking-wider mt-0.5 ${
                              isOffline
                                ? 'text-red-400'
                                : isLeader
                                ? 'text-[#F97316]'
                                : isCandidate
                                ? 'text-yellow-400'
                                : 'text-zinc-300'
                            }`}
                          >
                            {roleLabel}
                          </span>
                          <span className="text-[9px] font-mono text-zinc-400 tabular-nums mt-0.5">
                            {timerText}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Compact Legend */}
                  <div className="flex flex-wrap items-center justify-center gap-4 pt-1 border-t border-zinc-800/80 text-[10px] text-zinc-400">
                    <span className="flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-[#F97316] inline-block" />
                      heartbeat from leader
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-full bg-[#FB923C] inline-flex items-center justify-center">
                        <span className="w-1 h-1 rounded-full bg-[#18181B]" />
                      </span>
                      &quot;got it&quot; reply
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-yellow-400 inline-block" />
                      election vote
                    </span>
                  </div>
                </div>

                {/* Current Term, Commit Index, and Quorum Readouts */}
                <div className="mt-4 flex flex-wrap items-center gap-6 text-[13px] text-zinc-400">
                  <div>
                    <span>Current Term:</span>{' '}
                    <strong className="font-extrabold text-[#F97316] ml-1 tabular-nums">
                      {currentTerm}
                    </strong>
                  </div>
                  <div>
                    <span>Commit Index:</span>{' '}
                    <strong className="font-extrabold text-[#F97316] ml-1 tabular-nums">
                      {commitIndex}
                    </strong>
                  </div>
                  {clusterStatus && (
                    <div>
                      <span>Quorum:</span>{' '}
                      <strong
                        className={`font-extrabold ml-1 tabular-nums ${
                          clusterStatus.quorum_available ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {clusterStatus.active_count}/{clusterStatus.cluster_size}
                      </strong>
                    </div>
                  )}
                </div>

                {/* Server / Region Table */}
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-[#18181B] text-zinc-300 text-[12.5px]">
                        <th className="py-2.5 px-3.5 font-semibold rounded-l-lg">
                          Server / Region
                        </th>
                        <th className="py-2.5 px-3.5 font-semibold text-center">Role</th>
                        <th className="py-2.5 px-3.5 font-semibold">Status</th>
                        <th className="py-2.5 px-3.5 font-semibold rounded-r-lg">
                          Replication Lag
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/80 text-[13.5px]">
                      {nodesList.map((node) => {
                        const st = node.status;
                        const isOffline = !node.reachable || !st || st.crashed;
                        const role = isOffline
                          ? 'Offline'
                          : st.role === 'LEADER'
                          ? 'Leader'
                          : st.role === 'CANDIDATE'
                          ? 'Candidate'
                          : 'Follower';
                        const statusText = !node.reachable
                          ? 'Unreachable'
                          : st?.crashed
                          ? 'Crashed'
                          : 'Healthy';

                        return (
                          <tr key={node.id} className="hover:bg-zinc-800/30">
                            <td className="py-2.5 px-3.5 font-bold text-white whitespace-nowrap">
                              <div>{node.label} Server</div>
                              {node.host && node.port && (
                                <div className="text-[10.5px] font-mono font-normal text-zinc-500">
                                  {node.host}:{node.port}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3.5 text-center whitespace-nowrap">
                              {role === 'Leader' ? (
                                <span className="inline-block bg-[#F97316]/20 text-[#FB923C] border border-[#F97316]/40 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                  Leader
                                </span>
                              ) : role === 'Offline' ? (
                                <span className="inline-block bg-red-500/20 text-red-300 border border-red-500/30 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                  Offline
                                </span>
                              ) : role === 'Candidate' ? (
                                <span className="inline-block bg-yellow-500/15 text-yellow-300 border border-yellow-500/30 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                  Candidate
                                </span>
                              ) : (
                                <span className="inline-block bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                  Follower
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3.5 font-medium text-zinc-200 whitespace-nowrap">
                              {statusText}
                            </td>
                            <td className="py-2.5 px-3.5 font-medium text-zinc-200 whitespace-nowrap tabular-nums">
                              {formatReplicationLag(node)}
                            </td>
                          </tr>
                        );
                      })}
                      {nodesList.length === 0 && (
                        <tr>
                          <td colSpan={4} className="py-5 text-center text-xs text-zinc-500">
                            Connecting to cluster status stream…
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* Right Card: Technical Event Log */}
            <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5 flex flex-col">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[15.5px] font-extrabold text-white">Technical Event Log</h2>
                <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
                  {eventLog.length} events
                </span>
              </div>

              <div className="mt-3 border border-zinc-800 rounded-lg bg-[#09090B] overflow-y-scroll flex-1 max-h-[430px] event-log-scroll font-mono text-[12px]">
                <div className="divide-y divide-zinc-800/80">
                  {eventLog.map((entry) => (
                    <div
                      key={entry.id}
                      className="px-3 py-2 flex items-baseline gap-3 hover:bg-zinc-900"
                    >
                      <span className="text-[#FB923C] shrink-0 w-16 tabular-nums">
                        {entry.time}
                      </span>
                      <span className="text-zinc-300 break-words min-w-0">
                        <strong className="font-bold text-white">{entry.city}</strong>{' '}
                        {entry.message}
                      </span>
                    </div>
                  ))}
                  {eventLog.length === 0 && (
                    <div className="px-3 py-6 text-center text-zinc-500 text-xs">
                      Waiting for live Raft cluster events…
                    </div>
                  )}
                </div>
              </div>
            </section>
          </div>

          {/* 3. AMBULANCE FLEET MANAGEMENT */}
          <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5">
            {/* Header Row */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <AmbulanceSideIcon className="w-5 h-5 text-[#F97316]" />
                <h2 className="text-[17px] font-extrabold text-white tracking-tight">
                  Ambulance Fleet Management
                </h2>
              </div>

              <button
                type="button"
                onClick={() => openNewDispatchModal()}
                className="bg-[#F97316] hover:bg-[#EA580C] text-black text-[12.5px] font-bold px-4 py-2 rounded-full flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-4 h-4 stroke-[2.5]" />
                <span>Dispatch Ambulance</span>
              </button>
            </div>

            {/* Search & Dropdown Filters Row */}
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[240px]">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={fleetSearch}
                  onChange={(e) => setFleetSearch(e.target.value)}
                  placeholder="Search by ID, crew or zone..."
                  className="w-full bg-[#18181B] border border-zinc-800 rounded-full pl-9 pr-4 py-2 text-[12.5px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                />
              </div>

              {/* Station Filter */}
              <div className="relative">
                <select
                  aria-label="Filter by station"
                  value={stationFilter}
                  onChange={(e) => setStationFilter(e.target.value)}
                  className="appearance-none bg-[#18181B] hover:bg-zinc-800 border border-zinc-800 rounded-full pl-4 pr-9 py-2 text-[12.5px] font-bold text-zinc-200 focus:outline-none focus:border-[#F97316] cursor-pointer"
                >
                  {stationsList.map((st) => (
                    <option key={st} value={st} className="bg-[#18181B] text-zinc-100">
                      {st}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-4 h-4 text-zinc-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>

              {/* Status Filter */}
              <div className="relative">
                <select
                  aria-label="Filter by status"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="appearance-none bg-[#18181B] hover:bg-zinc-800 border border-zinc-800 rounded-full pl-4 pr-9 py-2 text-[12.5px] font-bold text-zinc-200 focus:outline-none focus:border-[#F97316] cursor-pointer"
                >
                  <option value="All Status" className="bg-[#18181B] text-zinc-100">
                    All Status
                  </option>
                  <option value="Assigned" className="bg-[#18181B] text-zinc-100">
                    Assigned
                  </option>
                  <option value="Available" className="bg-[#18181B] text-zinc-100">
                    Available
                  </option>
                </select>
                <ChevronDown className="w-4 h-4 text-zinc-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* Fleet Table */}
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#18181B] border-y border-zinc-800 text-[12px] font-bold text-zinc-300">
                    <th className="py-2.5 px-3">
                      <div>Ambulance</div>
                      <div>ID</div>
                    </th>
                    <th className="py-2.5 px-3">
                      <div>Type &amp;</div>
                      <div>Equipment</div>
                    </th>
                    <th className="py-2.5 px-3">Driver &amp; Paramedic</th>
                    <th className="py-2.5 px-3">Current Station</th>
                    <th className="py-2.5 px-3 text-center">Status</th>
                    <th className="py-2.5 px-3 text-center">
                      <div>Assigned</div>
                      <div>Request</div>
                    </th>
                    <th className="py-2.5 px-3 text-center">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/80 text-[13px]">
                  {filteredFleet.map((unit) => (
                    <tr key={unit.id} className="hover:bg-zinc-800/40 transition-colors">
                      <td className="py-3 px-3 font-extrabold text-white whitespace-nowrap tabular-nums">
                        {unit.id}
                      </td>
                      <td className="py-3 px-3 font-medium text-zinc-300 whitespace-nowrap">
                        {unit.typeEquipment}
                      </td>
                      <td className="py-3 px-3 leading-snug">
                        <div className="font-extrabold text-white">{unit.driver} /</div>
                        <div className="text-zinc-400 font-medium text-[12.5px]">
                          {unit.paramedic}
                        </div>
                      </td>
                      <td className="py-3 px-3 font-medium text-zinc-300 max-w-[175px] leading-snug">
                        {unit.station}
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        {unit.status === 'Assigned' && (
                          <span className="inline-block bg-[#F97316]/20 text-[#FB923C] border border-[#F97316]/40 font-bold text-[12px] px-4 py-0.5 rounded-full">
                            Assigned
                          </span>
                        )}
                        {unit.status === 'Available' && (
                          <span className="inline-block bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-bold text-[12px] px-4 py-0.5 rounded-full">
                            Available
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-center font-extrabold text-white whitespace-nowrap tabular-nums">
                        {unit.assignedRequest ? unit.assignedRequest : '—'}
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => setActiveFleetActionUnit(unit)}
                          aria-label={`Actions for ${unit.id}`}
                          className="p-1.5 rounded-lg hover:bg-zinc-800 text-[#F97316] transition-colors cursor-pointer inline-flex items-center justify-center"
                        >
                          <MoreHorizontal className="w-5 h-5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filteredFleet.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-xs text-zinc-500">
                        {fleet.length === 0
                          ? 'Loading replicated fleet state…'
                          : 'No vehicles match the selected filters.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* 4. SHARED RECORD: RESCUE UNITS */}
          <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Layers className="w-5 h-5 text-[#F97316] stroke-[2.2]" />
                <h2 className="text-[17px] font-extrabold text-white tracking-tight">
                  Shared Record: Rescue Units
                </h2>
              </div>
              <span className="text-[12.5px] font-medium text-zinc-400">
                Same on every centre once committed via Raft
              </span>
            </div>

            <div className="mt-4 flex flex-wrap lg:flex-nowrap items-stretch gap-3">
              {/* Live 9 Replicated Rescue Unit Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 flex-1">
                {regionFleet.map((unit) => {
                  const isBusy = unit.status === 'Assigned' && Boolean(unit.assignedRequest);
                  const incidentInfo = unit.assignedRequest
                    ? authoritativeNode?.status?.incidents?.[unit.assignedRequest]
                    : undefined;
                  const description = isBusy
                    ? incidentInfo?.incident_type ||
                      `Zone ${unit.currentZone} · ETA ${incidentInfo?.eta_minutes ?? '?'}m`
                    : `Waiting at ${ZONE_INFO[unit.baseZone]?.city || unit.baseZone} (${unit.capability})`;

                  return (
                    <div
                      key={unit.id}
                      className={`rounded-xl p-3.5 flex flex-col justify-between transition-all relative ${
                        isBusy
                          ? 'border-[1.5px] border-[#F97316] bg-[#F97316]/10 shadow-xs'
                          : 'border border-zinc-800 bg-[#18181B] hover:border-zinc-700 cursor-pointer'
                      }`}
                      onClick={() => {
                        if (!isBusy) {
                          openNewDispatchModal(
                            unit.baseZone,
                            unit.capability === 'ALS' ? 'ALS' : 'AUTO'
                          );
                        }
                      }}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-1">
                          <span className="font-extrabold text-[13.5px] text-white tabular-nums mt-0.5">
                            {unit.id}
                          </span>
                          {isBusy && (
                            <button
                              type="button"
                              disabled={releaseSubmitting === unit.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void executeRelease({
                                  request_id: generateRequestId('rel'),
                                  unit_id: unit.id,
                                  follow_redirects: true,
                                });
                              }}
                              className="bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 border border-zinc-700 text-zinc-100 text-[11px] font-semibold px-2.5 py-0.5 rounded-full transition-colors cursor-pointer"
                            >
                              {releaseSubmitting === unit.id ? '…' : 'Back'}
                            </button>
                          )}
                        </div>

                        <div
                          className={`text-[12.5px] font-extrabold mt-1.5 ${
                            isBusy ? 'text-[#FB923C]' : 'text-emerald-400'
                          }`}
                        >
                          {isBusy ? `On ${unit.assignedRequest}` : 'Available'}
                        </div>

                        <div className="text-[12px] text-zinc-400 font-medium mt-1 leading-snug">
                          {description}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Latest Requests Sub-Card */}
              <div className="w-full lg:w-[310px] shrink-0 border border-zinc-800 bg-[#18181B] rounded-xl p-4">
                <div className="flex items-center gap-2">
                  <ClipboardList className="w-4 h-4 text-[#F97316] stroke-[2.2]" />
                  <h3 className="text-[13.5px] font-extrabold text-white">Latest Requests</h3>
                </div>

                <div className="mt-3 space-y-2.5 text-[12.5px]">
                  {regionRequests.slice(0, 6).map((item) => (
                    <div
                      key={item.id}
                      onClick={() => setViewModalRequest(item)}
                      className="flex items-center justify-between gap-2 hover:bg-zinc-800/50 rounded-md px-1.5 py-1 -mx-1.5 cursor-pointer transition-colors"
                    >
                      <span className="font-bold text-white w-16 shrink-0 tabular-nums">
                        {item.id}
                      </span>
                      <span className="font-semibold text-zinc-300 flex-1 truncate">
                        {item.assignedUnit ? `${item.assignedUnit} · ${item.locationZone}` : item.locationLabel}
                      </span>
                      <span
                        className={`font-bold shrink-0 ${
                          item.status === 'Completed'
                            ? 'text-emerald-400'
                            : item.status === 'Pending'
                            ? 'text-amber-300'
                            : 'text-[#FB923C]'
                        }`}
                      >
                        {item.status === 'Completed' ? 'Resolved' : item.status === 'Pending' ? 'Pending' : 'Assigned'}
                      </span>
                    </div>
                  ))}
                  {regionRequests.length === 0 && (
                    <div className="text-xs text-zinc-500 py-2">
                      No committed requests yet. Click an Available unit card or &quot;+ New Dispatch&quot;.
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>
        </main>
      </div>

      {/* --- LIVE TOAST NOTIFICATIONS --- */}
      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-[calc(100vw-2rem)] pointer-events-none">
          {toasts.map((t) => {
            const borderCls =
              t.tone === 'success'
                ? 'border-emerald-500/40'
                : t.tone === 'warning'
                ? 'border-[#F97316]/50'
                : t.tone === 'error'
                ? 'border-red-500/50'
                : 'border-zinc-700';
            const titleCls =
              t.tone === 'success'
                ? 'text-emerald-400'
                : t.tone === 'warning'
                ? 'text-[#FB923C]'
                : t.tone === 'error'
                ? 'text-red-400'
                : 'text-white';

            return (
              <div
                key={t.id}
                className={`pointer-events-auto bg-[#111113]/95 backdrop-blur-md border ${borderCls} rounded-xl p-3.5 shadow-2xl text-xs`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className={`font-extrabold ${titleCls}`}>{t.title}</div>
                  <button
                    type="button"
                    onClick={() => dismissToast(t.id)}
                    className="text-zinc-500 hover:text-zinc-200 cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                {t.redirectBadge && (
                  <div className="mt-1.5 inline-flex items-center gap-1 bg-[#F97316]/15 border border-[#F97316]/35 text-[#FB923C] font-mono text-[10.5px] font-bold px-2 py-0.5 rounded-full">
                    <ArrowRightLeft className="w-3 h-3" />
                    <span>{t.redirectBadge}</span>
                  </div>
                )}
                {t.detail && <div className="mt-1 text-zinc-300 leading-snug">{t.detail}</div>}
                {t.retryAction && (
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => {
                        dismissToast(t.id);
                        t.retryAction?.();
                      }}
                      className="px-3 py-1 rounded-full bg-[#F97316] hover:bg-[#EA580C] text-black font-bold text-[11px] cursor-pointer"
                    >
                      {t.retryLabel || 'Retry'}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* --- MODALS --- */}

      {/* 1. New Dispatch Modal (POST /cluster/dispatch) */}
      {dispatchModalOpen && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-[#111113] rounded-2xl border border-zinc-800 shadow-2xl max-w-md w-full p-5 text-zinc-100">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-base font-extrabold text-white">New Emergency Dispatch</h3>
              <button
                type="button"
                onClick={() => setDispatchModalOpen(false)}
                className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitDispatchForm} className="mt-4 space-y-3.5 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-zinc-300 mb-1">Incident ID</label>
                  <input
                    type="text"
                    required
                    value={newIncidentId}
                    onChange={(e) => setNewIncidentId(e.target.value)}
                    className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-mono font-semibold text-white focus:outline-none focus:border-[#F97316]"
                  />
                </div>

                <div>
                  <label className="block font-bold text-zinc-300 mb-1">Location Zone</label>
                  <select
                    value={newLocation}
                    onChange={(e) => setNewLocation(e.target.value as ZoneCode)}
                    className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                  >
                    <option value="HEL" className="bg-[#18181B]">
                      HEL — Helsinki
                    </option>
                    <option value="TAM" className="bg-[#18181B]">
                      TAM — Tampere
                    </option>
                    <option value="TUR" className="bg-[#18181B]">
                      TUR — Turku
                    </option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-zinc-300 mb-1">Priority</label>
                  <select
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as BackendPriority)}
                    className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                  >
                    <option value="high" className="bg-[#18181B]">
                      P1 — High (ALS)
                    </option>
                    <option value="medium" className="bg-[#18181B]">
                      P2 — Medium
                    </option>
                    <option value="low" className="bg-[#18181B]">
                      P3 — Low
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-zinc-300 mb-1">Capability</label>
                  <select
                    value={newCapability}
                    onChange={(e) => setNewCapability(e.target.value as 'AUTO' | Capability)}
                    className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                  >
                    <option value="AUTO" className="bg-[#18181B]">
                      Auto (by priority)
                    </option>
                    <option value="BLS" className="bg-[#18181B]">
                      BLS — Basic Life Support
                    </option>
                    <option value="ALS" className="bg-[#18181B]">
                      ALS — Advanced Life Support
                    </option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1">Incident Description / Type</label>
                <input
                  type="text"
                  placeholder="e.g. Cardiac arrest, Kamppi"
                  value={newIncidentType}
                  onChange={(e) => setNewIncidentType(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                />
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1">
                  Target Node (test Follower 307 redirect)
                </label>
                <select
                  value={newTargetNode}
                  onChange={(e) => setNewTargetNode(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                >
                  <option value="AUTO" className="bg-[#18181B]">
                    Auto (Route to Current Leader)
                  </option>
                  {nodesList.map((n) => {
                    const roleTag =
                      !n.reachable || !n.status || n.status.crashed ? 'Offline' : n.status.role;
                    return (
                      <option key={n.id} value={n.id} className="bg-[#18181B]">
                        {n.label} Server ({roleTag})
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDispatchModalOpen(false)}
                  className="px-4 py-2 rounded-full border border-zinc-700 text-zinc-300 font-semibold hover:bg-zinc-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={dispatchSubmitting}
                  className="px-5 py-2 rounded-full bg-[#F97316] disabled:opacity-50 text-black font-bold hover:bg-[#EA580C] cursor-pointer"
                >
                  {dispatchSubmitting ? 'Committing…' : 'Confirm Dispatch'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 2. Update / Release Active Request Modal (POST /cluster/release) */}
      {updateModalRequest && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-[#111113] rounded-2xl border border-zinc-800 shadow-2xl max-w-md w-full p-5 text-zinc-100">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-base font-extrabold text-white">
                Update Request {updateModalRequest.id}
              </h3>
              <button
                type="button"
                onClick={() => setUpdateModalRequest(null)}
                className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-4 space-y-4 text-xs">
              <div className="bg-[#18181B] p-3 rounded-xl space-y-1.5 border border-zinc-800">
                <div>
                  <span className="text-zinc-400">Incident:</span>{' '}
                  <strong className="text-white">{updateModalRequest.incidentType}</strong>
                </div>
                <div>
                  <span className="text-zinc-400">Location:</span>{' '}
                  <strong className="text-white">{updateModalRequest.locationLabel}</strong>
                </div>
                <div>
                  <span className="text-zinc-400">Assigned Unit:</span>{' '}
                  <strong className="text-[#FB923C]">{updateModalRequest.assignedUnit}</strong>
                  {updateModalRequest.etaMinutes !== null && (
                    <span className="text-zinc-400"> · ETA {updateModalRequest.etaMinutes} min</span>
                  )}
                </div>
                <div className="text-[11px] text-zinc-400 pt-1 border-t border-zinc-800">
                  {updateModalRequest.reason}
                </div>
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1.5">
                  Target Node (optional redirect test)
                </label>
                <select
                  value={updateTargetNode}
                  onChange={(e) => setUpdateTargetNode(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                >
                  <option value="AUTO" className="bg-[#18181B]">
                    Auto (Route to Current Leader)
                  </option>
                  {nodesList.map((n) => (
                    <option key={n.id} value={n.id} className="bg-[#18181B]">
                      {n.label} Server ({!n.reachable || n.status?.crashed ? 'Offline' : n.status?.role})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setUpdateModalRequest(null)}
                  className="px-4 py-2 rounded-full border border-zinc-700 text-zinc-300 font-semibold hover:bg-zinc-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!updateModalRequest.assignedUnit || releaseSubmitting !== null}
                  onClick={() => {
                    if (!updateModalRequest.assignedUnit) return;
                    void executeRelease({
                      request_id: generateRequestId('rel'),
                      unit_id: updateModalRequest.assignedUnit,
                      target_node: updateTargetNode === 'AUTO' ? undefined : updateTargetNode,
                      follow_redirects: true,
                    });
                  }}
                  className="px-5 py-2 rounded-full bg-[#F97316] disabled:opacity-50 text-black font-bold hover:bg-[#EA580C] cursor-pointer"
                >
                  {releaseSubmitting ? 'Releasing…' : 'Complete & Release Unit'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3. View Request Details Modal */}
      {viewModalRequest && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-[#111113] rounded-2xl border border-zinc-800 shadow-2xl max-w-md w-full p-5 text-zinc-100">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-base font-extrabold text-white">
                Request Details · {viewModalRequest.id}
              </h3>
              <button
                type="button"
                onClick={() => setViewModalRequest(null)}
                className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-4 space-y-2.5 text-xs">
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Incident / Type</span>
                <span className="font-bold text-white text-right">{viewModalRequest.incidentType}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Location Zone</span>
                <span className="font-bold text-white">{viewModalRequest.locationLabel}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Priority / Capability</span>
                <span className="font-bold text-[#FB923C]">
                  {viewModalRequest.priority} · {viewModalRequest.requiredCapability}
                </span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Status</span>
                <span
                  className={`font-bold ${
                    viewModalRequest.status === 'Completed' ? 'text-emerald-400' : 'text-[#FB923C]'
                  }`}
                >
                  {viewModalRequest.status}
                </span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Assigned Unit &amp; ETA</span>
                <span className="font-bold text-white">
                  {viewModalRequest.assignedUnit || '—'}
                  {viewModalRequest.etaMinutes !== null ? ` (${viewModalRequest.etaMinutes} min)` : ''}
                </span>
              </div>
              <div className="pt-1.5">
                <div className="text-zinc-400 mb-1">Deterministic Selection Reason</div>
                <div className="bg-[#18181B] border border-zinc-800 rounded-xl p-2.5 font-mono text-[11px] text-zinc-300">
                  {viewModalRequest.reason}
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              {viewModalRequest.status === 'En Route' && viewModalRequest.assignedUnit && (
                <button
                  type="button"
                  disabled={releaseSubmitting !== null}
                  onClick={() => {
                    const unitId = viewModalRequest.assignedUnit!;
                    setViewModalRequest(null);
                    void executeRelease({
                      request_id: generateRequestId('rel'),
                      unit_id: unitId,
                      follow_redirects: true,
                    });
                  }}
                  className="px-4 py-2 rounded-full border border-[#F97316] text-[#FB923C] text-xs font-bold hover:bg-[#F97316]/15 cursor-pointer"
                >
                  Release Unit
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewModalRequest(null)}
                className="px-5 py-2 rounded-full bg-[#F97316] text-black text-xs font-bold hover:bg-[#EA580C] cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 4. Manage Fleet Unit Modal */}
      {activeFleetActionUnit && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-[#111113] rounded-2xl border border-zinc-800 shadow-2xl max-w-sm w-full p-5 text-zinc-100">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-base font-extrabold text-white">
                Manage {activeFleetActionUnit.id}
              </h3>
              <button
                type="button"
                onClick={() => setActiveFleetActionUnit(null)}
                className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-xs">
              <div className="bg-[#18181B] border border-zinc-800 rounded-xl p-3 space-y-1">
                <div className="text-zinc-400">
                  Crew: <strong className="text-white">{activeFleetActionUnit.driver}</strong> /{' '}
                  {activeFleetActionUnit.paramedic}
                </div>
                <div className="text-zinc-400">
                  Equipment: <strong className="text-white">{activeFleetActionUnit.typeEquipment}</strong>
                </div>
                <div className="text-zinc-400">
                  Base Zone: <strong className="text-white">{activeFleetActionUnit.baseZone}</strong> ·
                  Status:{' '}
                  <strong
                    className={
                      activeFleetActionUnit.status === 'Assigned'
                        ? 'text-[#FB923C]'
                        : 'text-emerald-400'
                    }
                  >
                    {activeFleetActionUnit.status}
                  </strong>
                </div>
                {activeFleetActionUnit.assignedRequest && (
                  <div className="text-zinc-400">
                    Active Incident:{' '}
                    <strong className="text-[#FB923C]">{activeFleetActionUnit.assignedRequest}</strong>
                  </div>
                )}
              </div>

              {activeFleetActionUnit.status === 'Assigned' ? (
                <button
                  type="button"
                  disabled={releaseSubmitting !== null}
                  onClick={() =>
                    void executeRelease({
                      request_id: generateRequestId('rel'),
                      unit_id: activeFleetActionUnit.id,
                      follow_redirects: true,
                    })
                  }
                  className="w-full py-2.5 rounded-full bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-black font-bold text-xs cursor-pointer transition-colors"
                >
                  {releaseSubmitting === activeFleetActionUnit.id
                    ? 'Releasing via Raft…'
                    : `Release ${activeFleetActionUnit.id} & Return to ${activeFleetActionUnit.baseZone}`}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const zone = activeFleetActionUnit.baseZone;
                    const cap = activeFleetActionUnit.capability === 'ALS' ? 'ALS' : 'AUTO';
                    setActiveFleetActionUnit(null);
                    openNewDispatchModal(zone, cap);
                  }}
                  className="w-full py-2.5 rounded-full bg-[#F97316] hover:bg-[#EA580C] text-black font-bold text-xs cursor-pointer transition-colors"
                >
                  Dispatch Emergency to {ZONE_INFO[activeFleetActionUnit.baseZone]?.city || activeFleetActionUnit.baseZone} ({activeFleetActionUnit.baseZone})
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
