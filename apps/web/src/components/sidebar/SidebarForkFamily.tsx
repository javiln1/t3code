import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import {
  memo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useThreadShell } from "../../state/entities";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useUiStateStore } from "../../uiStateStore";
import type { SidebarThreadSummary } from "../../types";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus as resolveSidebarRowStatus,
  type ThreadListStatus as SidebarThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveSidebarRowAccessibility, resolveThreadLastVisitedAt } from "../Sidebar.logic";
// Used at render only, so the import cycle with the row that renders this family is safe.
import {
  JumpHintBadge,
  RelativeTimeLabel,
  SnoozeMenuButton,
  TopStatusIcon,
} from "./SidebarThreadRow";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";

/** Each open fork adds h-8 plus gap-0.5 (pb-0.5 on the last row). */
export function sidebarFamilyHeightPx(count: number, open: boolean): number {
  return open ? count * 34 : 0;
}

function sidebarFamilyToggleRowId(hqKey: string): string {
  return `forks:${hqKey}`;
}

// The thread row's status icons, colors and words. A listed fork that has stopped waits on the user
// once its reply is read.
const FORK_STATUS: Record<
  SidebarThreadStatus,
  readonly [Parameters<typeof TopStatusIcon>[0]["icon"], string]
> = {
  preparing: ["working", "text-info-foreground"],
  working: ["working", "text-info-foreground"],
  waiting: ["waiting", "text-muted-foreground"],
  approval: ["approval", "text-warning-foreground"],
  input: ["input", "text-indigo-600 dark:text-indigo-300"],
  action: ["action", "text-indigo-600 dark:text-indigo-300"],
  request: ["request", "text-guest-foreground"],
  limited: ["failed", "text-warning-foreground"],
  failed: ["failed", "text-error-foreground"],
  connecting: ["connection", "text-muted-foreground"],
  reconnecting: ["connection", "text-muted-foreground"],
  offline: ["connection", "text-muted-foreground"],
  ready: ["needsYou", "text-warning-foreground"],
};
const FORK_STATUS_LABEL: Record<SidebarThreadStatus, string | Msg> = {
  preparing: msg("Setting up"),
  working: msg({ context: "thread status" })`Working`,
  waiting: msg({ context: "thread status" })`Waiting`,
  approval: msg({ context: "thread status: needs approval" })`Approval`,
  input: msg({ context: "thread status: needs user input" })`Input`,
  action: msg({
    context: "thread status: the agent waits until the user does something outside the thread",
  })`Needs you`,
  request: msg({ context: "thread status: guest request" })`Request`,
  limited: msg({ context: "thread status: usage limited" })`Limited`,
  failed: msg({ context: "thread status" })`Failed`,
  connecting: msg("Connecting"),
  reconnecting: msg("Reconnecting"),
  offline: msg("Offline"),
  ready: msg({ context: "workflow run status: it waits on a person" })`Needs you`,
};
const UNREAD_FORK_STATUS = ["done", "text-success-foreground"] as const;
const UNREAD_FORK_STATUS_LABEL = msg({ context: "thread status" })`Done`;

type ForkRowHandlers = {
  readonly onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onSettle: (threadRef: ScopedThreadRef) => void;
  readonly onSnooze: (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
  ) => void;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly timestampFormat: TimestampFormat;
};

