<script lang="ts">
  import type { RecoveryCandidate } from "@pohunek/client-core";
  import { candidateLabel } from "../lib/recovery";
  import FormDialog from "./FormDialog.svelte";

  interface Props {
    open: boolean;
    title: string;
    candidates: readonly RecoveryCandidate[];
    submitting: boolean;
    onclose: () => void;
    onsubmit: (sessionIds: readonly string[]) => void;
  }

  let { open, title, candidates, submitting, onclose, onsubmit }: Props = $props();

  // Every resumable member is selected until the operator unchecks it.
  let deselected = $state<Readonly<Record<string, boolean>>>({});
  const selected = $derived(
    candidates
      .filter((candidate) => candidate.outcome === "would_recover")
      .filter((candidate) => deselected[candidate.session_id] !== true)
      .map((candidate) => candidate.session_id),
  );

  function toggle(sessionId: string, checked: boolean): void {
    deselected = { ...deselected, [sessionId]: !checked };
  }

  // Members the preflight would refuse are listed for their relaunch hint but
  // cannot be picked: only `session.resume` can recover, and it would refuse.
</script>

<FormDialog
  {open}
  {title}
  submitLabel="Recover selected"
  busyLabel="Recovering…"
  {submitting}
  {onclose}
  onsubmit={() => onsubmit(selected)}
>
  <p>Only sessions whose loss still resumes are selected.</p>
  <ul class="recovery-candidates">
    {#each candidates as candidate (candidate.session_id)}
      {@const resumable = candidate.outcome === "would_recover"}
      <li data-testid="recovery-candidate" data-session-id={candidate.session_id}>
        <label>
          <input
            type="checkbox"
            disabled={!resumable || submitting}
            checked={selected.includes(candidate.session_id)}
            onchange={(event) => toggle(candidate.session_id, event.currentTarget.checked)}
          />
          <span>{candidateLabel(candidate)}</span>
        </label>
        {#if !resumable}
          <span class="recovery-candidate-note">
            Cannot resume{candidate.reason === undefined ? "" : ` · ${candidate.reason}`}
          </span>
        {/if}
        {#if candidate.relaunch !== undefined}
          <span class="recovery-candidate-note">
            Relaunch {candidate.relaunch.agent} in {candidate.relaunch.cwd}
          </span>
        {/if}
      </li>
    {/each}
  </ul>
</FormDialog>

<style>
  .recovery-candidates {
    display: grid;
    gap: 0.4rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .recovery-candidates li {
    display: grid;
    gap: 0.15rem;
  }

  .recovery-candidates label {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .recovery-candidate-note {
    padding-left: 1.5rem;
    color: var(--muted);
    font-size: 0.82rem;
  }
</style>
