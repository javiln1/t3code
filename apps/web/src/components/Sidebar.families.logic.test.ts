import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import type { Thread } from "../types";
import {
  groupSidebarForkFamilies,
  isSidebarFamilyOpen,
  pickSidebarFamilyStatusSource,
  placeSidebarForkFamily,
  resolveLineageForkLabel,
  sidebarFamilyInboxAt,
  toggleSidebarOpenFamilies,
} from "./Sidebar.families.logic";
import type { SidebarSection } from "./Sidebar.logic";

const AT = (minute: number) => `2026-11-30T10:${String(minute).padStart(2, "0")}:00.000Z`;

function thread(
  id: string,
  overrides: Partial<Thread> & { forkOf?: string; approvalAt?: string } = {},
): Thread {
  const { forkOf, approvalAt, ...rest } = overrides;
  const shell = makeThreadFixture({
    id: ThreadId.make(id),
    title: id,
    createdAt: AT(0),
    // The fixture reads a finished run as an idle runtime, which counts as background work.
    runtime: null,
    // A fresh thread has been read: only a state below makes it want the user.
    lastVisitedAt: AT(59),
    lineage: {
      rootThreadId: ThreadId.make(forkOf ?? id),
      parentThreadId: forkOf === undefined ? null : ThreadId.make(forkOf),
      relationshipToParent: forkOf === undefined ? null : "fork",
    },
    ...rest,
  });
  if (approvalAt === undefined) return shell;
  return {
    ...shell,
    hasPendingApprovals: true,
    source: {
      ...shell.source,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request-1"),
        kind: "dynamic_tool_call",
        createdAt: DateTime.makeUnsafe(approvalAt),
      },
    },
  };
}

const run = (status: "running" | "completed" | "failed", completedAt: string | null = null) => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: AT(1),
  startedAt: AT(1),
  completedAt,
  assistantMessageId: null,
});

const runtime = (status: "running" | "failed") => ({
  status,
  activeRunId: status === "running" ? RunId.make("run-1") : null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: AT(1),
});

/** States a family member can be in. */
const working = { runtime: runtime("running"), latestRun: run("running") };
const finishedUnread = (minute: number) => ({
  latestRun: run("completed", AT(minute)),
  lastVisitedAt: AT(0),
});
const stopped = (minute: number) => ({ latestRun: run("completed", AT(minute)) });
const failed = (minute: number) => ({
  runtime: runtime("failed"),
  latestRun: run("failed", AT(minute)),
  lastVisitedAt: AT(0),
});
const asking = (minute: number) => ({ hasPendingUserInput: true, pendingUserInputAt: AT(minute) });
const approval = { hasPendingApprovals: true };
const settledBy = (minute: number) => ({
  settledOverride: "settled" as const,
  settledAt: AT(minute),
});
const snoozedBy = (minute: number) => ({
  snoozedAt: AT(minute),
  snoozedUntil: "2099-01-01T00:00:00.000Z",
});
const fork = (id: string, state: Partial<Thread> & { approvalAt?: string } = {}) =>
  thread(id, { forkOf: "hq", ...state });

function place(
  hqSection: SidebarSection,
  hq: Thread,
  forks: readonly Thread[],
  options: { workingShelfEnabled?: boolean; isWorking?: (thread: Thread) => boolean } = {},
) {
  const result = placeSidebarForkFamily({
    now: AT(59),
    hq,
    hqSection,
    forks,
    isWorking: options.isWorking ?? isThreadWorking,
    workingShelfEnabled: options.workingShelfEnabled ?? true,
  });
  return { section: result.section, rows: result.rowForks.map((row) => row.id as string) };
}
const sectionOf = (...args: Parameters<typeof place>) => place(...args).section;
const waitsOnForks = (hqSection: SidebarSection, hq: Thread, forks: readonly Thread[]) =>
  placeSidebarForkFamily({
    now: AT(59),
    hq,
    hqSection,
    forks,
    isWorking: isThreadWorking,
    workingShelfEnabled: true,
  }).waitingOnForks;

