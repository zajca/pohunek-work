import { connectTcp } from "@pohunek/sdk";
import { PROTOCOL_VERSION } from "@pohunek/protocol";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  FIXTURE_LEGACY_BASELESS_SESSION_ID,
  FIXTURE_LOCAL_HOST,
  FIXTURE_LOCAL_RECOVERY_ID,
  FIXTURE_LOCAL_SESSION_ID,
  FIXTURE_LOCAL_STOPPED_SESSION_ID,
} from "../../scripts/fixture-stack";

// The pinned daemon predates `session.loss_groups`, so the control channel is
// answered here: `host.inspect` advertises the capability, the group reports the
// lost sessions, and `session.resume` still reaches the real daemon.
const LOSS_GROUP_ID = "lg-01J9FIXTURELOSSGROUP";
const LOSS_DETECTED_AT = "2026-07-22T12:00:00Z";
const STOPPED_CWD = "/tmp/pohunek-testkit/local-stopped";
const LEGACY_CWD = "/tmp/pohunek-testkit/legacy";
const LEGACY_REASON = "agent_base_unknown";
/** Most sessions one `session.loss_groups` call may name in `session_ids`. */
const MAX_LOSS_GROUP_SESSIONS = 256;

interface WireRequest {
  readonly id: string;
  readonly method: string;
  readonly params?: unknown;
}

/** What the fake control channel does with one `session.resume`. */
type ResumeAction =
  | { readonly kind: "forward" }
  | { readonly kind: "dropConnection" }
  | { readonly kind: "error"; readonly code: string };

interface ControlOptions {
  /** Answers one `session.loss_groups` for the local host. */
  readonly lossGroups: (params: unknown) => LossGroupWire | Promise<LossGroupWire>;
  /** Decides one `session.resume`; by default the request reaches the real daemon. */
  readonly resume?: (params: unknown) => ResumeAction;
}

interface ControlHarness {
  /** Parameters of every `session.loss_groups` the page sent for the local host. */
  readonly lossGroupCalls: unknown[];
  /** Parameters of every `session.resume` the page sent. */
  readonly resumeCalls: unknown[];
}

/**
 * Serves the host-wide recovery surface of the local host from the test while
 * every other request and event passes through to the real fixture daemon. The
 * returned promise resolves once the route is registered, before the page loads.
 */
function interceptControl(page: Page, options: ControlOptions): Promise<ControlHarness> {
  const lossGroupCalls: unknown[] = [];
  const resumeCalls: unknown[] = [];
  const harness: ControlHarness = { lossGroupCalls, resumeCalls };

  return page.routeWebSocket("**/*", (socket): void => {
    const server = socket.connectToServer();
    // Each control socket serves one host; the local one is the only host whose
    // capability and loss groups are answered here. The local seed session is the
    // marker: it outlives every stop and resume these tests perform.
    let local = false;

    socket.onMessage((message): void => {
      if (typeof message !== "string") {
        server.send(message);
        return;
      }
      const request = JSON.parse(message) as WireRequest;
      if (request.method === "session.resume") {
        resumeCalls.push(request.params);
        const action = options.resume?.(request.params) ?? { kind: "forward" };
        if (action.kind === "forward") {
          server.send(message);
          return;
        }
        if (action.kind === "dropConnection") {
          void socket.close();
          return;
        }
        socket.send(JSON.stringify(errorResponse(request, action.code)));
        return;
      }
      if (request.method === "session.loss_groups" && local) {
        lossGroupCalls.push(request.params);
        void Promise.resolve(options.lossGroups(request.params)).then((result): void => {
          socket.send(JSON.stringify(okResponse(request, result)));
        });
        return;
      }
      server.send(message);
    });

    server.onMessage((message): void => {
      if (typeof message === "string") {
        const response = JSON.parse(message) as { ok?: unknown };
        // Several calls answer with an array, so the marker is sticky.
        if (!local && Array.isArray(response.ok)) {
          local = response.ok.some((entry: unknown): boolean =>
            typeof entry === "object" && entry !== null && "id" in entry
              && entry.id === FIXTURE_LOCAL_SESSION_ID);
        } else if (local && typeof response.ok === "object" && response.ok !== null && !Array.isArray(response.ok)) {
          Object.assign(response.ok, { session_loss_groups_supported: true });
        }
        socket.send(JSON.stringify(response));
        return;
      }
      socket.send(message);
    });
  }).then(() => harness);
}

