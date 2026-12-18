import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import type { SidebarThreadSummary } from "../types";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus as resolveSidebarRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { SidebarSection } from "./Sidebar.logic";

export interface SidebarForkFamilies<T> {
  /** Each folded fork's HQ key. */
  readonly hqKeyByForkKey: ReadonlyMap<string, string>;
  /** Each HQ's forks, forks of forks included, in input order. */
  readonly forksByHqKey: ReadonlyMap<string, readonly T[]>;
}

/**
 * Folds each listed fork under its top-most listed ancestor. A fork whose parent is not listed
 * (archived, filtered out, not loaded) stays its own HQ, and so does a thread in a broken chain.
 */
export function groupSidebarForkFamilies<T>(
  threads: readonly T[],
  keyOf: (thread: T) => string,
  forkParentKeyOf: (thread: T) => string | null,
): SidebarForkFamilies<T> {
  const byKey = new Map(threads.map((thread) => [keyOf(thread), thread] as const));
  const hqKeyByForkKey = new Map<string, string>();
  const forksByHqKey = new Map<string, T[]>();
  for (const thread of threads) {
    const key = keyOf(thread);
    const seen = new Set([key]);
    let hqKey = key;
    for (let parentKey = forkParentKeyOf(thread); parentKey !== null && byKey.has(parentKey);) {
      if (seen.has(parentKey)) {
        hqKey = key;
        break;
      }
      seen.add(parentKey);
      hqKey = parentKey;
      parentKey = forkParentKeyOf(byKey.get(parentKey)!);
    }
    if (hqKey === key) continue;
    hqKeyByForkKey.set(key, hqKey);
    const forks = forksByHqKey.get(hqKey);
    if (forks === undefined) forksByHqKey.set(hqKey, [thread]);
    else forks.push(thread);
  }
  return { hqKeyByForkKey, forksByHqKey };
}

type FamilyThread = Parameters<typeof resolveSidebarRowStatus>[0] &
  Pick<
    SidebarThreadSummary,
    | "pendingUserInputAt"
    | "settledOverride"
    | "settledAt"
    | "snoozedAt"
    | "snoozedUntil"
    | "pinnedAt"
    | "interactionMode"
    | "hasActionableProposedPlan"
  > & {
    readonly source?: Pick<SidebarThreadSummary["source"], "pendingRuntimeRequest">;
  };