describe("groupSidebarForkFamilies", () => {
  const group = (threads: readonly Thread[]) => {
    const families = groupSidebarForkFamilies(
      threads,
      (t) => t.id,
      (t) => (t.lineage.relationshipToParent === "fork" ? t.lineage.parentThreadId : null),
    );
    return {
      hqOf: Object.fromEntries(families.hqKeyByForkKey),
      forks: Object.fromEntries(
        [...families.forksByHqKey].map(([hq, forks]) => [hq, forks.map((f) => f.id)]),
      ),
    };
  };

  it("folds forks, and forks of forks, under their top-most listed ancestor", () => {
    expect(
      group([thread("hq"), fork("f1"), thread("solo"), thread("f2", { forkOf: "f1" })]),
    ).toEqual({ hqOf: { f1: "hq", f2: "hq" }, forks: { hq: ["f1", "f2"] } });
  });

  it("keeps a fork whose parent is not listed as its own HQ, and survives a cycle", () => {
    expect(
      group([
        thread("orphan", { forkOf: "archived-hq" }),
        thread("child", { forkOf: "orphan" }),
        thread("a", { forkOf: "b" }),
        thread("b", { forkOf: "a" }),
      ]),
    ).toEqual({ hqOf: { child: "orphan" }, forks: { orphan: ["child"] } });
  });
});

describe("placeSidebarForkFamily: which forks are active", () => {
  it("lists unsettled forks, and drops settled ones until something new needs the user", () => {
    expect(
      place("active", thread("hq"), [
        fork("open", stopped(5)),
        fork("done", { ...finishedUnread(5), ...settledBy(10) }),
      ]).rows,
    ).toEqual(["open"]);
    // A settled fork rejoins when it asks, fails or finishes after its settle.
    for (const state of [{ approvalAt: AT(20) }, asking(20), failed(20), finishedUnread(20)]) {
      expect(place("active", thread("hq"), [fork("back", { ...state, ...settledBy(10) })])).toEqual(
        { section: "active", rows: ["back"] },
      );
    }
  });
});

