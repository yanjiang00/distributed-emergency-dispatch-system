/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect, useRef } from 'react';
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
} from 'lucide-react';

// --- Types ---

type Priority = 'P1' | 'P2' | 'P3';
type RequestStatus = 'Pending' | 'En Route' | 'Completed';
type FleetStatus = 'Assigned' | 'Available' | 'Offline';

interface DispatchRequest {
  id: string;
  patientName: string;
  location: string;
  priority: Priority;
  status: RequestStatus;
  assignedUnit: string | null;
}

interface AmbulanceUnit {
  id: string;
  typeEquipment: string;
  driver: string;
  paramedic: string;
  station: string;
  status: FleetStatus;
  assignedRequest: string | null;
}

interface EventLogEntry {
  id: string;
  time: string;
  city: string;
  message: string;
}

interface SharedRescueUnit {
  id: string;
  incidentId: string | null;
  statusText: string;
  description: string;
}

interface SharedLatestRequest {
  incidentId: string;
  summary: string;
  status: 'Assigned' | 'Resolved';
}

// --- Raft Cluster Animation Types ---

type ServerId = 'helsinki' | 'tampere' | 'espoo';
type ServerRole = 'Leader' | 'Follower' | 'Candidate' | 'Offline';
type EdgeId = 'helsinki-tampere' | 'tampere-espoo' | 'helsinki-espoo';
type PacketType = 'heartbeat' | 'reply' | 'vote';

interface ClusterServerState {
  id: ServerId;
  shortName: string;
  fullName: string;
  ip: string;
  role: ServerRole;
  status: 'Healthy' | 'Offline';
  lag: string;
  timer: number;
  maxTimer: number;
}

interface NetworkPacket {
  id: string;
  from: ServerId;
  to: ServerId;
  edge: EdgeId;
  type: PacketType;
  label?: string;
  progress: number; // 0 to 1
}

// --- Custom SVG Icons ---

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

// --- Initial Data ---

const INITIAL_REQUESTS: DispatchRequest[] = [
  {
    id: 'AMB-7019',
    patientName: 'Elena Rostagno',
    location: '128 Maple Ave',
    priority: 'P1',
    status: 'Pending',
    assignedUnit: null,
  },
  {
    id: 'AMB-9204',
    patientName: 'John Davis',
    location: '742 Evergreen Terrace',
    priority: 'P2',
    status: 'En Route',
    assignedUnit: 'AMB-03',
  },
  {
    id: 'AMB-8142',
    patientName: 'Clara Osborn',
    location: '56 Oak Street',
    priority: 'P3',
    status: 'Completed',
    assignedUnit: 'AMB-01',
  },
];

const INITIAL_FLEET: AmbulanceUnit[] = [
  {
    id: 'AMB-01',
    typeEquipment: 'Type II – BLS',
    driver: 'Marcus Vance',
    paramedic: 'Sarah Chen (paramedic)',
    station: 'Central Medical Base',
    status: 'Assigned',
    assignedRequest: 'AMB-8142',
  },
  {
    id: 'AMB-02',
    typeEquipment: 'Type II – BLS',
    driver: 'Karen Hill',
    paramedic: 'Leon Torres',
    station: 'East District Station',
    status: 'Available',
    assignedRequest: null,
  },
  {
    id: 'AMB-03',
    typeEquipment: 'Type II – BLS',
    driver: 'Robert Miller',
    paramedic: 'Elena Rostova',
    station: 'North Substation',
    status: 'Assigned',
    assignedRequest: 'AMB-9204',
  },
  {
    id: 'AMB-04',
    typeEquipment: 'Type II – BLS',
    driver: 'David Patel',
    paramedic: 'Elena Woods',
    station: 'West Substation',
    status: 'Available',
    assignedRequest: null,
  },
  {
    id: 'AMB-05',
    typeEquipment: 'Type III – ALS',
    driver: 'James Wilson',
    paramedic: 'Standby Crew',
    station: 'Maintenance Depot',
    status: 'Offline',
    assignedRequest: null,
  },
];

const INITIAL_EVENT_LOG: EventLogEntry[] = [
  { id: 'log-1', time: '8.4s', city: 'Tampere', message: 'applied #3: FIRE-1 \u2192 INC-2' },
  { id: 'log-2', time: '8.4s', city: 'Tampere', message: '#3 COMMITTED (stored on 2/3 centres)' },
  { id: 'log-3', time: '6.8s', city: 'Tampere', message: 'appended #3 (INC-2+FIRE-1), replicating..' },
  { id: 'log-4', time: '6.8s', city: 'Tampere', message: 'received forwarded INC-2 from Helsinki' },
  { id: 'log-5', time: '6.8s', city: 'Tampere', message: 'applied #2: AMB-1 \u2192 INC-1' },
  { id: 'log-6', time: '6.8s', city: 'Tampere', message: '#2 COMMITTED (stored on 2/3 centres)' },
  { id: 'log-7', time: '6.0s', city: 'Helsinki', message: 'forwarding INC-2 to leader Tampere' },
  { id: 'log-8', time: '6.0s', city: 'Helsinki', message: 'operator submits INC-2 needing FIRE-1' },
  { id: 'log-9', time: '4.2s', city: 'Tampere', message: 'appended #2 (INC-1+AMB-1), replicating..' },
  { id: 'log-10', time: '3.5s', city: 'Tampere', message: 'operator submits INC-1 needing AMB-1' },
];

const INITIAL_SHARED_UNITS: SharedRescueUnit[] = [
  {
    id: 'AMB-1',
    incidentId: 'INC-1',
    statusText: 'On INC-1',
    description: 'Cardiac arrest, Hervanta',
  },
  {
    id: 'AMB-2',
    incidentId: null,
    statusText: 'Available',
    description: 'Waiting at station',
  },
  {
    id: 'AMB-3',
    incidentId: null,
    statusText: 'Available',
    description: 'Waiting at station',
  },
  {
    id: 'FIRE-1',
    incidentId: 'INC-2',
    statusText: 'On INC-2',
    description: 'Apartment fire, Kallio',
  },
  {
    id: 'FIRE-2',
    incidentId: null,
    statusText: 'Available',
    description: 'Waiting at station',
  },
];