// The toggle comes after the HQ in keyboard order, even though it sits to its left.
export const SidebarForkFamily = memo(function SidebarForkFamily(
  props: ForkRowHandlers & {
    hqKey: string;
    forks: readonly SidebarThreadSummary[];
    open: boolean;
    onToggle: (hqKey: string) => void;
    /** The open thread's key when it is one of these forks. */
    activeKey: string | null;
    revealRef: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
    jumpLabelByKey: ReadonlyMap<string, string> | null;
    inFolder: boolean;
    /** The HQ sits under a thread group's heading, beside the group's connector line. */
    inGroup: boolean;
  },
) {
  const gt = useGT();
  const { hqKey, forks, open } = props;
  const toggleId = sidebarFamilyToggleRowId(hqKey);
  const count = forks.length;
  const forkCountLabel = gt`${plural({ count }, { one: part`${{ count }} fork`, other: part`${{ count }} forks` })}`;
  return (
    <>
      <SharedTooltipTrigger
        label={forkCountLabel}
        render={
          <button
            type="button"
            data-sidebar-row={toggleId}
            data-sidebar-parent={hqKey}
            aria-expanded={open}
            aria-label={forkCountLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              props.onToggle(hqKey);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            className={cn(
              "col-start-1 row-start-1 mt-1 flex h-7 cursor-pointer items-center gap-0.5 self-start rounded-md ps-1.5 text-xs text-sidebar-muted-foreground tabular-nums outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.inGroup ? "pe-1" : "pe-1.5",
              props.inFolder && "ms-6.5",
            )}
          />
        }
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        {count}
      </SharedTooltipTrigger>
      {open ? (
        <ul
          aria-label={gt`Forks`}
          onPointerDown={(event) => event.stopPropagation()}
          className={cn(
            "@container/forks col-span-2 row-start-2 flex min-w-0 flex-col gap-0.5 border-s border-sidebar-border ps-1 pb-0.5",
            // Drop the rail under the toggle chevron so forks nest under their HQ without losing width.
            props.inGroup ? "ms-4" : props.inFolder ? "ms-9.5" : "ms-3",
          )}
        >
          {forks.map((fork) => {
            const key = scopedThreadKey(scopeThreadRef(fork.environmentId, fork.id));
            const isActive = props.activeKey === key;
            return (
              <SidebarForkRow
                key={key}
                thread={fork}
                parentRowId={toggleId}
                isActive={isActive}
                revealRef={isActive ? props.revealRef : undefined}
                jumpLabel={props.jumpLabelByKey?.get(key) ?? null}
                settlementSupported={props.settlementSupported}
                snoozeSupported={props.snoozeSupported}
                timestampFormat={props.timestampFormat}
                onThreadClick={props.onThreadClick}
                onThreadActivate={props.onThreadActivate}
                onContextMenu={props.onContextMenu}
                onSettle={props.onSettle}
                onSnooze={props.onSnooze}
              />
            );
          })}
        </ul>
      ) : null}
    </>
  );
});

const SidebarForkRow = memo(function SidebarForkRow(
  props: ForkRowHandlers & {
    thread: SidebarThreadSummary;
    parentRowId: string;
    isActive: boolean;
    revealRef: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
    jumpLabel: string | null;
  },
) {
  const { onThreadActivate, onThreadClick, onContextMenu, onSettle, onSnooze } = props;
  const gt = useGT();
  const messages = useMessages();
  const thread =
    useThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ?? props.thread;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const intentPrefetch = useThreadIntentPrefetch(threadRef);
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    thread,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.thread !== thread) {
    // oxlint-disable-next-line react/purity -- Reseeds the snooze gate clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeGateClock({ thread, now: new Date().toISOString() });
  }
  const snoozeGateNow = snoozeGateClock.now;
  const snoozeGateExpiryMs = hasQueuedTurnStart(thread, { now: snoozeGateNow })
    ? Date.parse(thread.latestUserMessageAt ?? "") + QUEUED_TURN_START_GRACE_MS
    : Number.NaN;
  const snoozeGateOpensAt =
    Number.isFinite(snoozeGateExpiryMs) && snoozeGateExpiryMs > Date.parse(snoozeGateNow)
      ? snoozeGateExpiryMs + 50
      : null;
  const snoozeGateOpened = useDeadlinePassed(snoozeGateOpensAt);
  if (snoozeGateOpened && snoozeGateOpensAt !== null) {
    setSnoozeGateClock({ thread, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton = props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const showHoverControls = props.settlementSupported || showSnoozeButton;
  const statusThread = { ...thread, lastVisitedAt };
  const status = resolveSidebarRowStatus(statusThread);
  const isUnread = status === "ready" && hasUnseenCompletion(statusThread);
  const [statusIcon, statusClassName] = isUnread ? UNREAD_FORK_STATUS : FORK_STATUS[status];
  const statusLabel = messages(isUnread ? UNREAD_FORK_STATUS_LABEL : FORK_STATUS_LABEL[status]);
  // Only a fork that waits on the user keeps full color and names its status.
  const loud = ["approval", "input", "action", "request", "limited", "failed", "ready"].includes(
    status,
  );
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel,
    projectDisplayName: null,
    isActive: props.isActive,
  });
  const { revealRef } = props;
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onThreadActivate(threadRef);
  };
  const handleSettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onSettle(threadRef);
  };
  const handleSnoozePreset = (preset: Pick<SnoozePreset, "snoozedUntil">) => {
    onSnooze(threadRef, preset);
  };
  const jumpLabel = snoozeMenuOpen ? null : props.jumpLabel;
  return (
    <li className="list-none">
      <div
        ref={
          revealRef ? (row) => (row === null ? undefined : revealRef(row, threadKey)) : undefined
        }
        role="button"
        tabIndex={0}
        data-sidebar-row={threadKey}
        data-sidebar-parent={props.parentRowId}
        data-testid="sidebar-fork-row"
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        className={cn(
          "group/sidebar-fork-row flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : isSelected
              ? "bg-sidebar-row-selected text-sidebar-foreground"
              : loud
                ? "text-sidebar-foreground hover:bg-sidebar-row-hover"
                : "text-secondary-label hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:text-sidebar-foreground",
        )}
        onClick={(event) => onThreadClick(event, threadRef)}
        onKeyDown={handleKeyDown}
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(
            threadRef,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        onPointerEnter={intentPrefetch.onPointerEnter}
        onPointerLeave={intentPrefetch.onPointerLeave}
        onPointerDown={intentPrefetch.onPointerDown}
      >
        <SharedTooltipTrigger label={statusLabel} render={<span className="shrink-0" />}>
          <TopStatusIcon icon={statusIcon} className={cn("size-3.5", statusClassName)} />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          label={thread.title}
          render={<span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)} />}
        >
          {thread.title}
        </SharedTooltipTrigger>
        <span className="group/sidebar-fork-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs">
          <span
            className={cn(
              "flex items-center self-center justify-self-end",
              showHoverControls &&
                "group-has-[:focus-visible]/sidebar-fork-slot:absolute group-has-[:focus-visible]/sidebar-fork-slot:right-0 group-has-[:focus-visible]/sidebar-fork-slot:opacity-0 group-any-hover/sidebar-fork-row:absolute group-any-hover/sidebar-fork-row:right-0 group-any-hover/sidebar-fork-row:opacity-0",
              snoozeMenuOpen && "absolute right-0 opacity-0",
            )}
          >
            {jumpLabel ? (
              <JumpHintBadge label={jumpLabel} />
            ) : loud ? (
              <span
                aria-hidden
                className={cn(
                  "hidden max-w-[5.5rem] shrink-0 truncate text-xs font-medium @min-[11rem]/forks:inline",
                  statusClassName,
                )}
              >
                {statusLabel}
              </span>
            ) : (
              <span className="hidden shrink-0 text-xs text-secondary-label tabular-nums @min-[12rem]/forks:inline">
                <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
              </span>
            )}
          </span>
          {showHoverControls ? (
            <span
              className={cn(
                "pointer-events-none absolute inset-y-0 right-0 -mr-1 flex items-stretch opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-fork-row:pointer-events-auto group-any-hover/sidebar-fork-row:static group-any-hover/sidebar-fork-row:opacity-100",
                snoozeMenuOpen && "pointer-events-auto static opacity-100",
              )}
            >
              {showSnoozeButton ? (
                <SnoozeMenuButton
                  open={snoozeMenuOpen}
                  onOpenChange={setSnoozeMenuOpen}
                  onSnooze={handleSnoozePreset}
                  timestampFormat={props.timestampFormat}
                  environmentId={thread.environmentId}
                  onDismissWoke={null}
                />
              ) : null}
              {props.settlementSupported ? (
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <button
                      type="button"
                      aria-label={gt`Settle thread`}
                      onClick={handleSettleClick}
                      onPointerDown={(event) => event.stopPropagation()}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    />
                  }
                  label={
                    <>
                      <T>Settle thread</T>
                    </>
                  }
                >
                  <CheckIcon className="size-3.5" />
                </SharedTooltipTrigger>
              ) : null}
            </span>
          ) : null}
        </span>
      </div>
    </li>
  );
});
