import type {
  Methods,
  ProtocolEvent,
  SessionId,
  SessionInfo,
  TerminalDimensions,
} from "@pohunek/protocol";
import { ClientError, type CatchAllEvent } from "@pohunek/sdk/browser";
import { WorkspaceActions, type ActionCaller } from "./actions";
import { attachSession, type SessionAttachment } from "./attach";
import { HostConnection } from "./host-connection";
import {
  buildRecoveryReport,
  lossGroupsSupported,
  MAX_LOSS_GROUP_SESSIONS,
  recoveryFailure,
  runRecovery,
  type HostRecoveryState,
  type MemberRecovery,
  type RecoveryCandidate,
  type RecoveryReport,
  type RecoverySnapshot,
} from "./recovery";
import {
  emptyHostDataState,
  hostDataFromSnapshot,
  reduceHostEvent,
  type HostDataState,
} from "./reducer";
import {
  MutableSnapshotStore,
  hostResourceKey,
  type HostedNotification,
  type HostedSession,
  type HostConnectionState,
  type HostDescriptor,
  type HostReachability,
  type HostsSnapshot,
  type NotificationsSnapshot,
  type SessionsSnapshot,
  type SnapshotStore,
} from "./stores";

/** Host discovery refreshes periodically so backend routing changes propagate without reload. */
export const HOST_LIST_REFRESH_INTERVAL_MS = 10_000;

/**
 * How long a burst of runtime events may wait before it turns into one
 * `session.loss_groups` request: a host-wide loss arrives as one event per
 * session.
 */
export const RECOVERY_REFRESH_DEBOUNCE_MS = 250;

/** Runtime events that can change which sessions a host reports as lost. */
const RECOVERY_EVENTS = new Set<string>([
  "session_created",
  "session_runtime_lost",
  "session_runtime_reconnected",
  "session_native_recovered",
  "session_removed",
  "session_stopped",
]);

const EMPTY_RECOVERY_STATE: HostRecoveryState = {
  support: "unknown",
  groups: [],
  ungrouped: [],
  refreshing: false,
  error: undefined,
  report: undefined,
};

const HOSTS_API_PATH = "/api/hosts";
const UNREACHABLE_HOST_REASON = "host discovery marked the daemon unreachable";
const CANDIDATE_HOST_REASON = "host discovery did not find a reachable daemon";
const UNKNOWN_VERSION_MISMATCH_REASON = "host discovery reported a protocol version mismatch";
const VALID_REACHABILITY = new Set<HostReachability>([
  "reachable_daemon",
  "version_mismatch",
  "unreachable",
  "candidate",
]);

export type HostsSource = () => Promise<readonly HostDescriptor[]>;

export interface WorkspaceOptions {
  readonly baseUrl: string;
  readonly hosts: HostsSource;
}

export interface Workspace {
  readonly hosts: SnapshotStore<HostsSnapshot>;
  readonly sessions: SnapshotStore<SessionsSnapshot>;
  readonly notifications: SnapshotStore<NotificationsSnapshot>;
  readonly recovery: SnapshotStore<RecoverySnapshot>;
  readonly actions: WorkspaceActions;
  attach(
    host: string,
    sessionId: string,
    initialDimensions?: TerminalDimensions,
  ): Promise<SessionAttachment>;
  /** Re-reads the host's loss groups; also driven by runtime events. */
  refreshRecovery(host: string): Promise<void>;
  /** Preflights one loss group and resumes every member that would resume. */
  recoverLossGroup(host: string, group: string): Promise<RecoveryReport>;
  /** Preflights these lost sessions and resumes every member that would resume. */
  recoverSessions(host: string, sessionIds: readonly SessionId[]): Promise<RecoveryReport>;
  /** Preflights one loss group without changing anything, for a member picker. */
  previewLossGroup(host: string, group: string): Promise<readonly RecoveryCandidate[]>;
  /** Drops the outcome of the last recovery from the host's banner. */
  dismissRecoveryReport(host: string): void;
  close(): Promise<void>;
}

