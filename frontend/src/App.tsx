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
  FlaskConical,
  Loader2,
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
type ScenarioKey = 'A' | 'B' | 'C' | 'D' | 'E' | 'RESET';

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
      if (res.reset) {
        return `applied ${idx}: cluster reset (cleared ${String(res.cleared_incidents ?? 0)} incidents)`;
      }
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

// Status shown as a small dot plus quiet text instead of a colored pill.
type DotTone = 'red' | 'amber' | 'accent' | 'green' | 'neutral';
const DOT_COLOR: Record<DotTone, string> = {
  red: 'bg-[#e5484d]',
  amber: 'bg-amber-400',
  accent: 'bg-[#F97316]',
  green: 'bg-[#4cc38a]',
  neutral: 'bg-zinc-500',
};

const DOT_TEXT: Record<DotTone, string> = {
  red: 'text-[#f48a8d]',
  amber: 'text-[#f3c46f]',
  accent: 'text-[#fdac6c]',
  green: 'text-[#6fd6a1]',
  neutral: 'text-zinc-400',
};

function StatusDot({ tone, children }: { tone: DotTone; children: React.ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-2 text-[13px] whitespace-nowrap ${DOT_TEXT[tone]}`}>
      <span className={`w-2 h-2 rounded-full shrink-0 ${DOT_COLOR[tone]}`} />
      {children}
    </span>
  );
}

// Each Raft node keeps one identity color across the event log and server table.
const NODE_COLORS = ['#7cb4f5', '#5fcfc0', '#c9a3f0', '#e8b86a', '#f08fb0'];
const KNOWN_NODE_ORDER = ['helsinki', 'tampere', 'turku'];
function nodeColor(id: string): string {
  const key = id.toLowerCase();
  const known = KNOWN_NODE_ORDER.indexOf(key);
  if (known >= 0) return NODE_COLORS[known];
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return NODE_COLORS[h % NODE_COLORS.length];
}

function eventTone(message: string): DotTone {
  const m = message.toLowerCase();
  if (m.includes('rejected') || m.includes('crash') || m.includes('cut link') || m.includes('error')) return 'red';
  if (m.includes('leader') || m.includes('election') || m.includes('vote') || m.includes('stepped down')) return 'accent';
  if (m.includes('committed') || m.includes('applied') || m.includes('healed') || m.includes('restarted')) return 'green';
  return 'neutral';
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
  const [scenariosDropdownOpen, setScenariosDropdownOpen] = useState(false);
  const [runningScenario, setRunningScenario] = useState<ScenarioKey | null>(null);
  const scenariosMenuRef = useRef<HTMLDivElement | null>(null);
  const regionMenuRef = useRef<HTMLDivElement | null>(null);
  const [queueTab, setQueueTab] = useState<'All' | 'Pending' | 'In Progress' | 'Completed'>('All');
  const [queueSearch, setQueueSearch] = useState('');
  const [fleetSearch, setFleetSearch] = useState('');
  const [stationFilter, setStationFilter] = useState('All Stations');
  const [statusFilter, setStatusFilter] = useState('All Status');

  // Pending 504 Retryable Dispatches (for idempotent retry with same request_id)
  const [pendingRetries, setPendingRetries] = useState<Record<string, PendingDispatchRetry>>({});
  const pendingRetriesRef = useRef<Record<string, PendingDispatchRetry>>({});
  pendingRetriesRef.current = pendingRetries;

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
  const resetEpochRef = useRef<number>(0);

  // Close header dropdowns on outside click or Escape
  useEffect(() => {
    if (!scenariosDropdownOpen && !regionDropdownOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        scenariosDropdownOpen &&
        scenariosMenuRef.current &&
        target &&
        !scenariosMenuRef.current.contains(target)
      ) {
        setScenariosDropdownOpen(false);
      }
      if (
        regionDropdownOpen &&
        regionMenuRef.current &&
        target &&
        !regionMenuRef.current.contains(target)
      ) {
        setRegionDropdownOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setScenariosDropdownOpen(false);
        setRegionDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [scenariosDropdownOpen, regionDropdownOpen]);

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
    const epoch = resetEpochRef.current;
    try {
      const res = await gateway.fetchEvents(cursorsRef.current, 2000);
      if (res.httpStatus === 200 && res.data) {
        if (res.data.cursors) {
          cursorsRef.current = { ...cursorsRef.current, ...res.data.cursors };
        }
        if (epoch !== resetEpochRef.current) {
          return;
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
      return { label: 'Offline', tone: 'red' as DotTone };
    }
    if (!clusterStatus.quorum_available || !clusterStatus.leader_id) {
      return {
        label: clusterStatus.quorum_available ? 'Electing' : 'No quorum',
        tone: 'red' as DotTone,
      };
    }
    const anyBlocked = clusterStatus.links.some((l) => l.blocked);
    if (clusterStatus.active_count < clusterStatus.cluster_size || anyBlocked) {
      return { label: 'Degraded', tone: 'amber' as DotTone };
    }
    return { label: 'Healthy', tone: 'green' as DotTone };
  }, [clusterStatus, gatewayDisconnected]);

  // --- Helper: Generate Next Incident ID ---

  const allocateIncidentId = useCallback(
    (statusOverride?: ClusterStatusResponse | null, prefix = 'INC'): string => {
      const status = statusOverride ?? clusterStatusRef.current;
      const existing = new Set<string>(Object.keys(pendingRetriesRef.current));
      if (status) {
        for (const n of status.nodes) {
          if (n.status?.incidents) {
            for (const k of Object.keys(n.status.incidents)) existing.add(k);
          }
        }
      }
      if (prefix !== 'INC') {
        let n = 1;
        while (existing.has(`${prefix}-${String(n).padStart(3, '0')}`)) {
          n += 1;
        }
        return `${prefix}-${String(n).padStart(3, '0')}`;
      }
      let n = Math.max(incidentCounterRef.current, 1);
      while (existing.has(`INC-${String(n).padStart(3, '0')}`)) {
        n += 1;
      }
      incidentCounterRef.current = n + 1;
      return `INC-${String(n).padStart(3, '0')}`;
    },
    []
  );

  const nextIncidentId = useCallback(() => {
    return allocateIncidentId(undefined, 'INC');
  }, [allocateIncidentId]);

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

  // --- Demo Scenario Execution Helpers (A–E + Global Reset) ---

  const fetchFreshStatus = useCallback(async (): Promise<ClusterStatusResponse | null> => {
    try {
      const res = await gateway.fetchStatus(2500);
      if (res.httpStatus === 200 && res.data && Array.isArray(res.data.nodes)) {
        consecutiveFailuresRef.current = 0;
        setClusterStatus(res.data);
        setActiveOrigin(gateway.getActiveOrigin());
        setKnownPeers(gateway.getKnownPeers());
        setGatewayDisconnected(false);
        syncVisualTimersFromStatus(res.data);
        return res.data;
      }
    } catch {
      // Fall through to failover probe
    }
    const failover = await gateway.probeAndFailover(1500);
    if (failover) {
      consecutiveFailuresRef.current = 0;
      setClusterStatus(failover.status);
      setActiveOrigin(failover.switchedTo);
      setKnownPeers(gateway.getKnownPeers());
      setGatewayDisconnected(false);
      syncVisualTimersFromStatus(failover.status);
      return failover.status;
    }
    return null;
  }, [gateway, syncVisualTimersFromStatus]);

  const pollClusterUntil = useCallback(
    async (
      predicate: (status: ClusterStatusResponse) => boolean,
      timeoutMs = 12000,
      intervalMs = 350
    ): Promise<ClusterStatusResponse | null> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const st = await fetchFreshStatus();
        if (st && predicate(st)) {
          return st;
        }
        await new Promise((resolve) => window.setTimeout(resolve, intervalMs));
      }
      const last = await fetchFreshStatus();
      return last && predicate(last) ? last : null;
    },
    [fetchFreshStatus]
  );

  const findActiveLeaderNode = (status: ClusterStatusResponse): ClusterNodeEntry | null => {
    if (status.leader_id) {
      const exact = status.nodes.find(
        (n) =>
          n.id === status.leader_id &&
          n.reachable &&
          n.status &&
          !n.status.crashed &&
          n.status.role === 'LEADER'
      );
      if (exact) return exact;
    }
    const leaders = status.nodes.filter(
      (n) => n.reachable && n.status && !n.status.crashed && n.status.role === 'LEADER'
    );
    if (leaders.length === 0) return null;
    leaders.sort((a, b) => (b.status?.term ?? 0) - (a.status?.term ?? 0));
    return leaders[0];
  };

  const handleGlobalReset = useCallback(async () => {
    if (runningScenario !== null || clusterActionBusy !== null) return;
    setScenariosDropdownOpen(false);
    setRunningScenario('RESET');
    setClusterActionBusy('reset');
    pushToast(
      {
        tone: 'info',
        title: 'Global Reset · Running',
        detail: 'Healing links, restarting crashed nodes, clearing Request Queue & releasing fleet…',
      },
      3500
    );
    try {
      const res = await gateway.postResetCluster();
      if (res.failedOverFrom) {
        setActiveOrigin(res.origin);
      }
      if (res.httpStatus === 200) {
        const d = res.data;
        // Clear local UI state immediately
        resetEpochRef.current += 1;
        setPendingRetries({});
        incidentCounterRef.current = 1;
        setEventLog([]);

        // Sync event cursors to current latest so old pre-reset logs don't reappear
        try {
          const evRes = await gateway.fetchEvents(cursorsRef.current, 2000);
          if (evRes.httpStatus === 200 && evRes.data) {
            if (evRes.data.cursors) {
              cursorsRef.current = { ...cursorsRef.current, ...evRes.data.cursors };
            }
            if (Array.isArray(evRes.data.events)) {
              for (const ev of evRes.data.events) {
                seenEventKeysRef.current.add(`${ev.node}:${ev.seq}:${ev.ts}`);
              }
            }
          }
        } catch {
          // Ignore transient cursor sync errors
        }
        setEventLog([]);

        // Refresh cluster status immediately
        await fetchFreshStatus();

        const releasedCount = d.released?.length ?? 0;
        const clearedCount = d.cleared_incidents ?? 0;
        pushToast({
          tone: d.ok ? 'success' : 'warning',
          title: d.ok ? 'Global Reset Complete' : 'Global Reset Completed with Warnings',
          detail:
            d.errors?.length > 0
              ? d.errors.join('; ')
              : `Cluster & Request Queue cleared (released ${releasedCount} ${
                  releasedCount === 1 ? 'unit' : 'units'
                }, cleared ${clearedCount} ${clearedCount === 1 ? 'incident' : 'incidents'})`,
        });
      } else {
        pushToast({
          tone: 'error',
          title: `Reset Failed (HTTP ${res.httpStatus})`,
          detail: res.data?.errors?.join('; ') || 'Could not reset cluster.',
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
      setRunningScenario(null);
    }
  }, [clusterActionBusy, fetchFreshStatus, gateway, pushToast, runningScenario]);

  const runDemoScenario = useCallback(
    async (scenario: 'A' | 'B' | 'C' | 'D' | 'E') => {
      if (runningScenario !== null || clusterActionBusy !== null) return;
      setScenariosDropdownOpen(false);
      setRunningScenario(scenario);

      try {
        if (scenario === 'A') {
          const status = await fetchFreshStatus();
          const leader = status ? findActiveLeaderNode(status) : null;
          if (!status || !leader || !leader.status) {
            pushToast({
              tone: 'error',
              title: 'Scenario A · No Active Leader',
              detail: 'Cluster has no active leader. Heal or reset the cluster first.',
            });
            return;
          }

          const units = leader.status.units || {};
          if (units['HEL-AMB-3']?.status === 'BUSY') {
            pushToast(
              {
                tone: 'info',
                title: 'Scenario A · Preparing ALS Pool',
                detail: 'Releasing HEL-AMB-3 so it is the sole available ALS unit…',
              },
              3500
            );
            await gateway.postRelease({
              request_id: generateRequestId('scen-a-rel'),
              unit_id: 'HEL-AMB-3',
              target_node: leader.id,
              follow_redirects: true,
            });
          }

          const zonesToOccupy: ZoneCode[] = [];
          if (units['TAM-AMB-3']?.status === 'AVAILABLE') zonesToOccupy.push('TAM');
          if (units['TUR-AMB-3']?.status === 'AVAILABLE') zonesToOccupy.push('TUR');

          if (zonesToOccupy.length > 0) {
            pushToast(
              {
                tone: 'info',
                title: 'Scenario A · Step 1/2: Occupy TAM/TUR ALS',
                detail: `Dispatching high-priority calls to ${zonesToOccupy.join(' & ')} so HEL-AMB-3 is the sole free ALS unit…`,
              },
              4000
            );
            for (const zone of zonesToOccupy) {
              await gateway.postDispatch({
                request_id: generateRequestId('scen-a-setup'),
                incident_id: allocateIncidentId(status),
                location: zone,
                priority: 'high',
                incident_type: `ALS Setup (${zone})`,
                target_node: leader.id,
                follow_redirects: true,
              });
            }
          }

          const preRaceStatus = (await fetchFreshStatus()) ?? status;
          const activeLeader = findActiveLeaderNode(preRaceStatus) ?? leader;
          const follower = preRaceStatus.nodes.find(
            (n) => n.id !== activeLeader.id && n.reachable && n.status && !n.status.crashed
          );
          const secondTarget = follower ? follower.id : activeLeader.id;

          pushToast(
            {
              tone: 'info',
              title: 'Scenario A · Step 2/2: Racing 2 Concurrent HEL Calls',
              detail: follower
                ? `Sending simultaneous HEL P1 dispatches to ${capitalizeNode(activeLeader.id)} (Leader) & ${capitalizeNode(follower.id)} (Follower → 307)…`
                : `Sending 2 simultaneous HEL P1 dispatches to ${capitalizeNode(activeLeader.id)}…`,
            },
            4500
          );

          const incLeader = allocateIncidentId(preRaceStatus);
          const incFollower = allocateIncidentId(preRaceStatus);

          const [resLeader, resFollower] = await Promise.all([
            gateway.postDispatch({
              request_id: generateRequestId('scen-a-ldr'),
              incident_id: incLeader,
              location: 'HEL',
              priority: 'high',
              incident_type: 'Cardiac Arrest (Race Test)',
              target_node: activeLeader.id,
              follow_redirects: true,
            }),
            gateway.postDispatch({
              request_id: generateRequestId('scen-a-flw'),
              incident_id: incFollower,
              location: 'HEL',
              priority: 'high',
              incident_type: 'Cardiac Arrest (Race Test)',
              target_node: secondTarget,
              follow_redirects: true,
            }),
          ]);

          await fetchFreshStatus();
          void pollEventsNow();

          const results = [resLeader, resFollower];
          const winners = results.filter((r) => r.httpStatus === 200 && r.data.ok);
          const conflicts = results.filter((r) => r.httpStatus === 409);
          const redirected = results.find((r) => Boolean(r.data.redirected_from));
          const redirectBadge = redirected?.data.redirected_from
            ? `307 Redirect: ${capitalizeNode(redirected.data.redirected_from)} → ${capitalizeNode(
                redirected.data.handled_by || activeLeader.id
              )}`
            : undefined;

          if (winners.length === 1 && conflicts.length === 1) {
            pushToast({
              tone: 'success',
              title: 'Scenario A · Race Condition Resolved',
              detail: `${winners[0].data.unit_id || 'HEL-AMB-3'} assigned to 1 request, 1 rejected (409)`,
              redirectBadge,
            });
          } else {
            pushToast({
              tone: 'warning',
              title: `Scenario A · Completed (${winners.length}×200, ${conflicts.length}×409)`,
              detail: `Leader (${capitalizeNode(activeLeader.id)}): HTTP ${resLeader.httpStatus}; Peer (${capitalizeNode(
                secondTarget
              )}): HTTP ${resFollower.httpStatus}.`,
              redirectBadge,
            });
          }
          return;
        }

        if (scenario === 'B') {
          const status = await fetchFreshStatus();
          const oldLeaderNode = status ? findActiveLeaderNode(status) : null;
          if (!status || !oldLeaderNode || !oldLeaderNode.status) {
            pushToast({
              tone: 'warning',
              title: 'Scenario B · No Active Leader',
              detail: 'No active leader found to crash. Restart crashed nodes or heal links first.',
            });
            return;
          }
          const oldLeader = oldLeaderNode.id;
          const oldTerm = oldLeaderNode.status.term;

          pushToast(
            {
              tone: 'info',
              title: `Scenario B · Crashing Leader ${capitalizeNode(oldLeader)}`,
              detail: `Stopping ${capitalizeNode(oldLeader)} (Term ${oldTerm}) and waiting for failover election…`,
            },
            5000
          );

          const crashRes = await gateway.postNodeAdmin(oldLeader, 'crash', {});
          if (crashRes.httpStatus !== 200 || !crashRes.data.ok) {
            pushToast({
              tone: 'error',
              title: 'Scenario B · Crash Failed',
              detail: crashRes.data.error || `HTTP ${crashRes.httpStatus}`,
            });
            return;
          }

          const electedStatus = await pollClusterUntil(
            (st) =>
              st.nodes.some(
                (n) =>
                  n.id !== oldLeader &&
                  n.reachable &&
                  n.status &&
                  !n.status.crashed &&
                  n.status.role === 'LEADER'
              ),
            12000,
            350
          );

          if (!electedStatus) {
            pushToast({
              tone: 'error',
              title: 'Scenario B · Election Timed Out',
              detail: `No new leader elected within 12s after crashing ${capitalizeNode(oldLeader)}.`,
            });
            return;
          }

          const newLeaderNode = electedStatus.nodes.find(
            (n) =>
              n.id !== oldLeader &&
              n.reachable &&
              n.status &&
              !n.status.crashed &&
              n.status.role === 'LEADER'
          )!;
          const newLeader = newLeaderNode.id;
          const newTerm = newLeaderNode.status!.term;

          pushToast(
            {
              tone: 'info',
              title: `Scenario B · Elected ${capitalizeNode(newLeader)} (Term ${newTerm})`,
              detail: 'Sending live failover verification dispatch to new leader…',
            },
            4000
          );

          const dispRes = await gateway.postDispatch({
            request_id: generateRequestId('scen-b'),
            incident_id: allocateIncidentId(electedStatus),
            location: 'TAM',
            priority: 'low',
            incident_type: 'Failover Verification',
            target_node: newLeader,
            follow_redirects: true,
          });

          await fetchFreshStatus();
          void pollEventsNow();

          if (dispRes.httpStatus === 200 && dispRes.data.ok) {
            pushToast({
              tone: 'success',
              title: 'Scenario B · Leader Failover Complete',
              detail: `New leader ${capitalizeNode(newLeader)} elected in Term ${newTerm}, failover dispatch committed (${dispRes.data.unit_id}, #${dispRes.data.index ?? '?'})`,
            });
          } else {
            pushToast({
              tone: 'warning',
              title: `Scenario B · New Leader ${capitalizeNode(newLeader)} (Term ${newTerm})`,
              detail: `Failover dispatch returned HTTP ${dispRes.httpStatus}: ${dispRes.data.error || 'failed'}`,
            });
          }
          return;
        }

        if (scenario === 'C') {
          const status = await fetchFreshStatus();
          if (!status) {
            pushToast({
              tone: 'error',
              title: 'Scenario C · Cluster Unreachable',
              detail: 'Could not query cluster status.',
            });
            return;
          }
          const crashedNodes = status.nodes.filter((n) => n.reachable && n.status?.crashed);
          if (crashedNodes.length === 0) {
            pushToast({
              tone: 'info',
              title: 'No crashed nodes — run Scenario B first',
            });
            return;
          }

          const crashedIds = crashedNodes.map((n) => n.id);
          pushToast(
            {
              tone: 'info',
              title: `Scenario C · Restarting ${crashedIds.map(capitalizeNode).join(', ')}`,
              detail: 'Replaying persisted WAL from disk and waiting for log catch-up…',
            },
            5000
          );

          const restartErrors: string[] = [];
          for (const nid of crashedIds) {
            const res = await gateway.postNodeAdmin(nid, 'restart', {});
            if (res.httpStatus !== 200 || !res.data.ok) {
              restartErrors.push(`${nid}: ${res.data.error || `HTTP ${res.httpStatus}`}`);
            }
          }
          if (restartErrors.length === crashedIds.length) {
            pushToast({
              tone: 'error',
              title: 'Scenario C · Restart Failed',
              detail: restartErrors.join('; '),
            });
            return;
          }

          const syncedStatus = await pollClusterUntil((st) => {
            const ldr = findActiveLeaderNode(st);
            if (!ldr || !ldr.status) return false;
            const targetCommit = ldr.status.commit_index;
            return crashedIds.every((id) => {
              const node = st.nodes.find((n) => n.id === id);
              return Boolean(
                node &&
                  node.reachable &&
                  node.status &&
                  !node.status.crashed &&
                  node.status.last_applied >= targetCommit
              );
            });
          }, 12000, 350);

          void pollEventsNow();

          if (syncedStatus) {
            const ldr = findActiveLeaderNode(syncedStatus);
            const commitNum = ldr?.status?.commit_index ?? 0;
            pushToast({
              tone: 'success',
              title: 'Scenario C · Nodes Caught Up',
              detail: `Restarted ${crashedIds.map(capitalizeNode).join(', ')}, caught up to commit #${commitNum}`,
            });
          } else {
            pushToast({
              tone: 'warning',
              title: 'Scenario C · Restarted (Catch-up Pending)',
              detail: `Restarted ${crashedIds.map(capitalizeNode).join(', ')}, still replicating logs after 12s.`,
            });
          }
          return;
        }

        if (scenario === 'D') {
          const status = await fetchFreshStatus();
          const oldLeaderNode = status ? findActiveLeaderNode(status) : null;
          if (!status || !oldLeaderNode || !oldLeaderNode.status) {
            pushToast({
              tone: 'warning',
              title: 'Scenario D · No Active Leader',
              detail: 'No active leader found to partition.',
            });
            return;
          }

          const oldLeader = oldLeaderNode.id;
          const peers = status.nodes.filter((n) => n.id !== oldLeader).map((n) => n.id);
          if (peers.length === 0) {
            pushToast({
              tone: 'warning',
              title: 'Scenario D · No Peers Found',
              detail: 'Need at least 3 nodes for a 2+1 partition.',
            });
            return;
          }

          pushToast(
            {
              tone: 'info',
              title: `Scenario D · Isolating Leader ${capitalizeNode(oldLeader)}`,
              detail: `Cutting links to ${peers.map(capitalizeNode).join(' & ')} and waiting for majority election…`,
            },
            5000
          );

          for (const peer of peers) {
            await gateway.postNodeAdmin(oldLeader, 'link', { peer, blocked: true });
          }

          const partStatus = await pollClusterUntil(
            (st) =>
              st.nodes.some(
                (n) =>
                  n.id !== oldLeader &&
                  n.reachable &&
                  n.status &&
                  !n.status.crashed &&
                  n.status.role === 'LEADER'
              ),
            12000,
            350
          );

          if (!partStatus) {
            pushToast({
              tone: 'error',
              title: 'Scenario D · Majority Election Timed Out',
              detail: 'Majority partition did not elect a new leader within 12s.',
            });
            return;
          }

          const newLeaderNode = partStatus.nodes.find(
            (n) =>
              n.id !== oldLeader &&
              n.reachable &&
              n.status &&
              !n.status.crashed &&
              n.status.role === 'LEADER'
          )!;
          const newLeader = newLeaderNode.id;

          pushToast(
            {
              tone: 'info',
              title: `Scenario D · Majority Elected ${capitalizeNode(newLeader)}`,
              detail: `Testing majority commit on ${capitalizeNode(newLeader)} vs isolated ${capitalizeNode(oldLeader)} (504)…`,
            },
            6500
          );

          const majInc = allocateIncidentId(partStatus);
          const minInc = allocateIncidentId(partStatus, 'INC-LOST');

          const [majRes, minRes] = await Promise.all([
            gateway.postDispatch({
              request_id: generateRequestId('scen-d-maj'),
              incident_id: majInc,
              location: 'TUR',
              priority: 'low',
              incident_type: 'Majority Partition Call',
              target_node: newLeader,
              follow_redirects: true,
            }),
            gateway.postDispatch({
              request_id: generateRequestId('scen-d-min'),
              incident_id: minInc,
              location: 'HEL',
              priority: 'low',
              incident_type: 'Isolated Minority Call',
              target_node: oldLeader,
              follow_redirects: false,
            }),
          ]);

          await fetchFreshStatus();
          void pollEventsNow();

          const majOk = majRes.httpStatus === 200 && majRes.data.ok;
          const minRejected = minRes.httpStatus === 504;

          if (majOk && minRejected) {
            pushToast({
              tone: 'success',
              title: 'Scenario D · Split-Brain Prevented (2+1)',
              detail: `Majority committed on ${capitalizeNode(newLeader)} (${majRes.data.unit_id}, #${majRes.data.index ?? '?'}); isolated ${capitalizeNode(oldLeader)} returned 504`,
            });
          } else {
            pushToast({
              tone: 'warning',
              title: 'Scenario D · Partition Test Finished',
              detail: `Majority (${capitalizeNode(newLeader)}): HTTP ${majRes.httpStatus}; isolated ${capitalizeNode(oldLeader)}: HTTP ${minRes.httpStatus}`,
            });
          }
          return;
        }

        if (scenario === 'E') {
          pushToast(
            {
              tone: 'info',
              title: 'Scenario E · Healing Partition',
              detail: 'Restoring all network links and waiting for single Leader & commit convergence…',
            },
            5000
          );

          const healRes = await gateway.postHealLinks();
          if (healRes.httpStatus !== 200 || !healRes.data.ok) {
            pushToast({
              tone: 'error',
              title: `Scenario E · Heal Failed (HTTP ${healRes.httpStatus})`,
              detail: healRes.data.error || 'Could not heal links.',
            });
            return;
          }

          const convergedStatus = await pollClusterUntil((st) => {
            if (st.links.some((l) => l.blocked)) return false;
            const active = st.nodes.filter((n) => n.reachable && n.status && !n.status.crashed);
            if (active.length === 0) return false;
            const activeLeaders = active.filter((n) => n.status!.role === 'LEADER');
            if (activeLeaders.length !== 1) return false;
            const commits = new Set(active.map((n) => n.status!.commit_index));
            return (
              commits.size === 1 &&
              active.every((n) => n.status!.last_applied === n.status!.commit_index)
            );
          }, 12000, 350);

          void pollEventsNow();

          if (convergedStatus) {
            const ldr = findActiveLeaderNode(convergedStatus);
            const commitNum = ldr?.status?.commit_index ?? 0;
            pushToast({
              tone: 'success',
              title: 'Scenario E · Partition Healed',
              detail: `Partition healed, converged on ${capitalizeNode(ldr?.id || 'Leader')} (#${commitNum})`,
            });
          } else {
            pushToast({
              tone: 'warning',
              title: 'Scenario E · Links Healed (Converging)',
              detail: 'All links restored; cluster still converging after 12s.',
            });
          }
        }
      } catch (err) {
        pushToast({
          tone: 'error',
          title: `Scenario ${scenario} Error`,
          detail: err instanceof Error ? err.message : 'Unexpected network error.',
        });
      } finally {
        setRunningScenario(null);
        void pollEventsNow();
      }
    },
    [
      allocateIncidentId,
      clusterActionBusy,
      fetchFreshStatus,
      gateway,
      pollClusterUntil,
      pollEventsNow,
      pushToast,
      runningScenario,
    ]
  );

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
    <div className="min-h-screen flex bg-[#101011] text-zinc-100">
      {/* MAIN WORKSPACE */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* TOP HEADER BAR */}
        <header className="bg-[#0f0f10] border-b border-white/[0.08] px-6 h-14 flex items-center justify-between gap-4 sticky top-0 z-40">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-2.5 h-5 rounded-xs bg-[#F97316] inline-block shrink-0" />
            <h1 className="text-[15px] font-medium text-zinc-100 whitespace-nowrap truncate">
              Distributed Ambulance Dispatch System
            </h1>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {/* Subtle Live Gateway Indicator */}
            {clusterStatus && !gatewayDisconnected && (
              <div
                title={`Active API gateway: ${activeOrigin}`}
                className="hidden md:flex items-center gap-2 px-2 text-xs text-zinc-500 font-mono whitespace-nowrap"
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    activeOrigin !== gateway.getInitialOrigin() ? 'bg-amber-400' : 'bg-[#4cc38a]'
                  }`}
                />
                <span>
                  {activeOrigin !== gateway.getInitialOrigin() ? 'failover:' : 'via'}{' '}
                  <strong className="text-zinc-100">{clusterStatus.observed_by}</strong>
                </span>
              </div>
            )}

            {/* Demo Scenarios Dropdown */}
            <div className="relative" ref={scenariosMenuRef}>
              <button
                type="button"
                aria-expanded={scenariosDropdownOpen}
                aria-haspopup="menu"
                onClick={() => {
                  setScenariosDropdownOpen((o) => !o);
                  setRegionDropdownOpen(false);
                }}
                className={`flex items-center gap-2 border rounded-lg px-3 h-8 text-[13px] transition-colors cursor-pointer whitespace-nowrap ${
                  runningScenario
                    ? 'bg-[#F97316]/[0.12] border-[#F97316]/40 text-[#fdac6c]'
                    : 'bg-[#232325] hover:bg-[#2a2a2d] border-white/[0.08] text-zinc-100'
                }`}
              >
                {runningScenario ? (
                  <Loader2 className="w-3.5 h-3.5 text-[#F97316] animate-spin shrink-0" />
                ) : (
                  <FlaskConical className="w-3.5 h-3.5 text-[#F97316] shrink-0" />
                )}
                <span className="font-medium">
                  {runningScenario === 'RESET'
                    ? 'Resetting…'
                    : runningScenario
                    ? `Running ${runningScenario}…`
                    : 'Demo Scenarios'}
                </span>
                <ChevronDown
                  className={`w-4 h-4 text-zinc-400 transition-transform ${
                    scenariosDropdownOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {scenariosDropdownOpen && (
                <div
                  role="menu"
                  className="absolute right-0 mt-1.5 w-[340px] max-w-[calc(100vw-2rem)] bg-[#19191b] rounded-xl shadow-[0_12px_32px_rgba(0,0,0,0.55)] border border-white/[0.08] p-1.5 z-50"
                >
                  <div className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-zinc-500">
                    Simulate
                  </div>

                  {(
                    [
                      {
                        key: 'A' as const,
                        title: 'A · Race Condition',
                        desc: 'Occupy TAM/TUR ALS, race 2 HEL calls across Leader + Follower',
                      },
                      {
                        key: 'B' as const,
                        title: 'B · Crash Leader',
                        desc: 'Crash active Leader, elect new Leader & verify live dispatch',
                      },
                      {
                        key: 'D' as const,
                        title: 'D · Partition Leader (2+1)',
                        desc: 'Isolate Leader, commit on majority (200) & reject minority (504)',
                      },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitem"
                      disabled={runningScenario !== null || clusterActionBusy !== null}
                      onClick={() => void runDemoScenario(item.key)}
                      className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#2a2a2d] disabled:opacity-45 disabled:cursor-not-allowed flex items-start gap-2.5 transition-colors cursor-pointer"
                    >
                      <span className="w-5 h-5 rounded-md bg-[#232325] border border-white/[0.08] font-mono text-[11px] text-[#fdac6c] flex items-center justify-center shrink-0 mt-0.5">
                        {item.key}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-zinc-100 leading-tight">
                          {item.title}
                        </div>
                        <div className="text-[11px] text-zinc-500 mt-0.5 leading-snug">
                          {item.desc}
                        </div>
                      </div>
                      {runningScenario === item.key && (
                        <Loader2 className="w-3.5 h-3.5 text-[#F97316] animate-spin shrink-0 mt-1" />
                      )}
                    </button>
                  ))}

                  <div className="my-1.5 border-t border-white/[0.08]" />

                  <div className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-zinc-500">
                    Recover &amp; Reset
                  </div>

                  {(
                    [
                      {
                        key: 'C' as const,
                        title: 'C · Restart Crashed Nodes',
                        desc: 'Restart crashed nodes & wait for WAL catch-up to Leader',
                      },
                      {
                        key: 'E' as const,
                        title: 'E · Heal Partition',
                        desc: 'Restore links, step down old Leader & converge commit index',
                      },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitem"
                      disabled={runningScenario !== null || clusterActionBusy !== null}
                      onClick={() => void runDemoScenario(item.key)}
                      className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#2a2a2d] disabled:opacity-45 disabled:cursor-not-allowed flex items-start gap-2.5 transition-colors cursor-pointer"
                    >
                      <span className="w-5 h-5 rounded-md bg-[#232325] border border-white/[0.08] font-mono text-[11px] text-[#6fd6a1] flex items-center justify-center shrink-0 mt-0.5">
                        {item.key}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-zinc-100 leading-tight">
                          {item.title}
                        </div>
                        <div className="text-[11px] text-zinc-500 mt-0.5 leading-snug">
                          {item.desc}
                        </div>
                      </div>
                      {runningScenario === item.key && (
                        <Loader2 className="w-3.5 h-3.5 text-[#F97316] animate-spin shrink-0 mt-1" />
                      )}
                    </button>
                  ))}

                  <div className="my-1.5 border-t border-white/[0.06]" />

                  <button
                    type="button"
                    role="menuitem"
                    disabled={runningScenario !== null || clusterActionBusy !== null}
                    onClick={() => void handleGlobalReset()}
                    className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#e5484d]/[0.1] disabled:opacity-45 disabled:cursor-not-allowed flex items-start gap-2.5 transition-colors cursor-pointer"
                  >
                    <span className="w-5 h-5 rounded-md bg-[#e5484d]/[0.12] border border-[#e5484d]/30 text-[#f48a8d] flex items-center justify-center shrink-0 mt-0.5">
                      <RotateCcw
                        className={`w-3 h-3 ${runningScenario === 'RESET' ? 'animate-spin' : ''}`}
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-[#f48a8d] leading-tight">
                        Global Reset
                      </div>
                      <div className="text-[11px] text-zinc-500 mt-0.5 leading-snug">
                        Heal links, restart nodes, clear Request Queue &amp; release all 9 units
                      </div>
                    </div>
                  </button>
                </div>
              )}
            </div>

            {/* Region Selector Dropdown */}
            <div className="relative" ref={regionMenuRef}>
              <button
                type="button"
                onClick={() => {
                  setRegionDropdownOpen((o) => !o);
                  setScenariosDropdownOpen(false);
                }}
                className="flex items-center gap-2 bg-[#232325] hover:bg-[#2a2a2d] border border-white/[0.08] rounded-lg px-3 h-8 text-[13px] text-zinc-400 transition-colors cursor-pointer whitespace-nowrap"
              >
                <span>
                  Region <strong className="font-medium text-zinc-100">{selectedRegion}</strong>
                </span>
                <ChevronDown className="w-4 h-4 text-zinc-400" />
              </button>

              {regionDropdownOpen && (
                <div className="absolute right-0 mt-1 w-48 bg-[#232325] rounded-xl shadow-[0_8px_24px_rgba(0,0,0,0.4)] border border-white/[0.08] p-1 z-50">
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
                        className={`w-full text-left px-3 h-8 rounded-lg text-[13px] hover:bg-[#2a2a2d] flex items-center justify-between cursor-pointer ${
                          selectedRegion === region ? 'text-zinc-100' : 'text-zinc-400'
                        }`}
                      >
                        <span>{region}</span>
                        {selectedRegion === region && <Check className="w-4 h-4 text-[#F97316]" />}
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
          <div className="px-4 md:px-6 pt-6 max-w-[1440px] w-full mx-auto">
            <div className="bg-[#19191b] border border-[#e5484d]/30 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-[#e5484d]/10 text-[#e5484d] flex items-center justify-center shrink-0 mt-0.5">
                  <WifiOff className="w-4 h-4" />
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-medium text-zinc-100">
                    Cluster gateway unreachable, auto-failover exhausted
                  </div>
                  <div className="text-[13px] text-zinc-400">
                    None of the known DEDS nodes responded. If running on course VMs over a single SSH tunnel whose host stopped, re-tunnel to a surviving node:
                  </div>
                  <div className="font-mono text-[11px] bg-[#0f0f10] border border-white/[0.08] rounded-lg px-3 py-1.5 text-zinc-100 inline-block">
                    ssh -L 8001:127.0.0.1:8002 &lt;user&gt;@svm-11.cs.helsinki.fi
                  </div>
                  {knownPeers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-[11px] text-zinc-500">Known peers</span>
                      {knownPeers.map((peerUrl) => (
                        <button
                          key={peerUrl}
                          type="button"
                          onClick={() => void handleManualReconnect(peerUrl)}
                          className="text-[11px] font-mono bg-[#0f0f10] hover:bg-[#2a2a2d] border border-white/[0.08] text-zinc-400 px-2 py-0.5 rounded-md transition-colors cursor-pointer"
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
                className="bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-black text-[13px] font-medium px-4 h-9 rounded-lg flex items-center gap-2 shrink-0 cursor-pointer self-start md:self-center"
              >
                <RefreshCw className={`w-4 h-4 ${retryingConnection ? 'animate-spin' : ''}`} />
                <span>{retryingConnection ? 'Probing…' : 'Retry connection'}</span>
              </button>
            </div>
          </div>
        )}

        {/* MAIN SCROLLABLE CONTENT */}
        <main className="p-4 md:p-6 space-y-6 max-w-[1440px] w-full mx-auto">
          {/* 1. DISPATCHER OPERATIONS CONSOLE */}
          <section className="bg-[#19191b] rounded-2xl border border-white/[0.08] p-5">
            {/* Section Title */}
            <div className="flex items-center gap-2">
              <Monitor className="w-4 h-4 text-zinc-500" />
              <h2 className="text-[15px] font-medium text-zinc-100">
                Dispatcher operations console
              </h2>
            </div>

            {/* 4 KPI Stat Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-5">
              {(
                [
                  ['Total ambulances', totalAmbulances, 'neutral'],
                  ['Available', availableAmbulances, 'green'],
                  ['Assigned / en route', assignedAmbulances, 'accent'],
                  ['Active requests', activeRequestsCount, 'red'],
                ] as const
              ).map(([label, value, tone]) => (
                <div key={label} className="bg-[#111112] border border-white/[0.06] rounded-xl px-5 py-4">
                  <div className="flex items-center gap-2 text-[13px] text-zinc-400">
                    <span className={`w-2 h-2 rounded-full ${DOT_COLOR[tone]}`} />
                    {label}
                  </div>
                  <div
                    className={`mt-2 text-[28px] leading-none font-medium tabular-nums ${
                      value > 0 && tone !== 'neutral' ? DOT_TEXT[tone] : 'text-zinc-100'
                    }`}
                  >
                    {value}
                  </div>
                </div>
              ))}
            </div>

            {/* Request Queue Sub-Container */}
            <div className="mt-8">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <QueueClusterIcon className="w-4 h-4 text-zinc-500" />
                  <h3 className="text-[15px] font-medium text-zinc-100">Request queue</h3>
                </div>

                <button
                  type="button"
                  onClick={() => openNewDispatchModal()}
                  className="bg-[#F97316] hover:bg-[#EA580C] text-black text-[13px] font-medium px-3 h-8 rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-4 h-4" />
                  <span>New dispatch</span>
                </button>
              </div>

              {/* Filter Tabs & Search Bar */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { key: 'All', label: `All (${allCount})` },
                      { key: 'Pending', label: `Pending (${pendingCount})` },
                      { key: 'In Progress', label: `In progress (${inProgressCount})` },
                      { key: 'Completed', label: `Completed (${completedCount})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setQueueTab(tab.key)}
                      className={`px-3 h-8 rounded-lg text-[13px] transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                        queueTab === tab.key
                          ? 'bg-[#F97316]/[0.12] text-[#fdac6c]'
                          : 'text-zinc-400 hover:text-zinc-100'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {/* Search Input */}
                <div className="relative w-full sm:w-64">
                  <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    placeholder="Search requests"
                    className="w-full bg-[#232325] border border-white/[0.08] rounded-lg pl-9 pr-3 h-8 text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                  />
                </div>
              </div>

              {/* Request Queue Table */}
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.08] text-xs text-zinc-400">
                      <th className="h-9 px-3 font-normal">Request ID</th>
                      <th className="h-9 px-3 font-normal">Incident / type</th>
                      <th className="h-9 px-3 font-normal">Location</th>
                      <th className="h-9 px-3 font-normal">Priority</th>
                      <th className="h-9 px-3 font-normal">Status</th>
                      <th className="h-9 px-3 font-normal">Assigned unit</th>
                      <th className="h-9 px-3 font-normal text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06] text-[13px]">
                    {filteredRequests.map((req) => (
                      <tr key={req.id} className="hover:bg-white/[0.03] transition-colors">
                        <td className="py-3 px-3 font-mono text-[13px] text-zinc-100 whitespace-nowrap tabular-nums">
                          {req.id}
                        </td>
                        <td className="py-3 px-3 text-zinc-100">
                          <div>{req.incidentType}</div>
                          <div className="mt-0.5 text-xs text-zinc-500 font-mono">
                            Req: <span className={req.requiredCapability === 'ALS' ? 'text-zinc-300' : ''}>{req.requiredCapability}</span>
                            {req.etaMinutes !== null ? ` · ETA ${req.etaMinutes} min` : ''}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-zinc-400 max-w-[160px] leading-snug">
                          {req.locationLabel}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap font-mono">
                          <StatusDot tone={req.priority === 'P1' ? 'red' : req.priority === 'P2' ? 'amber' : 'neutral'}>
                            {req.priority}
                          </StatusDot>
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          <StatusDot tone={req.status === 'Pending' ? 'amber' : req.status === 'En Route' ? 'accent' : 'green'}>
                            {req.status === 'En Route' ? 'En route' : req.status}
                          </StatusDot>
                        </td>
                        <td className="py-3 px-3 font-mono text-[13px] text-zinc-100 whitespace-nowrap tabular-nums">
                          {req.assignedUnit ? req.assignedUnit : '—'}
                        </td>
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          {req.status === 'Pending' && req.retryPayload && (
                            <button
                              type="button"
                              disabled={dispatchSubmitting}
                              onClick={() => void executeDispatch(req.retryPayload!)}
                              className="w-20 h-7 rounded-md bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-black font-medium text-xs transition-colors cursor-pointer"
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
                              className="w-20 h-7 rounded-md border border-white/[0.08] bg-[#232325] text-zinc-100 hover:bg-[#2a2a2d] font-medium text-xs transition-colors cursor-pointer"
                            >
                              Update
                            </button>
                          )}
                          {req.status === 'Completed' && (
                            <button
                              type="button"
                              onClick={() => setViewModalRequest(req)}
                              className="w-20 h-7 rounded-md border border-white/[0.08] text-zinc-400 hover:text-zinc-100 hover:bg-[#2a2a2d] font-medium text-xs transition-colors cursor-pointer bg-transparent"
                            >
                              View
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {filteredRequests.length === 0 && (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-[13px] text-zinc-500">
                          {requests.length === 0
                            ? 'No incidents dispatched yet. Use New dispatch to commit a live emergency request via Raft.'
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
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
            {/* Left Card: Cluster Status (Distributed System) */}
            <section className="bg-[#19191b] rounded-2xl border border-white/[0.08] p-5 flex flex-col justify-between">
              <div>
                {/* Header */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="w-4 h-4 text-zinc-500" />
                    <h2 className="text-[15px] font-medium text-zinc-100">
                      Cluster status
                    </h2>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={clusterActionBusy !== null || runningScenario !== null}
                      onClick={() => void handleHealAllLinks()}
                      className="flex items-center gap-1.5 bg-[#232325] hover:bg-[#2a2a2d] disabled:opacity-50 border border-white/[0.08] text-zinc-100 text-xs font-medium px-2.5 h-7 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Link2 className="w-3.5 h-3.5 text-zinc-500" />
                      <span>{clusterActionBusy === 'heal' ? 'Healing…' : 'Heal links'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={clusterActionBusy !== null || runningScenario !== null}
                      onClick={() => void handleGlobalReset()}
                      className="flex items-center gap-1.5 bg-[#232325] hover:bg-[#2a2a2d] disabled:opacity-50 border border-white/[0.08] text-zinc-100 text-xs font-medium px-2.5 h-7 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className={`w-3.5 h-3.5 text-zinc-500 ${clusterActionBusy === 'reset' || runningScenario === 'RESET' ? 'animate-spin' : ''}`} />
                      <span>{clusterActionBusy === 'reset' || runningScenario === 'RESET' ? 'Resetting…' : 'Reset cluster'}</span>
                    </button>
                    <span className="pl-2">
                      <StatusDot tone={clusterHealthBadge.tone}>{clusterHealthBadge.label}</StatusDot>
                    </span>
                  </div>
                </div>

                {/* Compact Animated Small Circular Servers & Connections */}
                <div className="mt-4 bg-[#0f0f10] border border-white/[0.06] rounded-xl px-4 pt-3 pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
                    <span className="text-zinc-400">Live server connections</span>
                    <span>Click a server to crash or restart &middot; cut links on the lines</span>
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
                              fill="#19191b"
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
                          className={`-translate-x-1/2 -translate-y-1/2 absolute z-10 flex items-center gap-1 px-1.5 h-5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer disabled:opacity-50 ${
                            link.blocked
                              ? 'bg-[#2a1416] border-[#e5484d]/40 text-[#f2a7aa]'
                              : 'bg-[#19191b] border-white/[0.08] text-zinc-500 hover:text-zinc-100 hover:bg-[#232325]'
                          }`}
                        >
                          <Scissors className="w-3 h-3" />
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
                          <span className="text-[11px] font-medium text-zinc-100 leading-tight group-hover:text-[#F97316] transition-colors">
                            {node.label}
                          </span>
                          <span
                            className={`text-[10px] font-medium mt-0.5 ${
                              isOffline
                                ? 'text-red-400'
                                : isLeader
                                ? 'text-[#F97316]'
                                : isCandidate
                                ? 'text-yellow-400'
                                : 'text-zinc-400'
                            }`}
                          >
                            {roleLabel}
                          </span>
                          <span className="text-[10px] font-mono text-zinc-500 tabular-nums mt-0.5">
                            {timerText}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Compact Legend */}
                  <div className="flex flex-wrap items-center justify-center gap-4 pt-3 border-t border-white/[0.06] text-[11px] text-zinc-500">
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
                <div className="mt-5 flex flex-wrap items-baseline gap-x-8 gap-y-2 text-[13px] text-zinc-500">
                  <div>
                    Current term
                    <span className="ml-2 font-mono text-[#fdac6c] tabular-nums">{currentTerm}</span>
                  </div>
                  <div>
                    Commit index
                    <span className="ml-2 font-mono text-zinc-100 tabular-nums">{commitIndex}</span>
                  </div>
                  {clusterStatus && (
                    <div>
                      Quorum
                      <span
                        className={`ml-2 font-mono tabular-nums ${
                          clusterStatus.quorum_available ? 'text-[#6fd6a1]' : 'text-[#f48a8d]'
                        }`}
                      >
                        {clusterStatus.active_count}/{clusterStatus.cluster_size}
                      </span>
                    </div>
                  )}
                </div>

                {/* Server / Region Table */}
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.08] text-xs text-zinc-400">
                        <th className="h-9 px-3 font-normal">Server / region</th>
                        <th className="h-9 px-3 font-normal">Role</th>
                        <th className="h-9 px-3 font-normal">Status</th>
                        <th className="h-9 px-3 font-normal">Replication lag</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.06] text-[13px]">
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
                          <tr key={node.id} className="hover:bg-white/[0.03]">
                            <td className="py-2.5 px-3 text-zinc-100 whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: nodeColor(node.id) }} />
                                {node.label} Server
                              </div>
                              {node.host && node.port && (
                                <div className="pl-4 text-xs font-mono text-zinc-500">
                                  {node.host}:{node.port}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <StatusDot
                                tone={
                                  role === 'Leader'
                                    ? 'accent'
                                    : role === 'Offline'
                                    ? 'red'
                                    : role === 'Candidate'
                                    ? 'amber'
                                    : 'neutral'
                                }
                              >
                                {role}
                              </StatusDot>
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span className={statusText === 'Healthy' ? DOT_TEXT.green : DOT_TEXT.red}>{statusText}</span>
                            </td>
                            <td
                              className={`py-2.5 px-3 font-mono whitespace-nowrap tabular-nums ${
                                formatReplicationLag(node).includes('behind') ? DOT_TEXT.amber : 'text-zinc-400'
                              }`}
                            >
                              {formatReplicationLag(node)}
                            </td>
                          </tr>
                        );
                      })}
                      {nodesList.length === 0 && (
                        <tr>
                          <td colSpan={4} className="py-8 text-center text-[13px] text-zinc-500">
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
            <section className="bg-[#19191b] rounded-2xl border border-white/[0.08] p-5 flex flex-col">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[15px] font-medium text-zinc-100">Technical event log</h2>
                <span className="text-xs font-mono text-zinc-500 tabular-nums">
                  {eventLog.length} events
                </span>
              </div>

              <div className="mt-4 relative flex-1 min-h-[430px] lg:min-h-0">
              <div className="absolute inset-0 border border-white/[0.06] rounded-xl bg-[#0f0f10] overflow-y-scroll event-log-scroll font-mono text-[12px]">
                <div className="divide-y divide-white/[0.06]">
                  {eventLog.map((entry) => (
                    <div
                      key={entry.id}
                      className="px-3 py-2 flex items-baseline gap-3 hover:bg-white/[0.03]"
                    >
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 self-start mt-1.5 ${DOT_COLOR[eventTone(entry.message)]}`} />
                      <span className="text-zinc-500 shrink-0 w-16 tabular-nums">
                        {entry.time}
                      </span>
                      <span className="text-zinc-400 break-words min-w-0">
                        <strong className="font-medium" style={{ color: nodeColor(entry.city) }}>
                          {entry.city}
                        </strong>{' '}
                        {entry.message}
                      </span>
                    </div>
                  ))}
                  {eventLog.length === 0 && (
                    <div className="px-3 py-8 text-center text-zinc-500 text-[13px]">
                      Waiting for live Raft cluster events…
                    </div>
                  )}
                </div>
              </div>
              </div>
            </section>
          </div>

          {/* 3. AMBULANCE FLEET MANAGEMENT */}
          <section className="bg-[#19191b] rounded-2xl border border-white/[0.08] p-5">
            {/* Header Row */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AmbulanceSideIcon className="w-4 h-4 text-zinc-500" />
                <h2 className="text-[15px] font-medium text-zinc-100">
                  Ambulance fleet
                </h2>
              </div>

              <button
                type="button"
                onClick={() => openNewDispatchModal()}
                className="bg-[#F97316] hover:bg-[#EA580C] text-black text-[13px] font-medium px-3 h-8 rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                <span>Dispatch ambulance</span>
              </button>
            </div>

            {/* Search & Dropdown Filters Row */}
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[240px]">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={fleetSearch}
                  onChange={(e) => setFleetSearch(e.target.value)}
                  placeholder="Search units"
                  className="w-full bg-[#232325] border border-white/[0.08] rounded-lg pl-9 pr-3 h-8 text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                />
              </div>

              {/* Station Filter */}
              <div className="relative">
                <select
                  aria-label="Filter by station"
                  value={stationFilter}
                  onChange={(e) => setStationFilter(e.target.value)}
                  className="appearance-none bg-[#232325] hover:bg-[#2a2a2d] border border-white/[0.08] rounded-lg pl-3 pr-9 h-8 text-[13px] text-zinc-100 focus:outline-none focus:border-[#F97316] cursor-pointer"
                >
                  {stationsList.map((st) => (
                    <option key={st} value={st} className="bg-[#232325] text-zinc-100">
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
                  className="appearance-none bg-[#232325] hover:bg-[#2a2a2d] border border-white/[0.08] rounded-lg pl-3 pr-9 h-8 text-[13px] text-zinc-100 focus:outline-none focus:border-[#F97316] cursor-pointer"
                >
                  <option value="All Status" className="bg-[#232325] text-zinc-100">
                    All statuses
                  </option>
                  <option value="Assigned" className="bg-[#232325] text-zinc-100">
                    Assigned
                  </option>
                  <option value="Available" className="bg-[#232325] text-zinc-100">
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
                  <tr className="border-b border-white/[0.08] text-xs text-zinc-400">
                    <th className="h-9 px-3 font-normal">Ambulance ID</th>
                    <th className="h-9 px-3 font-normal">Type &amp; equipment</th>
                    <th className="h-9 px-3 font-normal">Driver &amp; paramedic</th>
                    <th className="h-9 px-3 font-normal">Current station</th>
                    <th className="h-9 px-3 font-normal">Status</th>
                    <th className="h-9 px-3 font-normal">Assigned request</th>
                    <th className="h-9 px-3 font-normal text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06] text-[13px]">
                  {filteredFleet.map((unit) => (
                    <tr key={unit.id} className="hover:bg-white/[0.03] transition-colors">
                      <td className="py-3 px-3 font-mono text-zinc-100 whitespace-nowrap tabular-nums">
                        {unit.id}
                      </td>
                      <td className={`py-3 px-3 whitespace-nowrap ${unit.capability === 'ALS' ? 'text-zinc-100' : 'text-zinc-500'}`}>
                        {unit.typeEquipment}
                      </td>
                      <td className="py-3 px-3 leading-snug">
                        <div className="text-zinc-100">{unit.driver} /</div>
                        <div className="mt-0.5 text-zinc-500 text-xs">
                          {unit.paramedic}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-zinc-400 max-w-[175px] leading-snug">
                        {unit.station}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <StatusDot tone={unit.status === 'Assigned' ? 'accent' : 'green'}>{unit.status}</StatusDot>
                      </td>
                      <td className="py-3 px-3 font-mono text-zinc-100 whitespace-nowrap tabular-nums">
                        {unit.assignedRequest ? unit.assignedRequest : '—'}
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => setActiveFleetActionUnit(unit)}
                          aria-label={`Actions for ${unit.id}`}
                          className="w-7 h-7 rounded-md hover:bg-[#2a2a2d] text-zinc-400 hover:text-zinc-100 transition-colors cursor-pointer inline-flex items-center justify-center"
                        >
                          <MoreHorizontal className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filteredFleet.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-[13px] text-zinc-500">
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
          <section className="bg-[#19191b] rounded-2xl border border-white/[0.08] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-zinc-500" />
                <h2 className="text-[15px] font-medium text-zinc-100">
                  Shared record: rescue units
                </h2>
              </div>
              <span className="text-[13px] text-zinc-500">
                Same on every centre once committed via Raft
              </span>
            </div>

            <div className="mt-5 flex flex-wrap lg:flex-nowrap items-stretch gap-4">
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
                      className={`rounded-xl p-4 flex flex-col justify-between transition-colors relative ${
                        isBusy
                          ? 'border border-[#F97316]/45 bg-[#F97316]/[0.07]'
                          : 'border border-[#4cc38a]/20 bg-[#4cc38a]/[0.04] hover:bg-[#4cc38a]/[0.08] hover:border-[#4cc38a]/35 cursor-pointer'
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
                          <span className="font-mono text-[13px] text-zinc-100 tabular-nums leading-7">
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
                              className="bg-[#232325] hover:bg-[#2a2a2d] disabled:opacity-50 border border-white/[0.08] text-zinc-100 text-xs font-medium px-2.5 h-7 rounded-md transition-colors cursor-pointer"
                            >
                              {releaseSubmitting === unit.id ? '…' : 'Back'}
                            </button>
                          )}
                        </div>

                        <div className="mt-2">
                          <StatusDot tone={isBusy ? 'accent' : 'green'}>
                            {isBusy ? `On ${unit.assignedRequest}` : 'Available'}
                          </StatusDot>
                        </div>

                        <div className="text-xs text-zinc-500 mt-1 leading-snug">
                          {description}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Latest Requests Sub-Card */}
              <div className="w-full lg:w-[320px] shrink-0 border border-white/[0.06] bg-[#0f0f10] rounded-xl p-4">
                <div className="flex items-center gap-2">
                  <ClipboardList className="w-4 h-4 text-zinc-500" />
                  <h3 className="text-sm font-medium text-zinc-100">Latest requests</h3>
                </div>

                <div className="mt-3 space-y-0.5 text-[13px]">
                  {regionRequests.slice(0, 6).map((item) => (
                    <div
                      key={item.id}
                      onClick={() => setViewModalRequest(item)}
                      className="flex items-center justify-between gap-3 hover:bg-white/[0.04] rounded-md px-2 h-8 -mx-2 cursor-pointer transition-colors"
                    >
                      <span className="font-mono text-zinc-100 w-16 shrink-0 tabular-nums">
                        {item.id}
                      </span>
                      <span className="text-zinc-400 flex-1 truncate">
                        {item.assignedUnit ? `${item.assignedUnit} · ${item.locationZone}` : item.locationLabel}
                      </span>
                      <StatusDot tone={item.status === 'Completed' ? 'green' : item.status === 'Pending' ? 'amber' : 'accent'}>
                        {item.status === 'Completed' ? 'Resolved' : item.status === 'Pending' ? 'Pending' : 'Assigned'}
                      </StatusDot>
                    </div>
                  ))}
                  {regionRequests.length === 0 && (
                    <div className="text-[13px] text-zinc-500 py-2">
                      No committed requests yet. Click an available unit card or New dispatch.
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
            const toastTone: DotTone =
              t.tone === 'success' ? 'green' : t.tone === 'warning' ? 'amber' : t.tone === 'error' ? 'red' : 'neutral';

            return (
              <div
                key={t.id}
                className="pointer-events-auto bg-[#232325] border border-white/[0.08] rounded-xl p-4 shadow-[0_8px_24px_rgba(0,0,0,0.4)] text-[13px]"
              >
                <div className="flex items-start justify-between gap-2">
                  <StatusDot tone={toastTone}>{t.title}</StatusDot>
                  <button
                    type="button"
                    onClick={() => dismissToast(t.id)}
                    className="text-zinc-500 hover:text-zinc-100 cursor-pointer shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {t.redirectBadge && (
                  <div className="mt-2 pl-3.5 flex items-center gap-1.5 text-zinc-500 font-mono text-xs">
                    <ArrowRightLeft className="w-3.5 h-3.5" />
                    <span>{t.redirectBadge}</span>
                  </div>
                )}
                {t.detail && <div className="mt-1 pl-3.5 text-zinc-400 leading-snug">{t.detail}</div>}
                {t.retryAction && (
                  <div className="mt-3 pl-3.5">
                    <button
                      type="button"
                      onClick={() => {
                        dismissToast(t.id);
                        t.retryAction?.();
                      }}
                      className="px-3 h-7 rounded-md bg-[#F97316] hover:bg-[#EA580C] text-black font-medium text-xs cursor-pointer transition-colors"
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
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <div className="bg-[#19191b] rounded-2xl border border-white/[0.08] shadow-[0_8px_24px_rgba(0,0,0,0.4)] max-w-md w-full p-6 text-zinc-100">
            <div className="flex items-center justify-between pb-4 border-b border-white/[0.08]">
              <h3 className="text-[15px] font-medium text-zinc-100">New emergency dispatch</h3>
              <button
                type="button"
                onClick={() => setDispatchModalOpen(false)}
                className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitDispatchForm} className="mt-5 space-y-4 text-[13px]">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-zinc-400 mb-1.5">Incident ID</label>
                  <input
                    type="text"
                    required
                    value={newIncidentId}
                    onChange={(e) => setNewIncidentId(e.target.value)}
                    className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 font-mono text-zinc-100 focus:outline-none focus:border-[#F97316]"
                  />
                </div>

                <div>
                  <label className="block text-zinc-400 mb-1.5">Location zone</label>
                  <select
                    value={newLocation}
                    onChange={(e) => setNewLocation(e.target.value as ZoneCode)}
                    className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 text-zinc-100 focus:outline-none focus:border-[#F97316]"
                  >
                    <option value="HEL" className="bg-[#232325]">
                      HEL — Helsinki
                    </option>
                    <option value="TAM" className="bg-[#232325]">
                      TAM — Tampere
                    </option>
                    <option value="TUR" className="bg-[#232325]">
                      TUR — Turku
                    </option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-zinc-400 mb-1.5">Priority</label>
                  <select
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as BackendPriority)}
                    className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 text-zinc-100 focus:outline-none focus:border-[#F97316]"
                  >
                    <option value="high" className="bg-[#232325]">
                      P1 — High (ALS)
                    </option>
                    <option value="medium" className="bg-[#232325]">
                      P2 — Medium
                    </option>
                    <option value="low" className="bg-[#232325]">
                      P3 — Low
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-zinc-400 mb-1.5">Capability</label>
                  <select
                    value={newCapability}
                    onChange={(e) => setNewCapability(e.target.value as 'AUTO' | Capability)}
                    className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 text-zinc-100 focus:outline-none focus:border-[#F97316]"
                  >
                    <option value="AUTO" className="bg-[#232325]">
                      Auto (by priority)
                    </option>
                    <option value="BLS" className="bg-[#232325]">
                      BLS — Basic Life Support
                    </option>
                    <option value="ALS" className="bg-[#232325]">
                      ALS — Advanced Life Support
                    </option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-zinc-400 mb-1.5">Incident description / type</label>
                <input
                  type="text"
                  placeholder="e.g. Cardiac arrest, Kamppi"
                  value={newIncidentType}
                  onChange={(e) => setNewIncidentType(e.target.value)}
                  className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                />
              </div>

              <div>
                <label className="block text-zinc-400 mb-1.5">
                  Target node (test follower 307 redirect)
                </label>
                <select
                  value={newTargetNode}
                  onChange={(e) => setNewTargetNode(e.target.value)}
                  className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 text-zinc-100 focus:outline-none focus:border-[#F97316]"
                >
                  <option value="AUTO" className="bg-[#232325]">
                    Auto (route to current leader)
                  </option>
                  {nodesList.map((n) => {
                    const roleTag =
                      !n.reachable || !n.status || n.status.crashed ? 'Offline' : n.status.role;
                    return (
                      <option key={n.id} value={n.id} className="bg-[#232325]">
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
                  className="px-4 h-9 rounded-lg border border-white/[0.08] bg-[#232325] text-zinc-100 font-medium hover:bg-[#2a2a2d] cursor-pointer transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={dispatchSubmitting}
                  className="px-4 h-9 rounded-lg bg-[#F97316] disabled:opacity-50 text-black font-medium hover:bg-[#EA580C] cursor-pointer transition-colors"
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
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <div className="bg-[#19191b] rounded-2xl border border-white/[0.08] shadow-[0_8px_24px_rgba(0,0,0,0.4)] max-w-md w-full p-6 text-zinc-100">
            <div className="flex items-center justify-between pb-4 border-b border-white/[0.08]">
              <h3 className="text-[15px] font-medium text-zinc-100">
                Update Request {updateModalRequest.id}
              </h3>
              <button
                type="button"
                onClick={() => setUpdateModalRequest(null)}
                className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-5 space-y-4 text-[13px]">
              <div className="bg-[#0f0f10] p-4 rounded-xl space-y-2 border border-white/[0.06]">
                <div>
                  <span className="text-zinc-400">Incident:</span>{' '}
                  <strong className="font-medium text-zinc-100">{updateModalRequest.incidentType}</strong>
                </div>
                <div>
                  <span className="text-zinc-400">Location:</span>{' '}
                  <strong className="font-medium text-zinc-100">{updateModalRequest.locationLabel}</strong>
                </div>
                <div>
                  <span className="text-zinc-400">Assigned unit:</span>{' '}
                  <strong className="font-medium text-zinc-100">{updateModalRequest.assignedUnit}</strong>
                  {updateModalRequest.etaMinutes !== null && (
                    <span className="text-zinc-400"> · ETA {updateModalRequest.etaMinutes} min</span>
                  )}
                </div>
                <div className="text-xs text-zinc-500 pt-2 border-t border-white/[0.06]">
                  {updateModalRequest.reason}
                </div>
              </div>

              <div>
                <label className="block text-zinc-400 mb-1.5">
                  Target node (optional redirect test)
                </label>
                <select
                  value={updateTargetNode}
                  onChange={(e) => setUpdateTargetNode(e.target.value)}
                  className="w-full bg-[#232325] border border-white/[0.08] rounded-lg px-3 h-9 text-zinc-100 focus:outline-none focus:border-[#F97316]"
                >
                  <option value="AUTO" className="bg-[#232325]">
                    Auto (route to current leader)
                  </option>
                  {nodesList.map((n) => (
                    <option key={n.id} value={n.id} className="bg-[#232325]">
                      {n.label} Server ({!n.reachable || n.status?.crashed ? 'Offline' : n.status?.role})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setUpdateModalRequest(null)}
                  className="px-4 h-9 rounded-lg border border-white/[0.08] bg-[#232325] text-zinc-100 font-medium hover:bg-[#2a2a2d] cursor-pointer transition-colors"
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
                  className="px-4 h-9 rounded-lg bg-[#F97316] disabled:opacity-50 text-black font-medium hover:bg-[#EA580C] cursor-pointer transition-colors"
                >
                  {releaseSubmitting ? 'Releasing…' : 'Complete & release unit'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3. View Request Details Modal */}
      {viewModalRequest && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <div className="bg-[#19191b] rounded-2xl border border-white/[0.08] shadow-[0_8px_24px_rgba(0,0,0,0.4)] max-w-md w-full p-6 text-zinc-100">
            <div className="flex items-center justify-between pb-4 border-b border-white/[0.08]">
              <h3 className="text-[15px] font-medium text-zinc-100">
                Request details · {viewModalRequest.id}
              </h3>
              <button
                type="button"
                onClick={() => setViewModalRequest(null)}
                className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-5 space-y-2.5 text-[13px]">
              <div className="flex justify-between gap-4 py-2 border-b border-white/[0.06]">
                <span className="text-zinc-400">Incident / type</span>
                <span className="font-medium text-zinc-100 text-right">{viewModalRequest.incidentType}</span>
              </div>
              <div className="flex justify-between gap-4 py-2 border-b border-white/[0.06]">
                <span className="text-zinc-400">Location zone</span>
                <span className="font-medium text-zinc-100">{viewModalRequest.locationLabel}</span>
              </div>
              <div className="flex justify-between gap-4 py-2 border-b border-white/[0.06]">
                <span className="text-zinc-400">Priority / capability</span>
                <span className="font-medium text-zinc-100">
                  {viewModalRequest.priority} · {viewModalRequest.requiredCapability}
                </span>
              </div>
              <div className="flex justify-between gap-4 py-2 border-b border-white/[0.06]">
                <span className="text-zinc-400">Status</span>
                <span
                  className={`font-medium ${
                    viewModalRequest.status === 'Completed' ? 'text-[#4cc38a]' : 'text-[#F97316]'
                  }`}
                >
                  {viewModalRequest.status}
                </span>
              </div>
              <div className="flex justify-between gap-4 py-2 border-b border-white/[0.06]">
                <span className="text-zinc-400">Assigned unit &amp; ETA</span>
                <span className="font-medium text-zinc-100">
                  {viewModalRequest.assignedUnit || '—'}
                  {viewModalRequest.etaMinutes !== null ? ` (${viewModalRequest.etaMinutes} min)` : ''}
                </span>
              </div>
              <div className="pt-1.5">
                <div className="text-zinc-400 mb-1">Deterministic selection reason</div>
                <div className="bg-[#0f0f10] border border-white/[0.06] rounded-lg p-3 font-mono text-xs text-zinc-400">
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
                  className="px-4 h-9 rounded-lg border border-white/[0.08] bg-[#232325] text-zinc-100 text-[13px] font-medium hover:bg-[#2a2a2d] cursor-pointer transition-colors"
                >
                  Release Unit
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewModalRequest(null)}
                className="px-4 h-9 rounded-lg bg-[#F97316] text-black text-[13px] font-medium hover:bg-[#EA580C] cursor-pointer transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 4. Manage Fleet Unit Modal */}
      {activeFleetActionUnit && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <div className="bg-[#19191b] rounded-2xl border border-white/[0.08] shadow-[0_8px_24px_rgba(0,0,0,0.4)] max-w-sm w-full p-6 text-zinc-100">
            <div className="flex items-center justify-between pb-4 border-b border-white/[0.08]">
              <h3 className="text-[15px] font-medium text-zinc-100">
                Manage {activeFleetActionUnit.id}
              </h3>
              <button
                type="button"
                onClick={() => setActiveFleetActionUnit(null)}
                className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-5 space-y-3 text-[13px]">
              <div className="bg-[#0f0f10] border border-white/[0.06] rounded-xl p-4 space-y-1.5">
                <div className="text-zinc-400">
                  Crew: <strong className="font-medium text-zinc-100">{activeFleetActionUnit.driver}</strong> /{' '}
                  {activeFleetActionUnit.paramedic}
                </div>
                <div className="text-zinc-400">
                  Equipment: <strong className="font-medium text-zinc-100">{activeFleetActionUnit.typeEquipment}</strong>
                </div>
                <div className="text-zinc-400">
                  Base zone: <strong className="font-medium text-zinc-100">{activeFleetActionUnit.baseZone}</strong> ·
                  Status:{' '}
                  <strong
                    className={
                      activeFleetActionUnit.status === 'Assigned'
                        ? 'text-[#F97316]'
                        : 'text-[#4cc38a]'
                    }
                  >
                    {activeFleetActionUnit.status}
                  </strong>
                </div>
                {activeFleetActionUnit.assignedRequest && (
                  <div className="text-zinc-400">
                    Active incident:{' '}
                    <strong className="font-medium text-zinc-100">{activeFleetActionUnit.assignedRequest}</strong>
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
                  className="w-full h-10 rounded-lg bg-[#F97316] hover:bg-[#EA580C] disabled:opacity-50 text-black font-medium text-[13px] cursor-pointer transition-colors"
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
                  className="w-full h-10 rounded-lg bg-[#F97316] hover:bg-[#EA580C] text-black font-medium text-[13px] cursor-pointer transition-colors"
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
