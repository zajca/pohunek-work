/**
 * The host-wide recovery contract of `session.loss_groups` (zajca/pohunek#2814).
 *
 * The pin in `web/core-sdk.json` predates the method, so this module mirrors the
 * wire contract and augments the generated `Methods` map with it. Bumping the pin
 * to a core release that carries `session.loss_groups` deletes the mirrored types
 * and the generated declarations take over unchanged.
 *
 * Nothing here changes a session: recovery is the existing `session.resume`, run
 * once per member by {@link runRecovery}.
 */
import type { HostCapabilities, SessionId, SessionInfo } from "@pohunek/protocol";
import { ClientError, type ClientErrorKind } from "@pohunek/sdk/browser";

/** Most sessions one `session.loss_groups` call may name in `session_ids`. */
export const MAX_LOSS_GROUP_SESSIONS = 256;

/**
 * Daemon error code of a resume whose session runtime cannot be resumed: the
 * runtime is already live, or it has ended and cannot be relaunched. The daemon
 * does not say which, so the client must not guess.
 */
export const SESSION_RUNTIME_NOT_RECOVERABLE_CODE = "session_runtime_not_recoverable";

/** Daemon capability that announces `session.loss_groups`. */
const LOSS_GROUPS_CAPABILITY = "session_loss_groups_supported";

/** How to start a fresh session in place of a lost one that cannot resume. */
export interface RecoveryRelaunch {
  readonly agent: string;
  readonly cwd: string;
  readonly name?: string;
  readonly project_id?: string;
  readonly worktree_path?: string;
}

/** What `session.resume` would do for one lost session. */
export type RecoveryOutcome = "would_recover" | "not_recoverable" | "unknown";

/** The recovery preflight of one lost session. */
export interface RecoveryCandidate {
  readonly session_id: SessionId;
  readonly name?: string;
  readonly agent: string;
  readonly cwd: string;
  readonly loss_group?: string;
  readonly loss_detected_at?: string;
  readonly loss_message: string;
  readonly outcome: RecoveryOutcome;
  readonly reason?: string;
  readonly native_session_id?: string;
  readonly native_session_path?: string;
  readonly native_last_activity_at?: string;
  readonly relaunch?: RecoveryRelaunch;
}

/** One set of sessions the host lost together. */
export interface LossGroup {
  readonly id: string;
  readonly first_detected_at: string;
  readonly last_detected_at: string;
  readonly earliest_ended_at?: string;
  readonly causes: Readonly<Record<string, number>>;
  readonly members: readonly SessionId[];
  readonly recoverable?: number;
}

/** Parameters for `session.loss_groups`; at most one selector may be set. */
export interface SessionLossGroupsParams {
  readonly since?: string;
  readonly group?: string;
  readonly session_ids?: readonly SessionId[];
  readonly preflight?: boolean;
}

/** Result of `session.loss_groups`. */
export interface SessionLossGroupsResult {
  readonly groups: readonly LossGroup[];
  readonly ungrouped: readonly SessionId[];
  readonly members?: readonly RecoveryCandidate[];
}

declare module "@pohunek/protocol" {
  interface Methods {
    "session.loss_groups": {
      params: SessionLossGroupsParams;
      output: SessionLossGroupsResult;
    };
  }
}

/** {@link SESSION_RUNTIME_NOT_RECOVERABLE_CODE} */
export function isSessionRuntimeNotRecoverable(error: ClientError): boolean {
  return error.code === SESSION_RUNTIME_NOT_RECOVERABLE_CODE;
}

/**
 * Whether a daemon serves `session.loss_groups`.
 *
 * A daemon that predates the capability omits the flag; the pinned protocol types
 * predate the field, so the flag is read structurally instead of narrowing the
 * generated shape.
 */
export function lossGroupsSupported(capabilities: HostCapabilities): boolean {
  const flag: unknown = (capabilities as unknown as Record<string, unknown>)[LOSS_GROUPS_CAPABILITY];
  return flag === true;
}

/** Stable class and code of a failed call, never its message. */
export interface RecoveryFailure {
  readonly errorClass: string;
  readonly code: string;
}

/** How the resume of one member ended; `recovered` is the only outcome that brought one back. */
export type MemberOutcome =
  | { readonly outcome: "recovered"; readonly session: SessionInfo }
  | {
      /** The daemon refused the resume; the session did not come back. */
      readonly outcome: "refused";
      readonly failure: RecoveryFailure;
    }
  | {
      /** The daemon answered that the runtime cannot be resumed, so nothing came back. */
      readonly outcome: "skipped";
      readonly failure: RecoveryFailure;
    }
  | {
      /** The request left this client without an answer; the daemon may still resume it. */
      readonly outcome: "outcome_unknown";
      readonly failure: RecoveryFailure;
    };

/** The recovery of one session. */
export type MemberRecovery = { readonly sessionId: SessionId } & MemberOutcome;

/** Performs one resume of one lost session. */
export type ResumeCall = (sessionId: SessionId) => Promise<SessionInfo>;

export interface RecoverSessionsOptions {
  /** Called with each member as soon as its outcome is known. */
  readonly onEach?: (member: MemberRecovery) => void;
}

/**
 * Resumes `ids` sequentially. Every session is attempted: a refusal, a skip or an
 * unknown outcome is recorded and the loop moves on. A rejection that is not a
 * `ClientError` is a programming error and propagates.
 *
 * The resume is sent in the bare-id shape, which every daemon of the negotiated
 * protocol window understands, so a changed host profile refuses the resume
 * instead of relaunching a session under a profile the owner never confirmed.
 */