export class PohunekWorkspace implements Workspace, ActionCaller {
  public readonly hosts = new MutableSnapshotStore<HostsSnapshot>({});
  public readonly sessions = new MutableSnapshotStore<SessionsSnapshot>({});
  public readonly notifications = new MutableSnapshotStore<NotificationsSnapshot>({
    records: {},
    unreadCount: 0,
  });
  public readonly recovery = new MutableSnapshotStore<RecoverySnapshot>({});
  public readonly actions: WorkspaceActions;

  private readonly baseUrl: string;
  private readonly hostsSource: HostsSource;
  private readonly connections = new Map<string, HostConnection>();
  private readonly descriptors = new Map<string, HostDescriptor>();
  private readonly connectionStates = new Map<string, HostConnectionState>();
  private readonly hostData = new Map<string, HostDataState>();
  private readonly recoveryStates = new Map<string, HostRecoveryState>();
  private readonly recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The refresh generation each host last started. A response only reaches the
   * stores while its generation is still the host's newest, so a slow refresh
   * cannot overwrite a faster one that started later.
   */
  private readonly recoveryGenerations = new Map<string, number>();
  private recoveryGenerationSequence = 0;
  private readonly refreshTimer: ReturnType<typeof setInterval>;
  private refreshTask: Promise<void> | undefined;
  private closed = false;

  public constructor(options: WorkspaceOptions) {
    validateWorkspaceOptions(options);
    this.baseUrl = options.baseUrl;
    this.hostsSource = options.hosts;
    this.actions = new WorkspaceActions(this);
    void this.refreshHosts();
    this.refreshTimer = setInterval((): void => {
      void this.refreshHosts();
    }, HOST_LIST_REFRESH_INTERVAL_MS);
  }

  public call<K extends keyof Methods>(
    host: string,
    method: K,
    params: Methods[K]["params"],
  ): Promise<Methods[K]["output"]> {
    const connection = this.connections.get(host);
    if (connection === undefined) {
      return Promise.reject(ClientError.remoteDaemonUnavailable(host));
    }
    return connection.call(method, params);
  }

  public sessionOutput(
    host: string,
    params: Methods["session.output"]["params"],
  ): Promise<Methods["session.output"]["output"]> {
    const connection = this.connections.get(host);
    if (connection === undefined) {
      return Promise.reject(ClientError.remoteDaemonUnavailable(host));
    }
    return connection.sessionOutput(params);
  }

  public sessionWait(
    host: string,
    params: Methods["session.wait"]["params"],
  ): Promise<Methods["session.wait"]["output"]> {
    const connection = this.connections.get(host);
    if (connection === undefined) {
      return Promise.reject(ClientError.remoteDaemonUnavailable(host));
    }
    return connection.sessionWait(params);
  }

  public attach(
    host: string,
    sessionId: string,
    initialDimensions?: TerminalDimensions,
  ): Promise<SessionAttachment> {
    return attachSession(this.baseUrl, host, sessionId, this, initialDimensions);
  }

  public async close(): Promise<void> {
    if (this.closed) {
      await this.refreshTask;
      return;
    }
    this.closed = true;
    clearInterval(this.refreshTimer);
    for (const timer of this.recoveryTimers.values()) {
      clearTimeout(timer);
    }
    this.recoveryTimers.clear();
    await this.refreshTask;
    const connections = Array.from(this.connections.values());
    this.connections.clear();
    await Promise.all(connections.map((connection) => connection.close()));
  }

  public async refreshRecovery(host: string): Promise<void> {
    if (this.closed || !this.connections.has(host)) {
      return;
    }
    const generation = this.startRecoveryGeneration(host);
    this.patchRecovery(host, { refreshing: true, error: undefined });
    try {
      let support = this.recoveryState(host).support;
      if (support === "unknown") {
        support = lossGroupsSupported(await this.actions.hostInspect(host))
          ? "supported"
          : "unsupported";
        if (!this.isCurrentRecoveryGeneration(host, generation)) {
          return;
        }
        this.patchRecovery(host, { support });
      }
      if (support === "unsupported") {
        this.patchRecovery(host, { refreshing: false, groups: [], ungrouped: [] });
        return;
      }
      const result = await this.actions.sessionLossGroups(host, {});
      if (!this.isCurrentRecoveryGeneration(host, generation)) {
        return;
      }
      this.patchRecovery(host, {
        refreshing: false,
        groups: result.groups,
        ungrouped: result.ungrouped,
      });
    } catch (error: unknown) {
      if (!this.isCurrentRecoveryGeneration(host, generation)) {
        return;
      }
      this.patchRecovery(host, { refreshing: false, error: recoveryFailure(error) });
    }
  }