describe("placeSidebarForkFamily: where a family sits", () => {
  it("rule 1: a pinned HQ keeps the family in Pinned, whatever its forks do", () => {
    const hq = thread("hq", { pinnedAt: AT(0) });
    for (const state of [approval, working, stopped(5)]) {
      expect(sectionOf("pinned", hq, [fork("f", state)])).toBe("pinned");
    }
  });

  it("rule 2: a snoozed HQ keeps the family snoozed until something new needs the user", () => {
    const hq = thread("hq", snoozedBy(10));
    // Working, stopped, or already waiting when the user snoozed: all stay parked.
    for (const state of [
      working,
      stopped(5),
      asking(5),
      finishedUnread(5),
      { approvalAt: AT(5) },
    ]) {
      expect(sectionOf("snoozed", hq, [fork("f", state)])).toBe("snoozed");
    }
    for (const state of [asking(20), finishedUnread(20), failed(20), { approvalAt: AT(20) }]) {
      expect(sectionOf("snoozed", hq, [fork("f", state)])).toBe("active");
    }
    // A subagent's approval or a guest has no date of its own; like a lone thread's, it wakes.
    for (const state of [
      { pendingSubagentRequest: "approval" as const },
      { pendingGuestMessageCount: 1 },
    ]) {
      expect(sectionOf("snoozed", hq, [fork("f", { ...state, updatedAt: AT(5) })])).toBe("active");
    }
    // Even behind an older question.
    expect(
      sectionOf("snoozed", hq, [fork("f", { ...asking(5), pendingGuestMessageCount: 1 })]),
    ).toBe("active");
    // A guest needs attention even while the fork is running.
    expect(place("snoozed", hq, [fork("f", { ...working, pendingGuestMessageCount: 1 })])).toEqual({
      section: "active",
      rows: ["f"],
    });
    // An undated failure counts as old.
    const undatedFailure = {
      runtime: runtime("failed"),
      latestRun: run("failed"),
      lastVisitedAt: AT(0),
    };
    expect(sectionOf("snoozed", hq, [fork("f", undatedFailure)])).toBe("snoozed");
    // A runtime failure without a failed run is dated by the runtime.
    const runtimeFailed = (minute: number) =>
      fork("f", { runtime: { ...runtime("failed"), updatedAt: AT(minute) } });
    expect(sectionOf("snoozed", hq, [runtimeFailed(5)])).toBe("snoozed");
    expect(sectionOf("snoozed", hq, [runtimeFailed(20)])).toBe("active");
    // A snoozed pinned HQ wakes back into Pinned.
    expect(
      sectionOf("snoozed", thread("hq", { ...snoozedBy(10), pinnedAt: AT(0) }), [
        fork("f", asking(20)),
      ]),
    ).toBe("pinned");
  });

  it("rule 3: an active fork that needs the user brings the family to the inbox", () => {
    for (const hqSection of ["active", "working", "settled"] as const) {
      for (const state of [approval, asking(5), failed(5), finishedUnread(5), stopped(5)]) {
        expect(sectionOf(hqSection, thread("hq"), [fork("f", state), fork("busy", working)])).toBe(
          "active",
        );
      }
    }
    // The HQ's own unread reply outranks a fork still working.
    expect(sectionOf("active", thread("hq", finishedUnread(5)), [fork("f", working)])).toBe(
      "active",
    );
  });

  it("puts the HQ in Working only while all active forks are there", () => {
    const busy = fork("busy", working);
    const grace = fork("grace", finishedUnread(5));
    const asks = fork("asks", asking(5));
    for (const hqSection of ["active", "pinned", "working", "settled"] as const) {
      const result = placeSidebarForkFamily({
        now: AT(59),
        hq: thread("hq"),
        hqSection,
        forks: [busy, grace, asks],
        isWorking: (t) => t === grace || isThreadWorking(t),
        workingShelfEnabled: true,
      });
      expect(result.section).toBe(hqSection === "pinned" ? "pinned" : "active");
      expect(result.rowForks).toEqual([asks]);
      expect(result.workingForks).toEqual([busy, grace]);
    }
    expect(place("working", thread("hq", working), [busy])).toEqual({
      section: "working",
      rows: ["busy"],
    });
    expect(
      sectionOf("working", thread("hq", { ...working, pendingGuestMessageCount: 1 }), [busy]),
    ).toBe("active");
    // A quiet HQ waits there on its forks; a busy one keeps its own status. Both fold their running forks.
    const busyToo = fork("busy-too", working);
    for (const hq of [thread("hq"), thread("hq", stopped(5))]) {
      expect(place("active", hq, [busy, busyToo])).toEqual({
        section: "working",
        rows: ["busy", "busy-too"],
      });
      expect(waitsOnForks("active", hq, [busy, busyToo])).toBe(true);
    }
    // A failure woke this HQ early and the user has already seen it.
    const readWake = thread("hq", { ...snoozedBy(1), ...failed(5), lastVisitedAt: AT(6) });
    expect(sectionOf("active", readWake, [busy])).toBe("working");
    expect(waitsOnForks("working", thread("hq", working), [busy])).toBe(false);
    // Reopening a fork can leave its HQ settled.
    expect(sectionOf("settled", thread("hq", settledBy(2)), [busy])).toBe("working");
    // Anything the HQ wants from the user keeps it in the inbox.
    for (const state of [
      finishedUnread(5),
      failed(5),
      asking(5),
      approval,
      { pendingGuestMessageCount: 1 },
      { pendingSubagentRequest: "approval" as const },
      { interactionMode: "plan" as const, hasActionableProposedPlan: true },
      { snoozedAt: AT(1), snoozedUntil: AT(2), lastVisitedAt: AT(0) },
    ]) {
      expect(sectionOf("active", thread("hq", state), [busy])).toBe("active");
    }
    // A group changes nothing. A pinned HQ stays put, but still says what it waits on.
    const grouped = thread("hq", { group: { id: "g", name: "Group" } });
    expect(sectionOf("active", grouped, [busy])).toBe("working");
    expect(waitsOnForks("active", grouped, [busy])).toBe(true);
    expect(waitsOnForks("pinned", thread("hq", { pinnedAt: AT(0) }), [busy])).toBe(true);
    expect(
      waitsOnForks("pinned", thread("hq", { pinnedAt: AT(0), ...finishedUnread(5) }), [busy]),
    ).toBe(false);
    expect(waitsOnForks("pinned", thread("hq", { pinnedAt: AT(0) }), [busy, asks])).toBe(false);
    expect(place("active", thread("hq"), [busy], { workingShelfEnabled: false })).toEqual({
      section: "active",
      rows: ["busy"],
    });
  });

  it("rule 5: otherwise the family sits where the HQ would on its own", () => {
    // Every fork settled, and the HQ settled on its own: the family is finished.
    expect(
      place("settled", thread("hq", { ...stopped(5), ...settledBy(5) }), [
        fork("f1", { ...stopped(6), ...settledBy(7) }),
        fork("f2", { ...stopped(6), ...settledBy(8) }),
      ]),
    ).toEqual({ section: "settled", rows: [] });
    // Settling the HQ settles its forks with it, so a fork still working stays out of sight.
    expect(
      place("settled", thread("hq", settledBy(10)), [fork("f", { ...working, ...settledBy(10) })]),
    ).toEqual({ section: "settled", rows: [] });
    expect(place("active", thread("hq"), [fork("f", { ...stopped(5), ...settledBy(9) })])).toEqual({
      section: "active",
      rows: [],
    });
  });
});