export async function runRecovery(
  ids: readonly SessionId[],
  resume: ResumeCall,
  options: RecoverSessionsOptions = {},
): Promise<MemberRecovery[]> {
  const members: MemberRecovery[] = [];
  for (const sessionId of ids) {
    const member = await recoverOne(sessionId, resume);
    members.push(member);
    options.onEach?.(member);
  }
  return members;
}

/**
 * Client error kinds that reach a caller without the daemon's answer, so the
 * resume may still complete: an elapsed deadline, a connection that closed or
 * broke before the reply, a frame this build cannot read, and a failed socket.
 * A `remoteDaemonUnavailable` is the relayed form of the same condition.
 */
const UNANSWERED_RESUME_KINDS: ReadonlySet<ClientErrorKind> = new Set<ClientErrorKind>([
  "sessionResumeOutcomeUnknown",
  "requestTimeout",
  "remoteDaemonUnavailable",
  "framing",
  "io",
]);

async function recoverOne(sessionId: SessionId, resume: ResumeCall): Promise<MemberRecovery> {
  try {
    const session = await resume(sessionId);
    return { sessionId, outcome: "recovered", session };
  } catch (error: unknown) {
    if (!(error instanceof ClientError)) {
      throw error;
    }
    const failure = recoveryFailure(error);
    if (UNANSWERED_RESUME_KINDS.has(error.kind)) {
      return { sessionId, outcome: "outcome_unknown", failure };
    }
    if (isSessionRuntimeNotRecoverable(error)) {
      return { sessionId, outcome: "skipped", failure };
    }
    return { sessionId, outcome: "refused", failure };
  }
}

/** Reads the stable fields of a failed call without inspecting its message. */
export function recoveryFailure(error: unknown): RecoveryFailure {
  if (error instanceof ClientError) {
    return { errorClass: error.errorClass, code: error.code };
  }
  return { errorClass: UNKNOWN_ERROR_CLASS, code: UNKNOWN_ERROR_CODE };
}

const UNKNOWN_ERROR_CLASS = "unknown";
const UNKNOWN_ERROR_CODE = "unclassified_error";

/** How the recovery of one member ended, including members never attempted. */
export type RecoveryStepOutcome = MemberOutcome["outcome"] | "not_recoverable" | "pending";

/** One row of a {@link RecoveryReport}. */
export interface RecoveryReportMember {
  readonly sessionId: SessionId;
  /** What the preflight said about the member, when the call ran one. */
  readonly candidate: RecoveryCandidate | undefined;
  readonly outcome: RecoveryStepOutcome;
  /** Why the member was not recovered, for every outcome but `recovered`. */
  readonly failure: RecoveryFailure | undefined;
  /** Error code the preflight would refuse with, for a non-recoverable member. */
  readonly reason: string | undefined;
}

/** What one recovery run did, kept for the operator until it is dismissed. */
export interface RecoveryReport {
  /** Loss group the run recovered, absent when the members were picked by hand. */
  readonly group: string | undefined;
  /** One row per member the run considered, in preflight order. */
  readonly members: readonly RecoveryReportMember[];
}

/** What this client last learned about one host's host-wide recovery surface. */
export interface HostRecoveryState {
  /** Whether the host's daemon serves `session.loss_groups`. */
  readonly support: "unknown" | "supported" | "unsupported";
  /** Loss groups the daemon last reported, oldest first. */
  readonly groups: readonly LossGroup[];
  /** Lost sessions the daemon reported without a group, such as legacy losses. */
  readonly ungrouped: readonly SessionId[];
  /** A refresh is in flight. */
  readonly refreshing: boolean;
  /** Why the last refresh failed, when it did. */
  readonly error: RecoveryFailure | undefined;
  /** The last recovery this client ran, until the operator dismisses it. */
  readonly report: RecoveryReport | undefined;
}

/** Host-wide recovery state per host route. */
export type RecoverySnapshot = Readonly<Record<string, HostRecoveryState>>;

/**
 * Joins the preflight of a recovery run with the outcome of each resume, in the
 * order the daemon listed the candidates, and appends members the preflight did
 * not see. A resumable candidate without an outcome yet reads as `pending`, so a
 * report published member by member never claims an outcome it does not know.
 */
export function buildRecoveryReport(
  group: string | undefined,
  candidates: readonly RecoveryCandidate[],
  recoveries: readonly MemberRecovery[],
): RecoveryReport {
  const bySession = new Map<SessionId, MemberRecovery>();
  for (const recovery of recoveries) {
    bySession.set(recovery.sessionId, recovery);
  }

  const members: RecoveryReportMember[] = candidates.map((candidate): RecoveryReportMember => {
    const recovery = bySession.get(candidate.session_id);
    bySession.delete(candidate.session_id);
    if (recovery !== undefined) {
      return reportMember(candidate.session_id, candidate, recovery);
    }
    if (candidate.outcome === "would_recover") {
      return {
        sessionId: candidate.session_id,
        candidate,
        outcome: "pending",
        failure: undefined,
        reason: candidate.reason,
      };
    }
    return {
      sessionId: candidate.session_id,
      candidate,
      outcome: "not_recoverable",
      failure: undefined,
      reason: candidate.reason,
    };
  });

  for (const recovery of bySession.values()) {
    members.push(reportMember(recovery.sessionId, undefined, recovery));
  }

  return { group, members };
}

function reportMember(
  sessionId: SessionId,
  candidate: RecoveryCandidate | undefined,
  recovery: MemberRecovery,
): RecoveryReportMember {
  return {
    sessionId,
    candidate,
    outcome: recovery.outcome,
    failure: recovery.outcome === "recovered" ? undefined : recovery.failure,
    reason: candidate?.reason,
  };
}