  public async recoverLossGroup(host: string, group: string): Promise<RecoveryReport> {
    const result = await this.actions.sessionLossGroups(host, { group, preflight: true });
    return this.recoverCandidates(host, group, result.members ?? []);
  }

  public async recoverSessions(
    host: string,
    sessionIds: readonly SessionId[],
  ): Promise<RecoveryReport> {
    if (sessionIds.length === 0) {
      return { group: undefined, members: [] };
    }
    const candidates: RecoveryCandidate[] = [];
    for (let start = 0; start < sessionIds.length; start += MAX_LOSS_GROUP_SESSIONS) {
      const batch = sessionIds.slice(start, start + MAX_LOSS_GROUP_SESSIONS);
      const result = await this.actions.sessionLossGroups(host, {
        session_ids: batch,
        preflight: true,
      });
      candidates.push(...(result.members ?? []));
    }
    return this.recoverCandidates(host, undefined, candidates);
  }

  public async previewLossGroup(host: string, group: string): Promise<readonly RecoveryCandidate[]> {
    const result = await this.actions.sessionLossGroups(host, { group, preflight: true });
    return result.members ?? [];
  }

  public dismissRecoveryReport(host: string): void {
    if (this.recoveryStates.has(host)) {
      this.patchRecovery(host, { report: undefined });
    }
  }

  private async recoverCandidates(
    host: string,
    group: string | undefined,
    candidates: readonly RecoveryCandidate[],
  ): Promise<RecoveryReport> {
    const resumable = candidates
      .filter((candidate) => candidate.outcome === "would_recover")
      .map((candidate) => candidate.session_id);
    const members: MemberRecovery[] = [];
    const publish = (): void => {
      this.patchRecovery(host, { report: buildRecoveryReport(group, candidates, [...members]) });
    };
    publish();
    try {
      await runRecovery(resumable, (sessionId): Promise<SessionInfo> => this.resumeSession(host, sessionId), {
        onEach: (member): void => {
          members.push(member);
          publish();
        },
      });
    } finally {
      await this.refreshRecovery(host);
    }
    return buildRecoveryReport(group, candidates, members);
  }

  private resumeSession(host: string, sessionId: SessionId): Promise<SessionInfo> {
    return this.actions.sessionResume(host, sessionId).then((result) => result.session);
  }

  private refreshHosts(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.refreshTask !== undefined) {
      return this.refreshTask;
    }