describe("pickSidebarFamilyStatusSource", () => {
  const pick = (hq: Thread, forks: readonly Thread[]) =>
    pickSidebarFamilyStatusSource(hq, forks)?.id ?? null;

  it("shows the most urgent: a call, then unread Done, then Needs you, then Working", () => {
    const busy = fork("busy", working);
    const idle = fork("idle", stopped(5));
    const done = fork("done", finishedUnread(5));
    const asks = fork("asks", asking(5));
    const broke = fork("broke", failed(5));
    expect(pick(thread("hq"), [busy, idle, done, asks])).toBe("asks");
    expect(pick(thread("hq"), [busy, idle, done, broke])).toBe("broke");
    expect(pick(thread("hq"), [busy, idle, done])).toBe("done");
    expect(pick(thread("hq"), [busy, idle])).toBe("idle");
    expect(pick(thread("hq"), [busy])).toBe("busy");
  });

  it("keeps the HQ's own status when it ranks as high", () => {
    expect(pick(thread("hq", asking(5)), [fork("asks", approval)])).toBeNull();
    expect(pick(thread("hq", working), [fork("busy", working)])).toBeNull();
    expect(pick(thread("hq", finishedUnread(5)), [fork("idle", stopped(5))])).toBeNull();
  });
});

describe("resolveLineageForkLabel", () => {
  const label = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
    resolveLineageForkLabel({
      ...fork("f").source,
      status: "completed",
      latestRunId: RunId.make("run-1"),
      latestRunCompletedAt: DateTime.makeUnsafe(AT(5)),
      lastVisitedAt: DateTime.makeUnsafe(AT(59)),
      ...overrides,
    });
  const settled = { settledOverride: "settled" as const, settledAt: DateTime.makeUnsafe(AT(10)) };

  it("names a finished fork Settled and a stopped one Needs you", () => {
    expect(label(settled)).toBe("settled");
    expect(label()).toBe("needs-you");
    expect(label({ status: "interrupted" })).toBe("needs-you");
    // A reply the user has not read, after the settle, makes it active again.
    const replied = { latestRunCompletedAt: DateTime.makeUnsafe(AT(20)) };
    expect(label({ ...settled, ...replied, lastVisitedAt: DateTime.makeUnsafe(AT(0)) })).toBe(
      "needs-you",
    );
    expect(label({ ...settled, ...replied })).toBe("settled");
    // A run stopped after the settle leaves no reply.
    const unread = { ...settled, ...replied, lastVisitedAt: DateTime.makeUnsafe(AT(0)) };
    expect(label({ ...unread, status: "interrupted" })).toBe("settled");
  });

  it("names a running fork with a question or approval waiting Needs you", () => {
    const pendingRuntimeRequest = {
      id: RuntimeRequestId.make("request-1"),
      kind: "user_input" as const,
      createdAt: DateTime.makeUnsafe(AT(30)),
    };
    expect(label({ status: "running", activityRunStatus: "running", pendingRuntimeRequest })).toBe(
      "needs-you",
    );
    expect(label({ ...settled, status: "running", pendingRuntimeRequest })).toBe("needs-you");
  });

  it("names a fork parked on its own worker Waiting, not Needs you", () => {
    const pendingBackgroundTasks = [{ taskId: "worker-1", kind: "subagent" as const }];
    expect(label({ pendingBackgroundTasks })).toBe("waiting");
    expect(label({ ...settled, pendingBackgroundTasks })).toBe("settled");
  });

  it("leaves a snoozed fork out of active rows until it wakes", () => {
    const snoozedFork = fork("snoozed", { ...stopped(10), ...snoozedBy(10) });
    const placed = placeSidebarForkFamily({
      now: AT(59),
      hq: thread("hq", settledBy(0)),
      hqSection: "settled",
      forks: [snoozedFork],
      isWorking: () => false,
      isSnoozed: (t) => t.id === snoozedFork.id,
      workingShelfEnabled: true,
    });
    expect(placed.rowForks).toEqual([]);
    expect(placed.section).toBe("settled");

    const woken = placeSidebarForkFamily({
      now: AT(59),
      hq: thread("hq", settledBy(0)),
      hqSection: "settled",
      forks: [snoozedFork],
      isWorking: () => false,
      isSnoozed: () => false,
      workingShelfEnabled: true,
    });
    expect(woken.rowForks.map((f) => f.id)).toEqual([snoozedFork.id]);
    expect(woken.section).toBe("active");
  });

  it("leaves working and failed forks, subagents and side chats to their usual words", () => {
    expect(label({ status: "running" })).toBeNull();
    expect(label({ status: "failed" })).toBeNull();
    const { lineage } = fork("f");
    expect(label({ lineage: { ...lineage, relationshipToParent: "subagent" } })).toBeNull();
    expect(label({ lineage: { ...lineage, sideChat: true } })).toBeNull();
  });

  it("names a snoozed fork Snoozed while its timer is active", () => {
    const snoozed = {
      snoozedAt: DateTime.makeUnsafe(AT(10)),
      snoozedUntil: DateTime.makeUnsafe(AT(40)),
    };
    expect(
      resolveLineageForkLabel(
        {
          ...fork("f").source,
          status: "completed",
          activityRunStatus: null,
          latestRunId: RunId.make("run-1"),
          latestRunCompletedAt: DateTime.makeUnsafe(AT(5)),
          lastVisitedAt: DateTime.makeUnsafe(AT(59)),
          ...snoozed,
        },
        Date.parse(AT(20)),
      ),
    ).toBe("snoozed");
    expect(
      resolveLineageForkLabel(
        {
          ...fork("f").source,
          status: "completed",
          activityRunStatus: null,
          latestRunId: RunId.make("run-1"),
          latestRunCompletedAt: DateTime.makeUnsafe(AT(5)),
          lastVisitedAt: DateTime.makeUnsafe(AT(59)),
          ...snoozed,
        },
        Date.parse(AT(45)),
      ),
    ).toBe("needs-you");
  });
});