const INITIAL_SHARED_REQUESTS: SharedLatestRequest[] = [
  { incidentId: 'INC-2', summary: 'FIRE-1 from Helsinki', status: 'Assigned' },
  { incidentId: 'INC-1', summary: 'AMB-1 from Tampere', status: 'Assigned' },
];

// Compact SVG coordinate space (520 x 185) for the 3 small server circles:
// Tampere (top center: 260, 42)
// Helsinki (bottom left: 95, 138)
// Espoo (bottom right: 425, 138)
const NODE_POSITIONS: Record<ServerId, { x: number; y: number }> = {
  tampere: { x: 260, y: 42 },
  helsinki: { x: 95, y: 138 },
  espoo: { x: 425, y: 138 },
};

const EDGE_COORDS: Record<
  EdgeId,
  {
    a: ServerId;
    b: ServerId;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    midX: number;
    midY: number;
  }
> = {
  'helsinki-tampere': {
    a: 'helsinki',
    b: 'tampere',
    x1: 127,
    y1: 119,
    x2: 228,
    y2: 61,
    midX: 177.5,
    midY: 90,
  },
  'tampere-espoo': {
    a: 'tampere',
    b: 'espoo',
    x1: 292,
    y1: 61,
    x2: 393,
    y2: 119,
    midX: 342.5,
    midY: 90,
  },
  'helsinki-espoo': {
    a: 'helsinki',
    b: 'espoo',
    x1: 133,
    y1: 138,
    x2: 387,
    y2: 138,
    midX: 260,
    midY: 138,
  },
};

function getEdgeBetween(a: ServerId, b: ServerId): EdgeId {
  if ((a === 'helsinki' && b === 'tampere') || (a === 'tampere' && b === 'helsinki')) {
    return 'helsinki-tampere';
  }
  if ((a === 'tampere' && b === 'espoo') || (a === 'espoo' && b === 'tampere')) {
    return 'tampere-espoo';
  }
  return 'helsinki-espoo';
}

