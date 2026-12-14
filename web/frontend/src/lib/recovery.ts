import type {
  HostRecoveryState,
  LossGroup,
  RecoveryCandidate,
  RecoveryFailure,
  RecoveryReport,
  RecoveryReportMember,
  RecoverySnapshot,
} from "@pohunek/client-core";

/** One host with something to show in the host-wide recovery banner. */
export interface BannerEntry {
  readonly host: string;
  readonly state: HostRecoveryState;
}

/**
 * Hosts whose recovery surface has something to show: a supported daemon that
 * reports at least one lost session or the outcome of the last recovery.
 */
export function bannerEntries(recovery: RecoverySnapshot): readonly BannerEntry[] {
  const entries: BannerEntry[] = [];
  for (const [host, state] of Object.entries(recovery)) {
    if (state.support !== "supported") {
      continue;
    }
    if (state.groups.length === 0 && state.ungrouped.length === 0 && state.report === undefined) {
      continue;
    }
    entries.push({ host, state });
  }
  return entries;
}

/** Losses the host still reports, across every group and the ungrouped ones. */
export function lostCount(state: HostRecoveryState): number {
  return state.groups.reduce((total, group) => total + group.members.length, 0)
    + state.ungrouped.length;
}

/** `oom_killer × 2, user_manager_lost × 1` for the causes of one group. */
export function causeSummary(group: LossGroup): string {
  return Object.entries(group.causes)
    .map(([cause, count]) => `${cause} × ${count}`)
    .join(", ");
}

/** `1 session` / `3 sessions`. */
export function sessionCount(count: number): string {
  return `${count} ${count === 1 ? "session" : "sessions"}`;
}

export function reportSummary(report: RecoveryReport): string {
  const recovered = report.members.filter((member) => member.outcome === "recovered").length;
  const remaining = report.members.length - recovered;
  if (remaining === 0) {
    return `Resumed ${recovered} of ${report.members.length} sessions`;
  }
  return `Resumed ${recovered} of ${report.members.length} sessions, ${remaining} left`;
}

export function candidateLabel(candidate: RecoveryCandidate): string {
  return candidate.name ?? candidate.session_id;
}

export function memberTitle(member: RecoveryReportMember): string {
  return member.candidate === undefined ? member.sessionId : candidateLabel(member.candidate);
}

export function outcomeLabel(member: RecoveryReportMember): string {
  switch (member.outcome) {
    case "recovered":
      return "Resumed";
    case "skipped":
      // The daemon returns this code for a runtime that is live again as well as
      // for one that ended, so the label must not claim recovery elsewhere.
      return "Skipped · the runtime cannot be resumed";
    case "refused":
      return member.failure === undefined
        ? "Resume refused"
        : `Resume refused · ${failureLabel(member.failure)}`;
    case "outcome_unknown":
      return "No answer from the daemon; it may still resume";
    case "not_recoverable":
      return member.reason === undefined
        ? "Cannot resume"
        : `Cannot resume · ${member.reason}`;
    case "pending":
      return "Recovering…";
  }
}

/** The hint that replaces recovery for a session that cannot resume. */
export function relaunchHint(member: RecoveryReportMember): string | undefined {
  const relaunch = member.candidate?.relaunch;
  if (relaunch === undefined) {
    return undefined;
  }
  const worktree = relaunch.worktree_path === undefined ? "" : ` · worktree ${relaunch.worktree_path}`;
  return `Relaunch ${relaunch.agent} in ${relaunch.cwd}${worktree}`;
}

export function failureLabel(failure: RecoveryFailure): string {
  return `${failure.errorClass}/${failure.code}`;
}
