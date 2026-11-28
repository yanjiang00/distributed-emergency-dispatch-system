// Live Cluster Gateway API Client with 3-Server Automatic Peer Failover

export type ZoneCode = 'HEL' | 'TAM' | 'TUR';
export type BackendPriority = 'high' | 'medium' | 'low';
export type Capability = 'BLS' | 'ALS';

export interface BackendUnitRecord {
  type: Capability;
  base_zone: ZoneCode;
  zone: ZoneCode;
  status: 'AVAILABLE' | 'BUSY';
  incident: string | null;
  idle_since: number;
}

export interface BackendIncidentRecord {
  location: ZoneCode;
  priority: BackendPriority;
  required_capability: Capability;
  incident_type: string | null;
  unit: string;
  eta_minutes: number;
  reason: string;
  status: 'ASSIGNED' | 'RESOLVED';
}

export interface BackendPeerInfo {
  blocked: boolean;
  seconds_since_reply: number | null;
}

export interface BackendNodeSnapshot {
  node_id: string;
  crashed: boolean;
  role: 'LEADER' | 'FOLLOWER' | 'CANDIDATE';
  term: number;
  voted_for: string | null;
  leader_id: string | null;
  commit_index: number;
  last_applied: number;
  last_log_index: number;
  last_log_term: number;
  total_nodes: number;
  quorum_size: number;
  heartbeat_ms: number;
  election_timeout_range: [number, number];
  election_timer: number | null;
  delay_ms: number;
  next_index: Record<string, number>;
  match_index: Record<string, number>;
  votes_received: string[];
  peers: Record<string, BackendPeerInfo>;
  log: Array<{ term: number; index: number; command: Record<string, unknown> }>;
  units: Record<string, BackendUnitRecord>;
  incidents: Record<string, BackendIncidentRecord>;
}

export interface ClusterNodeEntry {
  id: string;
  label: string;
  host: string | null;
  port: number | null;
  url: string | null;
  reachable: boolean;
  error: string | null;
  status: BackendNodeSnapshot | null;
}

export interface ClusterLinkEntry {
  a: string;
  b: string;
  blocked: boolean;
  blocked_by: string[];
}

export interface ClusterStatusResponse {
  observed_by: string;
  cluster_size: number;
  quorum_size: number;
  heartbeat_ms: number;
  reachable_count: number;
  active_count: number;
  quorum_available: boolean;
  leaders: string[];
  leader_id: string | null;
  max_term: number;
  nodes: ClusterNodeEntry[];
  links: ClusterLinkEntry[];
}

export interface ClusterEventItem {
  seq: number;
  ts: string;
  level?: string;
  event: string;
  node: string;
  [key: string]: unknown;
}

export interface ClusterEventsResponse {
  events: ClusterEventItem[];
  cursors: Record<string, number>;
  unreachable: string[];
}

export interface DispatchRequestPayload {
  request_id: string;
  incident_id: string;
  location: ZoneCode;
  priority: BackendPriority;
  required_capability?: Capability;
  incident_type?: string;
  target_node?: string;
  follow_redirects?: boolean;
}

export interface ReleaseRequestPayload {
  request_id: string;
  unit_id: string;
  target_node?: string;
  follow_redirects?: boolean;
}

export interface ClusterWriteResponse {
  ok: boolean;
  unit_id?: string;
  eta_minutes?: number;
  reason?: string;
  returned_to?: string;
  index?: number;
  error?: string;
  target_node?: string;
  handled_by?: string;
  redirected_from?: string | null;
  location?: string;
}

export interface ResetClusterResponse {
  ok: boolean;
  restarted: string[];
  healed: string[];
  delay_reset: string[];
  released: string[];
  cleared_incidents?: number;
  reset_index?: number | null;
  errors: string[];
}

export type ResetResponse = ResetClusterResponse;

export interface ApiResult<T> {
  httpStatus: number;
  data: T;
  origin: string;
}

const PEERS_STORAGE_KEY = 'deds_known_peers_v1';

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function readStoredPeers(): string[] {
  try {
    const raw = window.sessionStorage.getItem(PEERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((u): u is string => typeof u === 'string' && u.startsWith('http'));
    }
  } catch {
    // Ignore storage errors (private mode, etc.)
  }
  return [];
}