    const task = this.hostsSource()
      .then((hosts): void => {
        if (!this.closed) {
          this.applyHostList(hosts);
        }
      })
      .catch((): void => {
        // A discovery failure leaves the last usable per-host partial results intact.
      })
      .finally((): void => {
        this.refreshTask = undefined;
      });
    this.refreshTask = task;
    return task;
  }

  private applyHostList(hosts: readonly HostDescriptor[]): void {
    const nextDescriptors = validatedHostList(hosts);

    for (const [host, connection] of this.connections) {
      const descriptor = nextDescriptors.get(host);
      if (descriptor === undefined || staticConnectionState(descriptor) !== undefined) {
        this.connections.delete(host);
        void connection.close();
      }
    }

    for (const host of this.descriptors.keys()) {
      if (!nextDescriptors.has(host)) {
        this.descriptors.delete(host);
        this.connectionStates.delete(host);
        this.hostData.delete(host);
        this.forgetRecovery(host);
      }
    }

    for (const [host, descriptor] of nextDescriptors) {
      this.descriptors.set(host, descriptor);
      const staticState = staticConnectionState(descriptor);
      if (staticState !== undefined) {
        this.connectionStates.set(host, staticState);
        if (!this.hostData.has(host)) {
          this.hostData.set(host, emptyHostDataState());
        }
        continue;
      }
      if (this.connections.has(host)) {
        continue;
      }

      this.connectionStates.set(host, { kind: "connecting" });
      if (!this.hostData.has(host)) {
        this.hostData.set(host, emptyHostDataState());
      }
      const connection = new HostConnection(this.baseUrl, host, {
        onState: (state): void => {
          if (this.connections.get(host) === connection) {
            this.connectionStates.set(host, state);
            this.publishHostsStore();
          }
        },
        onSnapshot: (sessions, notifications): void => {
          if (this.connections.get(host) === connection) {
            this.applyHostSnapshot(host, sessions, notifications);
          }
        },
        onEvent: (event): void => {
          if (this.connections.get(host) === connection) {
            this.applyHostEvent(host, event);
          }
        },
      });
      this.connections.set(host, connection);
      connection.start();
    }

    this.publishHostsStore();
    this.publishDataStores();
  }

  private applyHostSnapshot(
    host: string,
    sessions: Parameters<typeof hostDataFromSnapshot>[0],
    notifications: Parameters<typeof hostDataFromSnapshot>[1],
  ): void {
    const previous = this.hostData.get(host);
    this.hostData.set(host, hostDataFromSnapshot(sessions, notifications, previous));
    this.publishDataStores();
    if (this.recoveryState(host).support === "unsupported") {
      this.patchRecovery(host, { support: "unknown" });
    }
    this.scheduleRecoveryRefresh(host);
  }

  private applyHostEvent(host: string, event: ProtocolEvent | CatchAllEvent): void {
    if (RECOVERY_EVENTS.has(event.event)) {
      this.scheduleRecoveryRefresh(host);
    }
    const state = this.hostData.get(host);
    if (state === undefined) {
      return;
    }
    const next = reduceHostEvent(state, event);
    if (next === state) {
      return;
    }
    this.hostData.set(host, next);
    this.publishDataStores();
  }

  private patchRecovery(host: string, patch: Partial<HostRecoveryState>): void {
    this.recoveryStates.set(host, { ...this.recoveryState(host), ...patch });
    this.recovery.replace(Object.fromEntries(this.recoveryStates));
  }

  private recoveryState(host: string): HostRecoveryState {
    return this.recoveryStates.get(host) ?? EMPTY_RECOVERY_STATE;
  }

  private startRecoveryGeneration(host: string): number {
    this.recoveryGenerationSequence += 1;
    this.recoveryGenerations.set(host, this.recoveryGenerationSequence);
    return this.recoveryGenerationSequence;
  }

  private isCurrentRecoveryGeneration(host: string, generation: number): boolean {
    return this.recoveryGenerations.get(host) === generation;
  }

  private scheduleRecoveryRefresh(host: string): void {
    if (this.closed || this.recoveryTimers.has(host) || !this.connections.has(host)) {
      return;
    }
    const timer = setTimeout((): void => {
      this.recoveryTimers.delete(host);
      void this.refreshRecovery(host);
    }, RECOVERY_REFRESH_DEBOUNCE_MS);
    this.recoveryTimers.set(host, timer);
  }

  private forgetRecovery(host: string): void {
    const timer = this.recoveryTimers.get(host);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.recoveryTimers.delete(host);
    }
    this.recoveryGenerations.delete(host);
    if (this.recoveryStates.delete(host)) {
      this.recovery.replace(Object.fromEntries(this.recoveryStates));
    }
  }

  private publishHostsStore(): void {
    const snapshot: Record<string, HostsSnapshot[string]> = {};
    for (const [host, descriptor] of this.descriptors) {
      snapshot[host] = {
        ...descriptor,
        connection: this.connectionStates.get(host) ?? { kind: "connecting" },
      };
    }
    this.hosts.replace(snapshot);
  }

  private publishDataStores(): void {
    const sessions: Record<string, HostedSession> = {};
    const notifications: Record<string, HostedNotification> = {};
    let unreadCount = 0;

    for (const [host, state] of this.hostData) {
      for (const [id, reduced] of Object.entries(state.sessions)) {
        sessions[hostResourceKey(host, id)] = {
          host,
          session: reduced.session,
          attachStreamIds: reduced.attachStreamIds,
          runtimeContinuity: reduced.runtimeContinuity,
        };
      }
      for (const [id, notification] of Object.entries(state.notifications)) {
        notifications[hostResourceKey(host, id)] = { host, notification };
        if (notification.status === "unread") {
          unreadCount += 1;
        }
      }
    }

    this.sessions.replace(sessions);
    this.notifications.replace({ records: notifications, unreadCount });
  }
}

