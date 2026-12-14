import { connectTcp } from "@pohunek/sdk";
import { PROTOCOL_VERSION } from "@pohunek/protocol";
import { expect, test } from "./fixtures";
import {
  FIXTURE_LEGACY_BASELESS_SESSION_ID,
  FIXTURE_LOCAL_HOST,
  FIXTURE_LOCAL_RECOVERY_ID,
  FIXTURE_LOCAL_STOPPED_SESSION_ID,
} from "../../scripts/fixture-stack";

// The pinned daemon predates `session.loss_groups`, so the control channel is
// answered here: `host.inspect` advertises the capability, the group reports
// the two lost sessions, and `session.resume` still reaches the real daemon.
const LOSS_GROUP_ID = "lg-01J9FIXTURELOSSGROUP";
const LOSS_DETECTED_AT = "2026-07-22T12:00:00Z";
const STOPPED_CWD = "/tmp/pohunek-testkit/local-stopped";
const LEGACY_CWD = "/tmp/pohunek-testkit/legacy";
const LEGACY_REASON = "agent_base_unknown";

interface WireRequest {
  readonly id: string;
  readonly method: string;
  readonly params?: unknown;
}

test("recovers a lost group in place from the host recovery banner", async ({ page, stack }) => {
  const resumed: unknown[] = [];
  let stoppedRecovered = false;

  await page.routeWebSocket("**/*", (socket): void => {
    const server = socket.connectToServer();
    // Each control socket serves one host; the local one is the only host whose
    // capability and loss groups are answered here.
    let local = false;

    socket.onMessage((message): void => {
      if (typeof message !== "string") {
        server.send(message);
        return;
      }
      const request = JSON.parse(message) as WireRequest;
      if (request.method === "session.resume") {
        // The daemon now holds the resumed session, so the group loses one member.
        resumed.push(request.params);
        stoppedRecovered = true;
      }
      if (request.method === "session.loss_groups" && local) {
        socket.send(JSON.stringify(okResponse(request, lossGroups(request.params, stoppedRecovered))));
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
              && entry.id === FIXTURE_LOCAL_STOPPED_SESSION_ID);
        } else if (local && typeof response.ok === "object" && response.ok !== null && !Array.isArray(response.ok)) {
          Object.assign(response.ok, { session_loss_groups_supported: true });
        }
        socket.send(JSON.stringify(response));
        return;
      }
      socket.send(message);
    });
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
    expect(resumed).toEqual([]);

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
    expect(resumed).toEqual([FIXTURE_LOCAL_STOPPED_SESSION_ID]);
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

interface LossGroupWire {
  readonly groups: readonly unknown[];
  readonly ungrouped: readonly string[];
  readonly members?: readonly unknown[];
}

function lossGroups(params: unknown, stoppedRecovered: boolean): LossGroupWire {
  const preflight = typeof params === "object"
    && params !== null
    && "preflight" in params
    && params.preflight === true;
  if (preflight) {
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

function candidates(stoppedRecovered: boolean): readonly unknown[] {
  return [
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
}

function okResponse(request: WireRequest, result: unknown): unknown {
  return { v: PROTOCOL_VERSION, id: request.id, ok: result };
}