function timestampMs(value: string | null | undefined): number | null {
  const ms = value == null ? Number.NaN : Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * When a thread began needing the user: a question or approval it waits on, or a finished reply
 * or failure they have not read. One without a date of its own (a subagent's request, a guest)
 * is always new, as it always wakes a snoozed thread. Null when it needs nothing.
 */
function sidebarFamilyCallAt(thread: FamilyThread): number | null {
  if (thread.pendingSubagentRequest != null || (thread.pendingGuestMessageCount ?? 0) > 0) {
    return Number.POSITIVE_INFINITY;
  }
  const status = resolveSidebarRowStatus(thread);
  const at = (value: string | null | undefined) => timestampMs(value) ?? Number.POSITIVE_INFINITY;
  if (status === "approval") {
    const request = thread.source?.pendingRuntimeRequest;
    return request != null && request.kind !== "user_input"
      ? DateTime.toEpochMillis(request.createdAt)
      : at(null);
  }
  if (status === "input" || status === "action") return at(thread.pendingUserInputAt);
  if (status === "failed" || status === "limited") {
    // Dated as the snooze wake dates a failure, which counts an undated one as old.
    const run = thread.latestRun;
    const failedAt = run?.status === "failed" ? run.completedAt : thread.runtime?.updatedAt;
    return timestampMs(failedAt) ?? Number.NEGATIVE_INFINITY;
  }
  return status === "ready" && hasUnseenCompletion(thread)
    ? at(thread.latestRun?.completedAt)
    : null;
}

/** A settled or snoozed fork leaves its family's rows until it wakes or needs the user again. */
function isSidebarForkActive<T extends FamilyThread>(
  fork: T,
  isSnoozed?: (thread: T) => boolean,
): boolean {
  if (isSnoozed?.(fork)) return false;
  if (fork.settledOverride !== "settled") return true;
  const callAt = sidebarFamilyCallAt(fork);
  const settledAt = timestampMs(fork.settledAt);
  return callAt !== null && (settledAt === null || callAt > settledAt);
}

function isSidebarHqQuiet(hq: FamilyThread, now: string): boolean {
  if (resolveSidebarRowStatus(hq) !== "ready" || hasUnseenCompletion(hq)) return false;
  if (hq.interactionMode === "plan" && hq.hasActionableProposedPlan) return false;
  if (hq.settledOverride === "settled") return true;
  const wokeAt = timestampMs(threadWokeAt(hq, { now }));
  if (wokeAt === null) return true;
  const visitedAt = timestampMs(hq.lastVisitedAt);
  return visitedAt !== null && visitedAt >= wokeAt;
}

/** A snoozed HQ parks the whole family until a fork asks, fails or replies after the snooze. */
export function placeSidebarForkFamily<T extends FamilyThread>(input: {
  readonly hq: T;
  readonly now: string;
  /** Where the HQ sits on its own, by the sidebar's usual rules. */
  readonly hqSection: SidebarSection;
  readonly forks: readonly T[];
  readonly isWorking: (thread: T) => boolean;
  readonly isSnoozed?: (thread: T) => boolean;
  readonly workingShelfEnabled: boolean;
}) {
  const { hq, hqSection, isWorking, isSnoozed } = input;
  const active = input.forks.filter((fork) => isSidebarForkActive(fork, isSnoozed));
  const workingForks: T[] = [];
  if (active.length === 0) {
    return { section: hqSection, rowForks: active, workingForks, waitingOnForks: false };
  }
  let section = hqSection;
  if (section === "snoozed") {
    // The HQ's own wake-ups follow the usual snooze rules. An undated request wakes a working
    // fork too, as it wakes a lone thread; a woken family then sits where it would awake.
    const snoozedAt = timestampMs(hq.snoozedAt) ?? Number.NEGATIVE_INFINITY;
    const wakes = (fork: T) => {
      const callAt = sidebarFamilyCallAt(fork);
      return (
        callAt !== null &&
        callAt > snoozedAt &&
        (callAt === Number.POSITIVE_INFINITY || !isWorking(fork))
      );
    };
    if (!active.some(wakes)) {
      return { section, rowForks: active, workingForks, waitingOnForks: false };
    }
    section = hq.pinnedAt != null ? "pinned" : "active";
  }

  const rowForks: T[] = [];
  for (const fork of active) {
    // A guest can ask for attention while the run continues.
    if (input.workingShelfEnabled && isWorking(fork) && !fork.pendingGuestMessageCount) {
      workingForks.push(fork);
    } else {
      rowForks.push(fork);
    }
  }
  if (
    section === "settled" ||
    (section === "working" && (rowForks.length > 0 || hq.pendingGuestMessageCount))
  ) {
    section = "active";
  }
  // A quiet HQ is labelled as waiting on its forks, and follows them into Working unless pinned.
  const waitingOnForks =
    rowForks.length === 0 && workingForks.length > 0 && isSidebarHqQuiet(hq, input.now);
  if (waitingOnForks && section === "active") section = "working";
  // When the HQ itself sits in Working, fold its running forks under it instead of listing siblings.
  if (section === "working" && workingForks.length > 0) {
    return { section, rowForks: workingForks, workingForks: [], waitingOnForks };
  }
  return { section, rowForks, workingForks, waitingOnForks };
}

/** The latest inbox moment among a family's forks, by the inbox's own sort, so a fork lifts it. */
export function sidebarFamilyInboxAt<
  T extends Pick<SidebarThreadSummary, "createdAt" | "unsettledAt" | "latestRun">,
>(forks: readonly T[], returnedAt: (thread: T) => number | undefined): number {
  let latest = 0;
  for (const fork of forks) {
    latest = Math.max(
      latest,
      toSortableTimestamp(fork.createdAt) ?? 0,
      toSortableTimestamp(fork.unsettledAt ?? undefined) ?? 0,
      toSortableTimestamp(fork.latestRun?.requestedAt ?? undefined) ?? 0,
      toSortableTimestamp(fork.latestRun?.completedAt ?? undefined) ?? 0,
      returnedAt(fork) ?? 0,
    );
  }
  return latest;
}

const SIDEBAR_FAMILY_RANKS = ["call", "done", "needs-you", "working", "idle"] as const;
type SidebarFamilyRank = (typeof SIDEBAR_FAMILY_RANKS)[number];

/** Most urgent first. "needs-you" is a thread that has stopped with its reply read. */
function resolveSidebarFamilyRank(
  thread: Parameters<typeof resolveSidebarRowStatus>[0],
): SidebarFamilyRank {
  switch (resolveSidebarRowStatus(thread)) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "failed":
    case "limited":
      return "call";
    case "ready":
      return hasUnseenCompletion(thread) ? "done" : "needs-you";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
    default:
      return "idle";
  }
}

/**
 * The active fork whose status a folded HQ card shows, or null when the HQ's own ranks highest.
 * A stopped HQ is only quiet: just a fork waits on the user for having stopped.
 */
export function pickSidebarFamilyStatusSource<
  T extends Parameters<typeof resolveSidebarRowStatus>[0],
>(hq: T, forks: readonly T[]): T | null {
  const hqRank = resolveSidebarFamilyRank(hq);
  let rank = SIDEBAR_FAMILY_RANKS.indexOf(hqRank === "needs-you" ? "idle" : hqRank);
  let source: T | null = null;
  for (const fork of forks) {
    const forkRank = SIDEBAR_FAMILY_RANKS.indexOf(resolveSidebarFamilyRank(fork));
    if (forkRank < rank) {
      rank = forkRank;
      source = fork;
    }
  }
  return source;
}

/**
 * What the Lineage panel says of a fork in place of its run status: Settled once it is finished,
 * Needs you once it has stopped and is not. Null for other threads and stronger statuses. Read
 * from the raw shell by the sidebar's rule: a settled fork is active again when a question or an
 * unread reply came after the settle.
 */
export function resolveLineageForkLabel(
  thread: OrchestrationV2ThreadShell | null | undefined,
  nowMs?: number,
): "settled" | "snoozed" | "needs-you" | "waiting" | null {
  // Side chats and workflow steps are forks that live inside another view.
  if (thread?.lineage.relationshipToParent !== "fork" || !isListedThreadLineage(thread.lineage)) {
    return null;
  }
  const ms = (value: DateTime.Utc | null | undefined) =>
    value == null ? null : DateTime.toEpochMillis(value);
  const settledAt = ms(thread.settledAt) ?? Number.NEGATIVE_INFINITY;
  // A stopped run leaves no reply to read.
  const completedAt = ["cancelled", "interrupted"].includes(thread.status)
    ? null
    : ms(thread.latestRunCompletedAt);
  const visitedAt = ms(thread.lastVisitedAt);
  const requestAt = ms(thread.pendingRuntimeRequest?.createdAt);
  const newSinceSettle =
    (requestAt !== null && requestAt > settledAt) ||
    (completedAt !== null &&
      completedAt > settledAt &&
      visitedAt !== null &&
      completedAt > visitedAt);
  // A question or approval keeps the run "running" in Lineage, but it waits on the user.
  if (thread.pendingRuntimeRequest != null) return "needs-you";
  if (thread.settledOverride === "settled" && !newSinceSettle) return "settled";
  const snoozedUntil = ms(thread.snoozedUntil);
  const snoozedAt = ms(thread.snoozedAt);
  const failedAt = thread.status === "failed" ? ms(thread.latestRunCompletedAt) : null;
  const failedSinceSnooze = failedAt !== null && (snoozedAt === null || failedAt > snoozedAt);
  if (snoozedUntil !== null && nowMs !== undefined && snoozedUntil > nowMs && !failedSinceSnooze) {
    return "snoozed";
  }
  // Parked on its own background work, as the sidebar's "Waiting" reads it.
  if (
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) &&
    thread.status !== "failed"
  ) {
    return "waiting";
  }
  const stopped =
    thread.activityRunStatus == null &&
    thread.pendingRuntimeRequest == null &&
    ["completed", "cancelled", "interrupted", "idle"].includes(thread.status);
  return stopped ? "needs-you" : null;
}

/** A family is open when the user opened it, or holds the open fork until they close it there. */
export function isSidebarFamilyOpen(input: {
  readonly openKeys: readonly string[];
  readonly hqKey: string;
  /** The HQ of the open thread, when that thread is a fork. */
  readonly routeHqKey: string | null;
  readonly closedOnRoute: boolean;
}): boolean {
  return (
    input.openKeys.includes(input.hqKey) ||
    (input.routeHqKey === input.hqKey && !input.closedOnRoute)
  );
}

/** Each family the user opened, kept only while its HQ is still listed. */
export function toggleSidebarOpenFamilies(
  openKeys: readonly string[],
  hqKey: string,
  open: boolean,
  isListed: (hqKey: string) => boolean,
): string[] {
  const kept = openKeys.filter((key) => key !== hqKey && isListed(key));
  return open ? [...kept, hqKey] : kept;
}