function saveStoredPeers(urls: string[]): void {
  try {
    window.sessionStorage.setItem(PEERS_STORAGE_KEY, JSON.stringify(urls));
  } catch {
    // Ignore storage errors
  }
}

export function resolveInitialOrigin(): string {
  const params = new URLSearchParams(window.location.search);
  const queryApi = params.get('api');
  if (queryApi && queryApi.trim()) {
    return normalizeOrigin(queryApi);
  }
  const envBase = import.meta.env.VITE_API_BASE as string | undefined;
  if (envBase && envBase.trim()) {
    return normalizeOrigin(envBase);
  }
  return normalizeOrigin(window.location.origin);
}

async function fetchJsonWithTimeout<T>(
  url: string,
  options: RequestInit,
  timeoutMs: number
): Promise<{ httpStatus: number; data: T }> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await resp.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { ok: false, error: text || `HTTP ${resp.status}` };
    }
    return { httpStatus: resp.status, data: parsed as T };
  } finally {
    window.clearTimeout(timer);
  }
}

export class ClusterGatewayClient {
  private activeOrigin: string;
  private initialOrigin: string;
  private knownPeers: Set<string>;

  constructor(initialOrigin = resolveInitialOrigin()) {
    this.initialOrigin = initialOrigin;
    this.activeOrigin = initialOrigin;
    this.knownPeers = new Set<string>([initialOrigin, ...readStoredPeers()]);
  }

  getActiveOrigin(): string {
    return this.activeOrigin;
  }

  getInitialOrigin(): string {
    return this.initialOrigin;
  }

  getKnownPeers(): string[] {
    return Array.from(this.knownPeers);
  }

  setActiveOrigin(origin: string): void {
    const clean = normalizeOrigin(origin);
    this.activeOrigin = clean;
    this.knownPeers.add(clean);
    saveStoredPeers(this.getKnownPeers());
  }

  recordPeersFromStatus(status: ClusterStatusResponse): void {
    let changed = false;
    for (const node of status.nodes) {
      if (node.url && node.url.startsWith('http')) {
        const clean = normalizeOrigin(node.url);
        if (!this.knownPeers.has(clean)) {
          this.knownPeers.add(clean);
          changed = true;
        }
      }
    }
    if (changed) {
      saveStoredPeers(this.getKnownPeers());
    }
  }

  async fetchStatus(timeoutMs = 2000): Promise<ApiResult<ClusterStatusResponse>> {
    const origin = this.activeOrigin;
    const { httpStatus, data } = await fetchJsonWithTimeout<ClusterStatusResponse>(
      `${origin}/cluster/status`,
      { method: 'GET' },
      timeoutMs
    );
    if (httpStatus === 200 && data && Array.isArray(data.nodes)) {
      this.recordPeersFromStatus(data);
    }
    return { httpStatus, data, origin };
  }

  async fetchEvents(
    cursors: Record<string, number>,
    timeoutMs = 2000
  ): Promise<ApiResult<ClusterEventsResponse>> {
    const origin = this.activeOrigin;
    const pairs = Object.entries(cursors)
      .map(([nid, seq]) => `${encodeURIComponent(nid)}:${seq}`)
      .join(',');
    const qs = pairs ? `?cursors=${pairs}` : '';
    const { httpStatus, data } = await fetchJsonWithTimeout<ClusterEventsResponse>(
      `${origin}/cluster/events${qs}`,
      { method: 'GET' },
      timeoutMs
    );
    return { httpStatus, data, origin };
  }