describe("sidebarFamilyInboxAt", () => {
  it("lifts a family by its latest fork activity", () => {
    const forks = [fork("old"), fork("new", stopped(30))];
    expect(sidebarFamilyInboxAt(forks, () => undefined)).toBe(Date.parse(AT(30)));
    expect(sidebarFamilyInboxAt(forks, () => Date.parse(AT(40)))).toBe(Date.parse(AT(40)));
  });
});

describe("family open state", () => {
  const open = (openKeys: readonly string[], routeHqKey: string | null, closedOnRoute = false) =>
    isSidebarFamilyOpen({ openKeys, hqKey: "hq", routeHqKey, closedOnRoute });

  it("is folded by default and remembers what the user opened", () => {
    expect(open([], null)).toBe(false);
    const opened = toggleSidebarOpenFamilies([], "hq", true, () => true);
    expect(open(opened, null)).toBe(true);
    expect(
      open(
        toggleSidebarOpenFamilies(opened, "hq", false, () => true),
        null,
      ),
    ).toBe(false);
  });

  it("opens the family of the open fork until the user closes it there", () => {
    expect(open([], "hq")).toBe(true);
    expect(open([], "hq", true)).toBe(false);
    expect(open([], "other-hq")).toBe(false);
  });

  it("forgets families whose HQ is gone", () => {
    expect(
      toggleSidebarOpenFamilies(["gone", "kept"], "hq", true, (key) => key !== "gone"),
    ).toEqual(["kept", "hq"]);
  });
});