function staticConnectionState(descriptor: HostDescriptor): HostConnectionState | undefined {
  switch (descriptor.reachability) {
    case "reachable_daemon":
      return undefined;
    case "version_mismatch":
      return descriptor.protocol_version === undefined
        ? { kind: "error", reason: UNKNOWN_VERSION_MISMATCH_REASON }
        : { kind: "version_mismatch", theirs: descriptor.protocol_version };
    case "unreachable":
      return { kind: "error", reason: UNREACHABLE_HOST_REASON };
    case "candidate":
      return { kind: "error", reason: CANDIDATE_HOST_REASON };
  }
}

export function createWorkspace(options: WorkspaceOptions): Workspace {
  return new PohunekWorkspace(options);
}

export default function createBackendHostsSource(baseUrl: string): HostsSource {
  if (baseUrl.trim().length === 0) {
    throw new Error("baseUrl is required");
  }
  const url = new URL(HOSTS_API_PATH, baseUrl);
  return async (): Promise<readonly HostDescriptor[]> => {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`GET ${url.pathname} failed with status ${response.status}`);
    }
    return parseHostsResponse(await response.json());
  };
}

function validateWorkspaceOptions(options: WorkspaceOptions): void {
  if (options.baseUrl.trim().length === 0) {
    throw new Error("baseUrl is required");
  }
  if (typeof options.hosts !== "function") {
    throw new Error("hosts source is required");
  }
}

function validatedHostList(hosts: readonly HostDescriptor[]): Map<string, HostDescriptor> {
  const result = new Map<string, HostDescriptor>();
  for (const descriptor of hosts) {
    if (descriptor.host.trim().length === 0 || !VALID_REACHABILITY.has(descriptor.reachability)) {
      throw new Error("host source returned an invalid host descriptor");
    }
    if (result.has(descriptor.host)) {
      throw new Error(`host source returned duplicate host '${descriptor.host}'`);
    }
    result.set(descriptor.host, structuredClone(descriptor));
  }
  return result;
}

function parseHostsResponse(value: unknown): readonly HostDescriptor[] {
  if (!Array.isArray(value)) {
    throw new Error("GET /api/hosts returned a non-array response");
  }
  return value.map((entry): HostDescriptor => {
    if (!isRecord(entry)) {
      throw new Error("GET /api/hosts returned an invalid host entry");
    }
    const host = entry["host"];
    const reachability = entry["reachability"];
    const daemonVersion = entry["daemon_version"];
    const protocolVersion = entry["protocol_version"];
    if (
      typeof host !== "string"
      || typeof reachability !== "string"
      || !VALID_REACHABILITY.has(reachability as HostReachability)
      || (daemonVersion !== undefined && typeof daemonVersion !== "string")
      || (protocolVersion !== undefined && typeof protocolVersion !== "number")
    ) {
      throw new Error("GET /api/hosts returned an invalid host entry");
    }
    return optionalHostDescriptor(
      host,
      reachability as HostReachability,
      daemonVersion,
      protocolVersion,
    );
  });
}

function optionalHostDescriptor(
  host: string,
  reachability: HostReachability,
  daemonVersion: string | undefined,
  protocolVersion: number | undefined,
): HostDescriptor {
  return {
    host,
    reachability,
    ...(daemonVersion === undefined ? {} : { daemon_version: daemonVersion }),
    ...(protocolVersion === undefined ? {} : { protocol_version: protocolVersion }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