  async probeAndFailover(
    timeoutMs = 1500
  ): Promise<{ switchedTo: string; previousOrigin: string; status: ClusterStatusResponse } | null> {
    const previousOrigin = this.activeOrigin;
    const candidates = this.getKnownPeers().filter((url) => url !== previousOrigin);
    // Also try initialOrigin if we had previously switched away and it might be back
    const ordered = candidates.length > 0 ? candidates : [previousOrigin];

    for (const candidate of ordered) {
      try {
        const { httpStatus, data } = await fetchJsonWithTimeout<ClusterStatusResponse>(
          `${candidate}/cluster/status`,
          { method: 'GET' },
          timeoutMs
        );
        if (httpStatus === 200 && data && Array.isArray(data.nodes)) {
          this.activeOrigin = candidate;
          this.recordPeersFromStatus(data);
          return { switchedTo: candidate, previousOrigin, status: data };
        }
      } catch {
        // Candidate unreachable; try next peer
      }
    }

    // Last chance: re-check current origin once in case it recovered mid-probe
    if (!ordered.includes(previousOrigin)) {
      try {
        const { httpStatus, data } = await fetchJsonWithTimeout<ClusterStatusResponse>(
          `${previousOrigin}/cluster/status`,
          { method: 'GET' },
          timeoutMs
        );
        if (httpStatus === 200 && data && Array.isArray(data.nodes)) {
          this.recordPeersFromStatus(data);
          return { switchedTo: previousOrigin, previousOrigin, status: data };
        }
      } catch {
        // Still unreachable
      }
    }

    return null;
  }

  private async postWithFailover<T>(
    path: string,
    body: Record<string, unknown>,
    timeoutMs = 6500
  ): Promise<ApiResult<T> & { failedOverFrom?: string }> {
    const origin = this.activeOrigin;
    try {
      const { httpStatus, data } = await fetchJsonWithTimeout<T>(
        `${origin}${path}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        timeoutMs
      );
      return { httpStatus, data, origin };
    } catch (firstErr) {
      // Network error or timeout contacting gateway: try failing over to a healthy peer
      const failover = await this.probeAndFailover(1500);
      if (!failover || failover.switchedTo === origin) {
        throw firstErr;
      }
      const nextOrigin = failover.switchedTo;
      const { httpStatus, data } = await fetchJsonWithTimeout<T>(
        `${nextOrigin}${path}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        timeoutMs
      );
      return { httpStatus, data, origin: nextOrigin, failedOverFrom: origin };
    }
  }

  async postDispatch(
    payload: DispatchRequestPayload
  ): Promise<ApiResult<ClusterWriteResponse> & { failedOverFrom?: string }> {
    const cleanPayload: Record<string, unknown> = {
      request_id: payload.request_id,
      incident_id: payload.incident_id,
      location: payload.location,
      priority: payload.priority,
      follow_redirects: payload.follow_redirects ?? true,
    };
    if (payload.required_capability) {
      cleanPayload.required_capability = payload.required_capability;
    }
    if (payload.incident_type && payload.incident_type.trim()) {
      cleanPayload.incident_type = payload.incident_type.trim();
    }
    if (payload.target_node) {
      cleanPayload.target_node = payload.target_node;
    }
    return this.postWithFailover<ClusterWriteResponse>('/cluster/dispatch', cleanPayload, 8500);
  }

  async postRelease(
    payload: ReleaseRequestPayload
  ): Promise<ApiResult<ClusterWriteResponse> & { failedOverFrom?: string }> {
    const cleanPayload: Record<string, unknown> = {
      request_id: payload.request_id,
      unit_id: payload.unit_id,
      follow_redirects: payload.follow_redirects ?? true,
    };
    if (payload.target_node) {
      cleanPayload.target_node = payload.target_node;
    }
    return this.postWithFailover<ClusterWriteResponse>('/cluster/release', cleanPayload, 7000);
  }

  async postNodeAdmin(
    nodeId: string,
    action: 'crash' | 'restart' | 'link' | 'delay',
    body: Record<string, unknown> = {}
  ): Promise<ApiResult<{ ok: boolean; error?: string; [key: string]: unknown }> & { failedOverFrom?: string }> {
    return this.postWithFailover(`/cluster/admin/${encodeURIComponent(nodeId)}/${action}`, body, 5000);
  }

  async postHealLinks(): Promise<
    ApiResult<{ ok: boolean; results?: Record<string, unknown>; error?: string }> & { failedOverFrom?: string }
  > {
    return this.postWithFailover('/cluster/admin/heal', {}, 5000);
  }

  async postResetCluster(): Promise<ApiResult<ResetClusterResponse> & { failedOverFrom?: string }> {
    return this.postWithFailover<ResetClusterResponse>('/cluster/admin/reset', {}, 12000);
  }
}

export function generateRequestId(prefix = 'ui'): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now()}-${rand}`;
}