test("recovers a lost group in place from the host recovery banner", async ({ page, stack }) => {
  let stoppedRecovered = false;
  const harness = await interceptControl(page, {
    lossGroups: (params) => lossGroups(params, stoppedRecovered),
    resume: () => {
      // The daemon now holds the resumed session, so the group loses one member.
      stoppedRecovered = true;
      return { kind: "forward" };
    },
  });

  const address = stack.local.tcpAddress;
  if (address === undefined) throw new Error("fixture local daemon did not expose a TCP address");
  const client = await connectTcp(FIXTURE_LOCAL_HOST, address);
  try {
    await page.goto(stack.backend.url);

    const banner = page.getByTestId("recovery-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute("data-host", FIXTURE_LOCAL_HOST);
    await expect(page.getByTestId("recovery-lost-count")).toHaveText("2 sessions lost");
    const group = page.getByTestId("recovery-group");
    await expect(group).toHaveAttribute("data-group-id", LOSS_GROUP_ID);
    await expect(group).toContainText("2 sessions lost together");
    await expect(group).toContainText("worker_lost × 1, oom_killer × 1");

    // The picker shows every member and preselects only the resumable one.
    await page.getByTestId("recovery-choose-sessions").click();
    const picker = page.getByRole("dialog", { name: "Recover lost sessions" });
    await expect(picker).toBeVisible();
    const stopped = picker.locator(`[data-session-id="${FIXTURE_LOCAL_STOPPED_SESSION_ID}"]`);
    const legacy = picker.locator(`[data-session-id="${FIXTURE_LEGACY_BASELESS_SESSION_ID}"]`);
    await expect(picker.getByTestId("recovery-candidate")).toHaveCount(2);
    await expect(stopped.getByRole("checkbox")).toBeChecked();
    await expect(legacy.getByRole("checkbox")).toBeDisabled();
    await expect(legacy).toContainText(`Cannot resume · ${LEGACY_REASON}`);
    await expect(legacy).toContainText(`Relaunch legacy-profile in ${LEGACY_CWD}`);
    await picker.getByRole("button", { name: "Cancel" }).click();
    await expect(picker).toHaveCount(0);
    expect(harness.resumeCalls).toEqual([]);

    await page.getByTestId("recovery-recover-all").click();

    const report = page.getByTestId("recovery-report");
    await expect(report).toBeVisible();
    await expect(report).toContainText("Resumed 1 of 2 sessions, 1 left");
    const stoppedOutcome = report.locator(`[data-session-id="${FIXTURE_LOCAL_STOPPED_SESSION_ID}"]`);
    await expect(stoppedOutcome).toHaveAttribute("data-outcome", "recovered");
    await expect(stoppedOutcome).toContainText("Resumed");
    const legacyOutcome = report.locator(`[data-session-id="${FIXTURE_LEGACY_BASELESS_SESSION_ID}"]`);
    await expect(legacyOutcome).toHaveAttribute("data-outcome", "not_recoverable");
    await expect(legacyOutcome).toContainText(`Cannot resume · ${LEGACY_REASON}`);
    await expect(legacyOutcome.getByTestId("recovery-relaunch"))
      .toHaveText(`Relaunch legacy-profile in ${LEGACY_CWD}`);

    // Only the preflight's resumable member was sent, in the bare-id shape.
    expect(harness.resumeCalls).toEqual([FIXTURE_LOCAL_STOPPED_SESSION_ID]);
    const recovered = await client.call("session.inspect", FIXTURE_LOCAL_STOPPED_SESSION_ID);
    expect(recovered.state).toBe("running");
    expect(recovered.native_session_id).toBe(FIXTURE_LOCAL_RECOVERY_ID);

    // The host now reports one remaining loss and the report stays dismissible.
    await expect(page.getByTestId("recovery-lost-count")).toHaveText("1 session lost");
    await page.getByTestId("recovery-dismiss").click();
    await expect(page.getByTestId("recovery-report")).toHaveCount(0);
    await expect(page.getByTestId("recovery-banner")).toBeVisible();

    // The banner keeps its own row above the session pane on the mobile shell.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("recovery-banner")).toBeVisible();
    await expect(page.getByTestId("recovery-lost-count")).toHaveText("1 session lost");
    await expect(page.getByRole("button", { name: "Open session navigation" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Host recovery" })).toBeVisible();
  } finally {
    await client.close();
  }
});

test("shows no host recovery banner for a daemon without loss groups", async ({ page, stack }) => {
  await page.goto(stack.backend.url);
  const localRow = page.locator(
    `[data-testid="session-row"][data-host="${FIXTURE_LOCAL_HOST}"][data-session-id="${FIXTURE_LOCAL_STOPPED_SESSION_ID}"]`,
  );
  await expect(localRow).toBeVisible();
  await expect(page.getByTestId("recovery-banner")).toHaveCount(0);
});

test("reports a resume the daemon answered as unresumable without blaming the session", async ({ page, stack }) => {
  const harness = await interceptControl(page, {
    lossGroups: (params) => lossGroups(params, false),
    // The runtime may already be live again, so the daemon refuses without saying why.
    resume: () => ({ kind: "error", code: "session_runtime_not_recoverable" }),
  });

  await page.goto(stack.backend.url);
  await expect(page.getByTestId("recovery-banner")).toBeVisible();
  await page.getByTestId("recovery-recover-all").click();

  const row = page.getByTestId("recovery-report")
    .locator(`[data-session-id="${FIXTURE_LOCAL_STOPPED_SESSION_ID}"]`);
  await expect(row).toHaveAttribute("data-outcome", "skipped");
  await expect(row).toContainText("Skipped · the runtime cannot be resumed");
  await expect(row).not.toContainText("recovered elsewhere");
  expect(harness.resumeCalls).toEqual([FIXTURE_LOCAL_STOPPED_SESSION_ID]);
});

test("reports a resume that lost its answer as an unknown outcome", async ({ page, stack }) => {
  const harness = await interceptControl(page, {
    lossGroups: (params) => lossGroups(params, false),
    // The relay drops before the daemon's answer, so the resume may still complete.
    resume: () => ({ kind: "dropConnection" }),
  });

  await page.goto(stack.backend.url);
  await expect(page.getByTestId("recovery-banner")).toBeVisible();
  await page.getByTestId("recovery-recover-all").click();

  const row = page.getByTestId("recovery-report")
    .locator(`[data-session-id="${FIXTURE_LOCAL_STOPPED_SESSION_ID}"]`);
  await expect(row).toHaveAttribute("data-outcome", "outcome_unknown");
  await expect(row).toContainText("No answer from the daemon; it may still resume");
  await expect(row).not.toContainText("Resume refused");
  // The page reconnects and the banner keeps reporting the loss.
  await expect(page.getByTestId("recovery-lost-count")).toHaveText("2 sessions lost");
  expect(harness.resumeCalls).toEqual([FIXTURE_LOCAL_STOPPED_SESSION_ID]);
});

test("splits a recovery of more ungrouped sessions than one call accepts", async ({ page, stack }) => {
  const lost: readonly string[] = Array.from(
    { length: MAX_LOSS_GROUP_SESSIONS + 1 },
    (_, index): string => `s-ungrouped-${String(index).padStart(3, "0")}`,
  );
  const harness = await interceptControl(page, {
    lossGroups: (params) => {
      if (isPreflight(params)) {
        return { groups: [], ungrouped: [], members: unrecoverable(preflightIds(params)) };
      }
      return { groups: [], ungrouped: lost };
    },
  });

  await page.goto(stack.backend.url);
  await expect(page.getByTestId("recovery-lost-count")).toHaveText(`${MAX_LOSS_GROUP_SESSIONS + 1} sessions lost`);
  await page.getByTestId("recovery-recover-ungrouped").click();

  const report = page.getByTestId("recovery-report");
  await expect(report).toContainText(`Resumed 0 of ${MAX_LOSS_GROUP_SESSIONS + 1} sessions, ${MAX_LOSS_GROUP_SESSIONS + 1} left`);
  await expect(report.getByTestId("recovery-outcome")).toHaveCount(MAX_LOSS_GROUP_SESSIONS + 1);
  expect(harness.lossGroupCalls.filter(isPreflight).map(preflightIds)).toEqual([
    lost.slice(0, MAX_LOSS_GROUP_SESSIONS),
    lost.slice(MAX_LOSS_GROUP_SESSIONS),
  ]);
  expect(harness.resumeCalls).toEqual([]);
});

interface LossGroupWire {
  readonly groups: readonly unknown[];
  readonly ungrouped: readonly string[];
  readonly members?: readonly unknown[];
}

function lossGroups(params: unknown, stoppedRecovered: boolean): LossGroupWire {
  if (isPreflight(params)) {
    return { groups: [], ungrouped: [], members: candidates(stoppedRecovered) };
  }
  return {
    groups: [{
      id: LOSS_GROUP_ID,
      first_detected_at: LOSS_DETECTED_AT,
      last_detected_at: LOSS_DETECTED_AT,
      causes: { worker_lost: 1, oom_killer: 1 },
      members: stoppedRecovered
        ? [FIXTURE_LEGACY_BASELESS_SESSION_ID]
        : [FIXTURE_LOCAL_STOPPED_SESSION_ID, FIXTURE_LEGACY_BASELESS_SESSION_ID],
      recoverable: stoppedRecovered ? 0 : 1,
    }],
    ungrouped: [],
  };
}

function candidates(stoppedRecovered: boolean, ids?: readonly string[]): readonly unknown[] {
  const all = [
    {
      session_id: FIXTURE_LOCAL_STOPPED_SESSION_ID,
      name: "Stopped local session",
      agent: "codex",
      cwd: STOPPED_CWD,
      loss_group: LOSS_GROUP_ID,
      loss_detected_at: LOSS_DETECTED_AT,
      loss_message: "the session worker exited",
      outcome: stoppedRecovered ? "not_recoverable" : "would_recover",
      native_session_id: FIXTURE_LOCAL_RECOVERY_ID,
      relaunch: { agent: "codex", cwd: STOPPED_CWD },
    },
    {
      session_id: FIXTURE_LEGACY_BASELESS_SESSION_ID,
      name: "Legacy baseless profile session",
      agent: "legacy-profile",
      cwd: LEGACY_CWD,
      loss_group: LOSS_GROUP_ID,
      loss_detected_at: LOSS_DETECTED_AT,
      loss_message: "the session worker exited",
      outcome: "not_recoverable",
      reason: LEGACY_REASON,
      relaunch: { agent: "legacy-profile", cwd: LEGACY_CWD },
    },
  ];
  return ids === undefined ? all : all.filter((candidate) => ids.includes(candidate.session_id));
}

function unrecoverable(ids: readonly string[]): readonly unknown[] {
  return ids.map((sessionId): unknown => ({
    session_id: sessionId,
    agent: "codex",
    cwd: STOPPED_CWD,
    loss_detected_at: LOSS_DETECTED_AT,
    loss_message: "the session worker exited",
    outcome: "not_recoverable",
    reason: "no_native_session",
    relaunch: { agent: "codex", cwd: STOPPED_CWD },
  }));
}

function isPreflight(params: unknown): boolean {
  return typeof params === "object" && params !== null
    && "preflight" in params && params.preflight === true;
}

function preflightIds(params: unknown): readonly string[] {
  if (typeof params !== "object" || params === null || !("session_ids" in params)) {
    throw new Error("a preflight request names its session_ids");
  }
  const ids = params.session_ids;
  if (!Array.isArray(ids)) {
    throw new Error("a preflight request names its session_ids");
  }
  return ids as readonly string[];
}

function okResponse(request: WireRequest, result: unknown): unknown {
  return { v: PROTOCOL_VERSION, id: request.id, ok: result };
}

function errorResponse(request: WireRequest, code: string): unknown {
  return { v: PROTOCOL_VERSION, id: request.id, err: { class: "daemon", code, msg: code } };
}
