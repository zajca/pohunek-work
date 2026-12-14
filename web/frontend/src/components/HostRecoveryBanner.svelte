<script lang="ts">
  import type {
    RecoveryCandidate,
    RecoveryReport,
    RecoverySnapshot,
    Workspace,
  } from "@pohunek/client-core";
  import type { Readable } from "svelte/store";
  import { addErrorToast } from "../lib";
  import {
    bannerEntries,
    causeSummary,
    failureLabel,
    lostCount,
    memberTitle,
    outcomeLabel,
    relaunchHint,
    reportSummary,
    sessionCount,
  } from "../lib/recovery";
  import RecoveryCandidatesDialog from "./RecoveryCandidatesDialog.svelte";

  interface Props {
    workspace: Workspace;
    recovery: Readable<RecoverySnapshot>;
  }

  let { workspace, recovery }: Props = $props();

  interface Picker {
    readonly host: string;
    readonly group: string;
    readonly candidates: readonly RecoveryCandidate[];
  }

  const entries = $derived(bannerEntries($recovery));
  let busyHost = $state<string | undefined>();
  let picker = $state<Picker | undefined>();
  let picking = $state(false);

  const LOCAL_HOST = "local";

  function hostLabel(host: string): string {
    return host === LOCAL_HOST ? "This host" : host;
  }

  async function recoverLossGroup(host: string, group: string): Promise<void> {
    await run(host, (): Promise<RecoveryReport> => workspace.recoverLossGroup(host, group));
  }

  async function recoverUngrouped(host: string, sessionIds: readonly string[]): Promise<void> {
    await run(host, (): Promise<RecoveryReport> => workspace.recoverSessions(host, sessionIds));
  }

  async function openPicker(host: string, group: string): Promise<void> {
    if (busyHost !== undefined) {
      return;
    }
    busyHost = host;
    try {
      const candidates = await workspace.previewLossGroup(host, group);
      picker = { host, group, candidates };
    } catch (error: unknown) {
      addErrorToast(error);
    } finally {
      busyHost = undefined;
    }
  }

  async function recoverPicked(sessionIds: readonly string[]): Promise<void> {
    const shown = picker;
    if (shown === undefined || picking) {
      return;
    }
    picking = true;
    try {
      await workspace.recoverSessions(shown.host, sessionIds);
      picker = undefined;
    } catch (error: unknown) {
      addErrorToast(error);
    } finally {
      picking = false;
    }
  }

  async function run(host: string, operation: () => Promise<RecoveryReport>): Promise<void> {
    if (busyHost !== undefined) {
      return;
    }
    busyHost = host;
    try {
      await operation();
    } catch (error: unknown) {
      addErrorToast(error);
    } finally {
      busyHost = undefined;
    }
  }
</script>

{#if entries.length > 0}
  <div class="workspace-recovery-banner" role="region" aria-label="Host recovery">
    {#each entries as entry (entry.host)}
      <article class="recovery-card" data-testid="recovery-banner" data-host={entry.host}>
        <p class="recovery-heading">
          <strong>{hostLabel(entry.host)}</strong>
          <span data-testid="recovery-lost-count">{sessionCount(lostCount(entry.state))} lost</span>
        </p>
        {#each entry.state.groups as group (group.id)}
          <div class="recovery-group" data-testid="recovery-group" data-group-id={group.id}>
            <p class="recovery-loss-line">
              <span>{sessionCount(group.members.length)} lost together</span>
              <span class="recovery-causes">{causeSummary(group)}</span>
              <time datetime={group.last_detected_at}>{group.last_detected_at}</time>
            </p>
            <div class="recovery-group-actions">
              <button
                class="button-primary"
                type="button"
                data-testid="recovery-recover-all"
                disabled={busyHost !== undefined}
                onclick={() => void recoverLossGroup(entry.host, group.id)}
              >
                {busyHost === entry.host ? "Recovering…" : "Recover all"}
              </button>
              <button
                type="button"
                data-testid="recovery-choose-sessions"
                disabled={busyHost !== undefined}
                onclick={() => void openPicker(entry.host, group.id)}
              >
                Choose sessions…
              </button>
            </div>
          </div>
        {/each}
        {#if entry.state.ungrouped.length > 0}
          <div class="recovery-group" data-testid="recovery-ungrouped">
            <p class="recovery-loss-line">
              <span>{sessionCount(entry.state.ungrouped.length)} lost without a group</span>
            </p>
            <div class="recovery-group-actions">
              <button
                class="button-primary"
                type="button"
                data-testid="recovery-recover-ungrouped"
                disabled={busyHost !== undefined}
                onclick={() => void recoverUngrouped(entry.host, entry.state.ungrouped)}
              >
                Recover all
              </button>
            </div>
          </div>
        {/if}
        {#if entry.state.report !== undefined}
          <div class="recovery-report" data-testid="recovery-report">
            <p class="recovery-report-summary">{reportSummary(entry.state.report)}</p>
            <ul>
              {#each entry.state.report.members as member (member.sessionId)}
                {@const hint = relaunchHint(member)}
                <li
                  data-testid="recovery-outcome"
                  data-outcome={member.outcome}
                  data-session-id={member.sessionId}
                >
                  <span class="recovery-member">{memberTitle(member)}</span>
                  <span class="recovery-outcome">{outcomeLabel(member)}</span>
                  {#if hint !== undefined}
                    <span class="recovery-relaunch" data-testid="recovery-relaunch">
                      {hint}
                    </span>
                  {/if}
                </li>
              {/each}
            </ul>
            <button
              type="button"
              data-testid="recovery-dismiss"
              onclick={() => workspace.dismissRecoveryReport(entry.host)}
            >
              Dismiss
            </button>
          </div>
        {/if}
        {#if entry.state.error !== undefined}
          <p class="recovery-error" data-testid="recovery-error">
            Loss groups unavailable · {failureLabel(entry.state.error)}
          </p>
        {/if}
      </article>
    {/each}
  </div>
{/if}

{#if picker !== undefined}
  <RecoveryCandidatesDialog
    open
    title="Recover lost sessions"
    candidates={picker.candidates}
    submitting={picking}
    onclose={() => { picker = undefined; }}
    onsubmit={(sessionIds) => void recoverPicked(sessionIds)}
  />
{/if}