export default function App() {
  // Header State
  const [selectedRegion, setSelectedRegion] = useState('Central Region');
  const [regionDropdownOpen, setRegionDropdownOpen] = useState(false);

  // Core Data State
  const [requests, setRequests] = useState<DispatchRequest[]>(INITIAL_REQUESTS);
  const [fleet, setFleet] = useState<AmbulanceUnit[]>(INITIAL_FLEET);
  const [currentTerm, setCurrentTerm] = useState<number>(12);
  const [commitIndex, setCommitIndex] = useState<number>(458);
  const [eventLog, setEventLog] = useState<EventLogEntry[]>(INITIAL_EVENT_LOG);
  const [sharedUnits, setSharedUnits] = useState<SharedRescueUnit[]>(INITIAL_SHARED_UNITS);
  const [sharedRequests, setSharedRequests] = useState<SharedLatestRequest[]>(INITIAL_SHARED_REQUESTS);

  // Request Queue Filter & Search State
  const [queueTab, setQueueTab] = useState<'All' | 'Pending' | 'In Progress' | 'Completed'>('All');
  const [queueSearch, setQueueSearch] = useState('');

  // Fleet Filter & Search State
  const [fleetSearch, setFleetSearch] = useState('');
  const [stationFilter, setStationFilter] = useState('All Stations');
  const [statusFilter, setStatusFilter] = useState('All Status');

  // Modals State
  const [assignModalRequest, setAssignModalRequest] = useState<DispatchRequest | null>(null);
  const [selectedUnitForAssign, setSelectedUnitForAssign] = useState<string>('');
  const [updateModalRequest, setUpdateModalRequest] = useState<DispatchRequest | null>(null);
  const [updateStatusValue, setUpdateStatusValue] = useState<RequestStatus>('En Route');
  const [updateUnitValue, setUpdateUnitValue] = useState<string>('');
  const [viewModalRequest, setViewModalRequest] = useState<DispatchRequest | null>(null);
  const [registerModalOpen, setRegisterModalOpen] = useState(false);
  const [activeFleetActionUnit, setActiveFleetActionUnit] = useState<AmbulanceUnit | null>(null);

  // New Vehicle Form State
  const [newVehicleId, setNewVehicleId] = useState('AMB-06');
  const [newVehicleType, setNewVehicleType] = useState('Type II – BLS');
  const [newVehicleDriver, setNewVehicleDriver] = useState('');
  const [newVehicleParamedic, setNewVehicleParamedic] = useState('');
  const [newVehicleStation, setNewVehicleStation] = useState('Central Medical Base');

  // --- Raft Cluster Simulation State (3 Small Server Circles + Attached Table Data) ---
  const [cutEdges, setCutEdges] = useState<Record<EdgeId, boolean>>({
    'helsinki-tampere': false,
    'tampere-espoo': false,
    'helsinki-espoo': false,
  });

  const [servers, setServers] = useState<Record<ServerId, ClusterServerState>>({
    helsinki: {
      id: 'helsinki',
      shortName: 'Helsinki',
      fullName: 'Helsinki Server',
      ip: '10.0.0.12',
      role: 'Leader',
      status: 'Healthy',
      lag: '0 ms',
      timer: 0.7,
      maxTimer: 1.0,
    },
    tampere: {
      id: 'tampere',
      shortName: 'Tampere',
      fullName: 'Tampere Server',
      ip: '10.0.0.11',
      role: 'Follower',
      status: 'Healthy',
      lag: '20 ms',
      timer: 2.5,
      maxTimer: 2.8,
    },
    espoo: {
      id: 'espoo',
      shortName: 'Espoo',
      fullName: 'Espoo Server',
      ip: '10.0.0.13',
      role: 'Follower',
      status: 'Healthy',
      lag: '35 ms',
      timer: 2.7,
      maxTimer: 3.1,
    },
  });

  const [packets, setPackets] = useState<NetworkPacket[]>([
    {
      id: 'init-pkt-1',
      from: 'helsinki',
      to: 'tampere',
      edge: 'helsinki-tampere',
      type: 'heartbeat',
      progress: 0.55,
    },
    {
      id: 'init-pkt-2',
      from: 'helsinki',
      to: 'espoo',
      edge: 'helsinki-espoo',
      type: 'heartbeat',
      label: 'heartbeat',
      progress: 0.52,
    },
  ]);

  const cutEdgesRef = useRef(cutEdges);
  cutEdgesRef.current = cutEdges;
  const serversRef = useRef(servers);
  serversRef.current = servers;
  const packetsRef = useRef(packets);
  packetsRef.current = packets;

  // Helper to append Raft log entry
  const appendClusterLog = (city: string, message: string) => {
    setEventLog((prev) => {
      const lastTime = parseFloat(prev[0]?.time || '8.4');
      const nextTime = (lastTime + 0.4).toFixed(1) + 's';
      return [
        {
          id: `log-${Date.now()}-${Math.random()}`,
          time: nextTime,
          city,
          message,
        },
        ...prev.slice(0, 29),
      ];
    });
  };

  // Continuous 50ms Raft tick for moving dots and countdown rings
  useEffect(() => {
    const DT = 0.05;
    const PACKET_SPEED = 0.9;

    const interval = setInterval(() => {
      const currentServers: Record<ServerId, ClusterServerState> = {
        helsinki: { ...serversRef.current.helsinki },
        tampere: { ...serversRef.current.tampere },
        espoo: { ...serversRef.current.espoo },
      };
      const currentCuts = cutEdgesRef.current;
      const nextPackets: NetworkPacket[] = [];
      const spawnedPackets: NetworkPacket[] = [];

      // 1. Move packets along edges
      for (const pkt of packetsRef.current) {
        if (currentCuts[pkt.edge]) continue;

        const nextProg = pkt.progress + DT * PACKET_SPEED;
        if (nextProg >= 1) {
          const target = currentServers[pkt.to];
          const source = currentServers[pkt.from];

          if (target.status !== 'Offline') {
            if (pkt.type === 'heartbeat') {
              if (target.role !== 'Leader') {
                target.role = 'Follower';
                target.timer = target.maxTimer;
              }
              spawnedPackets.push({
                id: `reply-${Date.now()}-${Math.random()}`,
                from: target.id,
                to: source.id,
                edge: pkt.edge,
                type: 'reply',
                progress: 0,
              });
            } else if (pkt.type === 'vote') {
              if (source.role === 'Candidate') {
                (['helsinki', 'tampere', 'espoo'] as ServerId[]).forEach((id) => {
                  if (currentServers[id].role === 'Leader') {
                    currentServers[id].role = 'Follower';
                    currentServers[id].lag = '20 ms';
                    currentServers[id].timer = currentServers[id].maxTimer;
                  }
                });
                source.role = 'Leader';
                source.lag = '0 ms';
                source.maxTimer = 1.0;
                source.timer = 0.15;
              }
            }
          }
        } else {
          nextPackets.push({ ...pkt, progress: nextProg });
        }
      }

      // 2. Advance server timers
      (['helsinki', 'tampere', 'espoo'] as ServerId[]).forEach((id) => {
        const srv = currentServers[id];
        if (srv.status === 'Offline') return;

        srv.timer = Math.max(0, srv.timer - DT);

        if (srv.role === 'Leader') {
          if (srv.timer <= 0) {
            srv.timer = srv.maxTimer;
            const others = (['helsinki', 'tampere', 'espoo'] as ServerId[]).filter(
              (o) => o !== id
            );
            others.forEach((targetId) => {
              const edge = getEdgeBetween(id, targetId);
              if (!currentCuts[edge]) {
                spawnedPackets.push({
                  id: `hb-${Date.now()}-${id}-${targetId}-${Math.random()}`,
                  from: id,
                  to: targetId,
                  edge,
                  type: 'heartbeat',
                  label: edge === 'helsinki-espoo' ? 'heartbeat' : undefined,
                  progress: 0,
                });
              }
            });
          }
        } else if (srv.role === 'Follower' || srv.role === 'Candidate') {
          if (srv.timer <= 0) {
            srv.role = 'Candidate';
            srv.timer = srv.maxTimer;
            setCurrentTerm((t) => t + 1);

            const others = (['helsinki', 'tampere', 'espoo'] as ServerId[]).filter(
              (o) => o !== id
            );
            others.forEach((targetId) => {
              const edge = getEdgeBetween(id, targetId);
              if (!currentCuts[edge]) {
                spawnedPackets.push({
                  id: `vote-${Date.now()}-${id}-${targetId}-${Math.random()}`,
                  from: id,
                  to: targetId,
                  edge,
                  type: 'vote',
                  progress: 0,
                });
              }
            });
          }
        }
      });

      const allPackets = [...nextPackets, ...spawnedPackets];
      serversRef.current = currentServers;
      packetsRef.current = allPackets;
      setServers(currentServers);
      setPackets(allPackets);
    }, 50);

    return () => clearInterval(interval);
  }, []);

  const handleToggleCutEdge = (edge: EdgeId) => {
    setCutEdges((prev) => {
      const nextCut = !prev[edge];
      const [a, b] = edge.split('-');
      appendClusterLog(
        'Cluster',
        nextCut ? `link cut between ${a} and ${b}` : `link restored between ${a} and ${b}`
      );
      return { ...prev, [edge]: nextCut };
    });
  };

  const handleToggleServerStatus = (id: ServerId) => {
    setServers((prev) => {
      const target = prev[id];
      const goingOffline = target.status === 'Healthy';
      const defaultMax = id === 'tampere' ? 2.8 : id === 'espoo' ? 3.1 : 2.9;

      appendClusterLog(
        target.shortName,
        goingOffline ? `${target.fullName} offline` : `${target.fullName} back online`
      );

      return {
        ...prev,
        [id]: {
          ...target,
          status: goingOffline ? 'Offline' : 'Healthy',
          role: goingOffline ? 'Offline' : 'Follower',
          lag: goingOffline ? '—' : id === 'tampere' ? '20 ms' : '35 ms',
          maxTimer: defaultMax,
          timer: defaultMax,
        },
      };
    });
  };

  // Derived Top Metrics
  const totalAmbulances = fleet.length;
  const availableAmbulances = fleet.filter((u) => u.status === 'Available').length;
  const assignedAmbulances = fleet.filter((u) => u.status === 'Assigned').length;
  const activeRequestsCount = requests.length;

  // Derived Request Counts
  const allCount = requests.length;
  const pendingCount = requests.filter((r) => r.status === 'Pending').length;
  const inProgressCount = requests.filter((r) => r.status === 'En Route').length;
  const completedCount = requests.filter((r) => r.status === 'Completed').length;

  // Filtered Request Queue
  const filteredRequests = useMemo(() => {
    return requests.filter((req) => {
      const matchesTab =
        queueTab === 'All' ||
        (queueTab === 'Pending' && req.status === 'Pending') ||
        (queueTab === 'In Progress' && req.status === 'En Route') ||
        (queueTab === 'Completed' && req.status === 'Completed');

      const q = queueSearch.trim().toLowerCase();
      const matchesSearch =
        !q ||
        req.id.toLowerCase().includes(q) ||
        req.patientName.toLowerCase().includes(q) ||
        req.location.toLowerCase().includes(q) ||
        (req.assignedUnit && req.assignedUnit.toLowerCase().includes(q));

      return matchesTab && matchesSearch;
    });
  }, [requests, queueTab, queueSearch]);

  // Unique Stations for dropdown
  const stationsList = useMemo(() => {
    const set = new Set(fleet.map((u) => u.station));
    return ['All Stations', ...Array.from(set)];
  }, [fleet]);

  // Filtered Fleet
  const filteredFleet = useMemo(() => {
    return fleet.filter((unit) => {
      const matchesStation = stationFilter === 'All Stations' || unit.station === stationFilter;
      const matchesStatus = statusFilter === 'All Status' || unit.status === statusFilter;
      const q = fleetSearch.trim().toLowerCase();
      const matchesSearch =
        !q ||
        unit.id.toLowerCase().includes(q) ||
        unit.driver.toLowerCase().includes(q) ||
        unit.paramedic.toLowerCase().includes(q) ||
        unit.typeEquipment.toLowerCase().includes(q);
      return matchesStation && matchesStatus && matchesSearch;
    });
  }, [fleet, fleetSearch, stationFilter, statusFilter]);

  // Ordered table rows matching attached image: Helsinki Server, Tampere Server, Espoo Server
  const orderedTableServers = [servers.helsinki, servers.tampere, servers.espoo];

  // --- Handlers ---

  const handleOpenAssignModal = (req: DispatchRequest) => {
    const firstAvailable = fleet.find((u) => u.status === 'Available')?.id || fleet[0]?.id || '';
    setSelectedUnitForAssign(firstAvailable);
    setAssignModalRequest(req);
  };

  const handleConfirmAssign = (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignModalRequest || !selectedUnitForAssign) return;

    setRequests((prev) =>
      prev.map((r) =>
        r.id === assignModalRequest.id
          ? { ...r, status: 'En Route', assignedUnit: selectedUnitForAssign }
          : r
      )
    );

    setFleet((prev) =>
      prev.map((u) =>
        u.id === selectedUnitForAssign
          ? { ...u, status: 'Assigned', assignedRequest: assignModalRequest.id }
          : u
      )
    );

    setCommitIndex((c) => c + 1);
    appendClusterLog(
      'Tampere',
      `applied #${commitIndex + 1}: ${selectedUnitForAssign} \u2192 ${assignModalRequest.id}`
    );
    setAssignModalRequest(null);
  };

  const handleOpenUpdateModal = (req: DispatchRequest) => {
    setUpdateModalRequest(req);
    setUpdateStatusValue(req.status);
    setUpdateUnitValue(req.assignedUnit || '');
  };

  const handleConfirmUpdate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!updateModalRequest) return;

    const updatedUnit = updateStatusValue === 'Pending' ? null : updateUnitValue || null;

    setRequests((prev) =>
      prev.map((r) =>
        r.id === updateModalRequest.id
          ? { ...r, status: updateStatusValue, assignedUnit: updatedUnit }
          : r
      )
    );

    if (updatedUnit) {
      setFleet((prev) =>
        prev.map((u) =>
          u.id === updatedUnit
            ? {
                ...u,
                status: updateStatusValue === 'Completed' ? 'Available' : 'Assigned',
                assignedRequest: updateStatusValue === 'Completed' ? null : updateModalRequest.id,
              }
            : u
        )
      );
    }

    setCommitIndex((c) => c + 1);
    appendClusterLog(
      'Tampere',
      `#${commitIndex + 1} COMMITTED (${updateModalRequest.id} \u2192 ${updateStatusValue})`
    );
    setUpdateModalRequest(null);
  };

  const handleRegisterVehicle = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newVehicleId.trim() || !newVehicleDriver.trim()) return;

    const newUnit: AmbulanceUnit = {
      id: newVehicleId.trim().toUpperCase(),
      typeEquipment: newVehicleType,
      driver: newVehicleDriver.trim(),
      paramedic: newVehicleParamedic.trim() || 'Standby Crew',
      station: newVehicleStation,
      status: 'Available',
      assignedRequest: null,
    };

    setFleet((prev) => [...prev, newUnit]);
    setCommitIndex((c) => c + 1);
    appendClusterLog('Tampere', `registered unit ${newUnit.id} at ${newUnit.station}`);
    setRegisterModalOpen(false);
    setNewVehicleId(`AMB-0${fleet.length + 2}`);
    setNewVehicleDriver('');
    setNewVehicleParamedic('');
  };

  const handleFleetStatusChange = (unitId: string, newStatus: FleetStatus) => {
    setFleet((prev) =>
      prev.map((u) =>
        u.id === unitId
          ? {
              ...u,
              status: newStatus,
              assignedRequest: newStatus === 'Assigned' ? u.assignedRequest : null,
            }
          : u
      )
    );
    setCommitIndex((c) => c + 1);
    appendClusterLog('Tampere', `unit ${unitId} status updated to ${newStatus}`);
    setActiveFleetActionUnit(null);
  };

  const handleReturnSharedUnit = (unitId: string) => {
    const target = sharedUnits.find((u) => u.id === unitId);
    if (!target || !target.incidentId) return;

    const incId = target.incidentId;
    setSharedUnits((prev) =>
      prev.map((u) =>
        u.id === unitId
          ? {
              ...u,
              incidentId: null,
              statusText: 'Available',
              description: 'Waiting at station',
            }
          : u
      )
    );

    setSharedRequests((prev) =>
      prev.map((req) => (req.incidentId === incId ? { ...req, status: 'Resolved' } : req))
    );

    setCommitIndex((c) => c + 1);
    appendClusterLog('Tampere', `released ${unitId} from ${incId} (Waiting at station)`);
  };

  const handleDispatchSharedUnit = (unitId: string) => {
    const nextIncNum = sharedRequests.length + 1;
    const newIncId = `INC-${nextIncNum}`;
    const isFire = unitId.startsWith('FIRE');
    const desc = isFire ? 'Industrial alarm, Pasila' : 'Medical priority, Kaleva';
    const city = isFire ? 'Helsinki' : 'Tampere';

    setSharedUnits((prev) =>
      prev.map((u) =>
        u.id === unitId
          ? {
              ...u,
              incidentId: newIncId,
              statusText: `On ${newIncId}`,
              description: desc,
            }
          : u
      )
    );

    setSharedRequests((prev) => [
      { incidentId: newIncId, summary: `${unitId} from ${city}`, status: 'Assigned' },
      ...prev,
    ]);

    setCommitIndex((c) => c + 1);
    appendClusterLog('Tampere', `applied #${commitIndex + 1}: ${unitId} \u2192 ${newIncId}`);
  };

  return (
    <div className="min-h-screen flex bg-[#09090B] text-zinc-100">
      {/* MAIN WORKSPACE */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* TOP HEADER BAR */}
        <header className="bg-[#111113] border-b border-zinc-800/90 px-6 py-3 flex items-center justify-between gap-8 sticky top-0 z-40">
          <div className="flex items-center gap-3">
            <span className="w-2.5 h-5 rounded-xs bg-[#F97316] inline-block" />
            <h1 className="text-[19px] font-extrabold tracking-tight text-white whitespace-nowrap shrink-0">
              Distributed Ambulance Dispatch System
            </h1>
          </div>

          <div className="flex items-center gap-4 shrink-0">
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
                  {['Central Region', 'North Region', 'East Region', 'Helsinki – Tampere'].map(
                    (region) => (
                      <button
                        key={region}
                        type="button"
                        onClick={() => {
                          setSelectedRegion(region);
                          setRegionDropdownOpen(false);
                        }}
                        className={`w-full text-left px-4 py-2 text-xs font-medium hover:bg-zinc-800 flex items-center justify-between ${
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
              <div className="flex items-center gap-2">
                <QueueClusterIcon className="w-5 h-5 text-[#F97316]" />
                <h3 className="text-[15.5px] font-extrabold text-white">Request Queue</h3>
              </div>

              {/* Filter Tabs & Search Bar */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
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
                    placeholder="Search by ID, patient or location..."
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
                      <th className="py-2.5 px-2 font-medium">Patient Name</th>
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
                        <td className="py-3 px-2 font-medium text-zinc-200 whitespace-nowrap">
                          {req.patientName}
                        </td>
                        <td className="py-3 px-2 font-medium text-zinc-300 max-w-[150px] leading-snug">
                          {req.location}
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
                          {req.status === 'Pending' && (
                            <button
                              type="button"
                              onClick={() => handleOpenAssignModal(req)}
                              className="w-24 py-1.5 rounded-full bg-[#F97316] hover:bg-[#EA580C] text-black font-bold text-[12px] transition-colors cursor-pointer"
                            >
                              Assign
                            </button>
                          )}
                          {req.status === 'En Route' && (
                            <button
                              type="button"
                              onClick={() => handleOpenUpdateModal(req)}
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
                          No dispatch requests match the current filter.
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
            {/* Left Card: Cluster Status (Distributed System) with Small Server Circles + Table Info */}
            <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5 flex flex-col justify-between">
              <div>
                {/* Header */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="w-5 h-5 text-[#F97316] stroke-[2.2]" />
                    <h2 className="text-[15.5px] font-extrabold text-white">
                      Cluster Status (Distributed System)
                    </h2>
                  </div>
                  <span className="bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[12px] font-bold px-3 py-1 rounded-full whitespace-nowrap">
                    Cluster: Healthy
                  </span>
                </div>

                {/* Compact Animated Small Circular Servers & Connections */}
                <div className="mt-3.5 bg-[#09090B] border border-zinc-800 rounded-xl px-3 pt-2.5 pb-2">
                  <div className="flex items-center justify-between text-[10.5px] text-zinc-400 px-1">
                    <span className="font-bold uppercase tracking-wider text-[#FB923C]">
                      Live Server Connections
                    </span>
                    <span>Click server circle to toggle status &middot; Cut links</span>
                  </div>

                  <div className="relative w-full max-w-[520px] h-[180px] mx-auto select-none isolate">
                    {/* SVG Connections & Moving Message Dots */}
                    <svg
                      viewBox="0 0 520 180"
                      className="absolute inset-0 w-full h-full pointer-events-none z-0"
                    >
                      {/* Connecting Lines */}
                      {(
                        Object.entries(EDGE_COORDS) as [EdgeId, typeof EDGE_COORDS[EdgeId]][]
                      ).map(([edgeId, coords]) => {
                        const isCut = cutEdges[edgeId];
                        return (
                          <line
                            key={edgeId}
                            x1={coords.x1}
                            y1={coords.y1}
                            x2={coords.x2}
                            y2={coords.y2}
                            stroke={isCut ? '#EF4444' : '#3F3F46'}
                            strokeWidth={isCut ? '1.6' : '2'}
                            strokeDasharray={isCut ? '5 5' : undefined}
                            opacity={isCut ? 0.55 : 1}
                          />
                        );
                      })}

                      {/* Animated Message Dots */}
                      {packets.map((pkt) => {
                        const edgeInfo = EDGE_COORDS[pkt.edge];
                        const forward = pkt.from === edgeInfo.a;
                        const startX = forward ? edgeInfo.x1 : edgeInfo.x2;
                        const startY = forward ? edgeInfo.y1 : edgeInfo.y2;
                        const endX = forward ? edgeInfo.x2 : edgeInfo.x1;
                        const endY = forward ? edgeInfo.y2 : edgeInfo.y1;

                        const cx = startX + (endX - startX) * pkt.progress;
                        const cy = startY + (endY - startY) * pkt.progress;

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
                      {(['tampere', 'helsinki', 'espoo'] as ServerId[]).map((srvId) => {
                        const srv = servers[srvId];
                        const pos = NODE_POSITIONS[srvId];
                        const isLeader = srv.role === 'Leader';
                        const isOffline = srv.status === 'Offline';
                        const r = 34;
                        const circumference = 2 * Math.PI * r;
                        const pct = isOffline
                          ? 0
                          : Math.max(0, Math.min(1, srv.timer / srv.maxTimer));
                        const dashOffset = circumference * (1 - pct);

                        return (
                          <g key={srvId} transform={`translate(${pos.x}, ${pos.y})`}>
                            {/* Outer glow for Leader */}
                            {isLeader && (
                              <circle
                                r={r + 4}
                                fill="none"
                                stroke="#F97316"
                                strokeWidth="2"
                                opacity="0.35"
                              />
                            )}
                            {/* Circle Background */}
                            <circle
                              r={r}
                              fill="#141417"
                              stroke={
                                isOffline ? '#EF4444' : isLeader ? '#F97316' : '#27272A'
                              }
                              strokeWidth="2.5"
                            />
                            {/* Animated Countdown Ring */}
                            {!isOffline && (
                              <circle
                                r={r}
                                fill="none"
                                stroke={isLeader ? '#F97316' : '#A1A1AA'}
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

                    {/* Cut / Heal Link Buttons on the 3 Connecting Lines */}
                    {(
                      Object.entries(EDGE_COORDS) as [EdgeId, typeof EDGE_COORDS[EdgeId]][]
                    ).map(([edgeId, coords]) => {
                      const isCut = cutEdges[edgeId];
                      return (
                        <button
                          key={edgeId}
                          type="button"
                          onClick={() => handleToggleCutEdge(edgeId)}
                          style={{
                            left: `${(coords.midX / 520) * 100}%`,
                            top: `${(coords.midY / 180) * 100}%`,
                          }}
                          className={`-translate-x-1/2 -translate-y-1/2 absolute z-10 flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[9.5px] font-semibold border transition-colors cursor-pointer ${
                            isCut
                              ? 'bg-red-950/90 border-red-500/60 text-red-300'
                              : 'bg-[#141417] border-zinc-700 text-zinc-400 hover:text-white hover:border-[#F97316]'
                          }`}
                        >
                          <Scissors className="w-2.5 h-2.5" />
                          <span>{isCut ? 'Heal' : 'Cut'}</span>
                        </button>
                      );
                    })}

                    {/* Interactive HTML Overlay inside each Small Server Circle */}
                    {(['tampere', 'helsinki', 'espoo'] as ServerId[]).map((srvId) => {
                      const srv = servers[srvId];
                      const pos = NODE_POSITIONS[srvId];
                      const isLeader = srv.role === 'Leader';
                      const isOffline = srv.status === 'Offline';

                      return (
                        <button
                          key={srvId}
                          type="button"
                          onClick={() => handleToggleServerStatus(srvId)}
                          style={{
                            left: `${(pos.x / 520) * 100}%`,
                            top: `${(pos.y / 180) * 100}%`,
                          }}
                          title={`Click to ${isOffline ? 'restart' : 'crash'} ${srv.fullName}`}
                          className="-translate-x-1/2 -translate-y-1/2 absolute z-10 w-[68px] h-[68px] rounded-full flex flex-col items-center justify-center text-center cursor-pointer group"
                        >
                          <span className="text-[11px] font-extrabold text-white leading-tight group-hover:text-[#FB923C] transition-colors">
                            {srv.shortName}
                          </span>
                          <span
                            className={`text-[8.5px] font-bold uppercase tracking-wider mt-0.5 ${
                              isOffline
                                ? 'text-red-400'
                                : isLeader
                                ? 'text-[#F97316]'
                                : 'text-zinc-300'
                            }`}
                          >
                            {srv.role}
                          </span>
                          <span className="text-[9px] font-mono text-zinc-400 tabular-nums mt-0.5">
                            {isOffline ? 'off' : `${srv.timer.toFixed(1)}s`}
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

                {/* Attached Image Information: Current Term, Commit Index, and Server / Region Table */}
                <div className="mt-4 flex items-center gap-6 text-[13px] text-zinc-400">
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
                </div>

                {/* Server / Region Table matching the attached image */}
                <div className="mt-3">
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
                      {orderedTableServers.map((srv) => (
                        <tr key={srv.id} className="hover:bg-zinc-800/30">
                          <td className="py-2.5 px-3.5 font-bold text-white whitespace-nowrap">
                            {srv.fullName}
                          </td>
                          <td className="py-2.5 px-3.5 text-center whitespace-nowrap">
                            {srv.role === 'Leader' ? (
                              <span className="inline-block bg-[#F97316]/20 text-[#FB923C] border border-[#F97316]/40 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                Leader
                              </span>
                            ) : srv.role === 'Offline' ? (
                              <span className="inline-block bg-red-500/20 text-red-300 border border-red-500/30 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                Offline
                              </span>
                            ) : (
                              <span className="inline-block bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-semibold text-[12px] px-4 py-0.5 rounded-full">
                                Follower
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3.5 font-medium text-zinc-200 whitespace-nowrap">
                            {srv.status}
                          </td>
                          <td className="py-2.5 px-3.5 font-medium text-zinc-200 whitespace-nowrap tabular-nums">
                            {srv.lag}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* Right Card: Technical Event Log */}
            <section className="bg-[#111113] rounded-2xl border border-zinc-800/90 shadow-[0_4px_24px_rgba(0,0,0,0.5)] p-5 flex flex-col">
              <h2 className="text-[15.5px] font-extrabold text-white">Technical Event Log</h2>

              <div className="mt-3 border border-zinc-800 rounded-lg bg-[#09090B] overflow-y-scroll flex-1 max-h-[430px] event-log-scroll font-mono text-[12px]">
                <div className="divide-y divide-zinc-800/80">
                  {eventLog.map((entry) => (
                    <div
                      key={entry.id}
                      className="px-3 py-2 flex items-baseline gap-4 hover:bg-zinc-900"
                    >
                      <span className="text-[#FB923C] shrink-0 w-10 tabular-nums">
                        {entry.time}
                      </span>
                      <span className="text-zinc-300 truncate">
                        <strong className="font-bold text-white">{entry.city}</strong>{' '}
                        {entry.message}
                      </span>
                    </div>
                  ))}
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
                onClick={() => setRegisterModalOpen(true)}
                className="bg-[#F97316] hover:bg-[#EA580C] text-black text-[12.5px] font-bold px-4 py-2 rounded-full flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-4 h-4 stroke-[2.5]" />
                <span>Register New Vehicle</span>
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
                  placeholder="Search by ID or driver..."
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
                  <option value="Offline" className="bg-[#18181B] text-zinc-100">
                    Offline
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
                      <td className="py-3 px-3 font-medium text-zinc-300 max-w-[140px] leading-snug">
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
                        {unit.status === 'Offline' && (
                          <span className="inline-block bg-zinc-800 text-zinc-400 border border-zinc-700 font-bold text-[12px] px-4 py-0.5 rounded-full">
                            Offline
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
                        No vehicles match the selected filters.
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
                Same on every centre once saved
              </span>
            </div>

            <div className="mt-4 flex flex-wrap lg:flex-nowrap items-stretch gap-3">
              {/* 5 Rescue Unit Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 flex-1">
                {sharedUnits.map((unit) => {
                  const isBusy = Boolean(unit.incidentId);
                  return (
                    <div
                      key={unit.id}
                      className={`rounded-xl p-3.5 flex flex-col justify-between transition-all relative ${
                        isBusy
                          ? 'border-[1.5px] border-[#F97316] bg-[#F97316]/10 shadow-xs'
                          : 'border border-zinc-800 bg-[#18181B] hover:border-zinc-700 cursor-pointer'
                      }`}
                      onClick={() => {
                        if (!isBusy) handleDispatchSharedUnit(unit.id);
                      }}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-1">
                          <span className="font-extrabold text-[14px] text-white tabular-nums mt-0.5">
                            {unit.id}
                          </span>
                          {isBusy && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleReturnSharedUnit(unit.id);
                              }}
                              className="bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 text-[11px] font-semibold px-2.5 py-0.5 rounded-full transition-colors cursor-pointer"
                            >
                              Back
                            </button>
                          )}
                        </div>

                        <div
                          className={`text-[12.5px] font-extrabold mt-1.5 ${
                            isBusy ? 'text-[#FB923C]' : 'text-emerald-400'
                          }`}
                        >
                          {unit.statusText}
                        </div>

                        <div className="text-[12px] text-zinc-400 font-medium mt-1 leading-snug">
                          {unit.description}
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
                  {sharedRequests.slice(0, 3).map((item) => (
                    <div
                      key={item.incidentId}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="font-bold text-white w-12 shrink-0 tabular-nums">
                        {item.incidentId}
                      </span>
                      <span className="font-semibold text-zinc-300 flex-1 truncate">
                        {item.summary}
                      </span>
                      <span
                        className={`font-bold shrink-0 ${
                          item.status === 'Assigned' ? 'text-[#FB923C]' : 'text-emerald-400'
                        }`}
                      >
                        {item.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>
        </main>
      </div>

      {/* --- MODALS --- */}

      {/* 1. Assign Unit Modal */}
      {assignModalRequest && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-[#111113] rounded-2xl border border-zinc-800 shadow-2xl max-w-md w-full p-5 text-zinc-100">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-base font-extrabold text-white">
                Assign Ambulance to {assignModalRequest.id}
              </h3>
              <button
                type="button"
                onClick={() => setAssignModalRequest(null)}
                className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmAssign} className="mt-4 space-y-4 text-xs">
              <div className="bg-[#18181B] p-3 rounded-xl space-y-1 border border-zinc-800">
                <div>
                  <span className="text-zinc-400">Patient:</span>{' '}
                  <strong className="text-white">{assignModalRequest.patientName}</strong>
                </div>
                <div>
                  <span className="text-zinc-400">Location:</span>{' '}
                  <strong className="text-white">{assignModalRequest.location}</strong>
                </div>
                <div>
                  <span className="text-zinc-400">Priority:</span>{' '}
                  <strong className="text-[#FB923C]">{assignModalRequest.priority}</strong>
                </div>
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1.5">
                  Select Available Ambulance Unit
                </label>
                <select
                  value={selectedUnitForAssign}
                  onChange={(e) => setSelectedUnitForAssign(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 text-xs font-semibold text-white focus:outline-none focus:border-[#F97316]"
                >
                  {fleet.map((u) => (
                    <option key={u.id} value={u.id} className="bg-[#18181B] text-white">
                      {u.id} — {u.driver} ({u.station}) [{u.status}]
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAssignModalRequest(null)}
                  className="px-4 py-2 rounded-full border border-zinc-700 text-zinc-300 font-semibold hover:bg-zinc-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-full bg-[#F97316] text-black font-bold hover:bg-[#EA580C] cursor-pointer"
                >
                  Confirm Dispatch
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 2. Update Request Modal */}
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

            <form onSubmit={handleConfirmUpdate} className="mt-4 space-y-4 text-xs">
              <div>
                <label className="block font-bold text-zinc-300 mb-1.5">Request Status</label>
                <select
                  value={updateStatusValue}
                  onChange={(e) => setUpdateStatusValue(e.target.value as RequestStatus)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                >
                  <option value="Pending" className="bg-[#18181B]">
                    Pending
                  </option>
                  <option value="En Route" className="bg-[#18181B]">
                    En Route
                  </option>
                  <option value="Completed" className="bg-[#18181B]">
                    Completed
                  </option>
                </select>
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1.5">Assigned Unit</label>
                <select
                  value={updateUnitValue}
                  onChange={(e) => setUpdateUnitValue(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                >
                  <option value="" className="bg-[#18181B]">
                    None
                  </option>
                  {fleet.map((u) => (
                    <option key={u.id} value={u.id} className="bg-[#18181B]">
                      {u.id} — {u.driver}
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
                  type="submit"
                  className="px-5 py-2 rounded-full bg-[#F97316] text-black font-bold hover:bg-[#EA580C] cursor-pointer"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 3. View Request Modal */}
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
                <span className="text-zinc-400">Patient Name</span>
                <span className="font-bold text-white">{viewModalRequest.patientName}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Location</span>
                <span className="font-bold text-white">{viewModalRequest.location}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Priority</span>
                <span className="font-bold text-[#FB923C]">{viewModalRequest.priority}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Status</span>
                <span className="font-bold text-emerald-400">{viewModalRequest.status}</span>
              </div>
              <div className="flex justify-between py-1.5">
                <span className="text-zinc-400">Assigned Unit</span>
                <span className="font-bold text-white">
                  {viewModalRequest.assignedUnit || '—'}
                </span>
              </div>
            </div>

            <div className="mt-5 flex justify-end">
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

      {/* 4. Register New Vehicle Modal */}
      {registerModalOpen && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-[#111113] rounded-2xl border border-zinc-800 shadow-2xl max-w-md w-full p-5 text-zinc-100">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-base font-extrabold text-white">Register New Vehicle</h3>
              <button
                type="button"
                onClick={() => setRegisterModalOpen(false)}
                className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleRegisterVehicle} className="mt-4 space-y-3.5 text-xs">
              <div>
                <label className="block font-bold text-zinc-300 mb-1">Ambulance ID</label>
                <input
                  type="text"
                  required
                  value={newVehicleId}
                  onChange={(e) => setNewVehicleId(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                />
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1">Type &amp; Equipment</label>
                <select
                  value={newVehicleType}
                  onChange={(e) => setNewVehicleType(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                >
                  <option value="Type II – BLS" className="bg-[#18181B]">
                    Type II – BLS
                  </option>
                  <option value="Type III – ALS" className="bg-[#18181B]">
                    Type III – ALS
                  </option>
                  <option value="Type I – Critical Care" className="bg-[#18181B]">
                    Type I – Critical Care
                  </option>
                </select>
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1">Driver Name</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Alex Rivera"
                  value={newVehicleDriver}
                  onChange={(e) => setNewVehicleDriver(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                />
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1">Paramedic / Crew</label>
                <input
                  type="text"
                  placeholder="e.g. Hannah Lin (paramedic)"
                  value={newVehicleParamedic}
                  onChange={(e) => setNewVehicleParamedic(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#F97316]"
                />
              </div>

              <div>
                <label className="block font-bold text-zinc-300 mb-1">Current Station</label>
                <input
                  type="text"
                  required
                  value={newVehicleStation}
                  onChange={(e) => setNewVehicleStation(e.target.value)}
                  className="w-full bg-[#18181B] border border-zinc-700 rounded-xl px-3 py-2 font-semibold text-white focus:outline-none focus:border-[#F97316]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRegisterModalOpen(false)}
                  className="px-4 py-2 rounded-full border border-zinc-700 text-zinc-300 font-semibold hover:bg-zinc-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-full bg-[#F97316] text-black font-bold hover:bg-[#EA580C] cursor-pointer"
                >
                  Register Vehicle
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5. Fleet Unit Actions Modal */}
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

            <div className="mt-4 space-y-2 text-xs">
              <div className="text-zinc-400 mb-2">
                Crew: <strong className="text-white">{activeFleetActionUnit.driver}</strong> /{' '}
                {activeFleetActionUnit.paramedic}
              </div>
              <div className="font-bold text-zinc-300">Set Operational Status:</div>
              <div className="grid grid-cols-3 gap-2 pt-1">
                {(['Available', 'Assigned', 'Offline'] as FleetStatus[]).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => handleFleetStatusChange(activeFleetActionUnit.id, st)}
                    className={`py-2 rounded-xl font-bold border text-xs cursor-pointer transition-colors ${
                      activeFleetActionUnit.status === st
                        ? 'border-[#F97316] bg-[#F97316]/20 text-[#FB923C]'
                        : 'border-zinc-700 hover:bg-zinc-800 text-zinc-300'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
