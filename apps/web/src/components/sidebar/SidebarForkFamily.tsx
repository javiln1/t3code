import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react";
import { ChevronRightIcon, GitForkIcon } from "lucide-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { useThreadShell } from "../../state/entities";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import type { SidebarThreadSummary } from "../../types";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  resolveThreadListRowStatus as resolveSidebarRowStatus,
  type ThreadListStatus as SidebarThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveSidebarRowAccessibility } from "../Sidebar.logic";
// Used at render only, so the import cycle with the row that renders this family is safe.
import { JumpHintBadge, RelativeTimeLabel, TopStatusIcon } from "./SidebarThreadRow";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";

/** The block's rendered height in px (h-7 line, h-8 rows, gap-0.5, pb-0.5), for content-visibility hints. */
export function sidebarFamilyHeightPx(count: number, open: boolean): number {
  if (count === 0) return 0;
  return 28 + 2 + (open ? count * 34 - 2 : 0);
}

function sidebarFamilyToggleRowId(hqKey: string): string {
  return `forks:${hqKey}`;
}

const NEEDS_YOU = msg({ context: "workflow run status: it waits on a person" })`Needs you`;

// The thread row's status icons, colors and words. A listed fork that has stopped waits on the user.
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
  ready: NEEDS_YOU,
};

type ForkRowHandlers = {
  readonly onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
};

/**
 * The quiet "N forks" line under an HQ, and its forks as one-line rows on a rail when open.
 * Pointer presses stop here, so a fork never drags its HQ.
 */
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
    /** Under a folder row, whose title sits past the folder's chevron and icon. */
    inFolder: boolean;
  },
) {
  const gt = useGT();
  const { hqKey, forks, open } = props;
  const toggleId = sidebarFamilyToggleRowId(hqKey);
  const count = forks.length;
  const forkCountLabel = gt`${plural({ count }, { one: part`${{ count }} fork`, other: part`${{ count }} forks` })}`;
  return (
    <div
      className={cn("flex flex-col pb-0.5", props.inFolder && "ps-7")}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        data-sidebar-row={toggleId}
        data-sidebar-parent={hqKey}
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          props.onToggle(hqKey);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        // ms-1.5 plus px-1 lines the chevron up with the card's project icon.
        className="ms-1.5 flex h-7 w-fit cursor-pointer items-center gap-1.5 rounded-md px-1 text-xs text-sidebar-muted-foreground tabular-nums outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <GitForkIcon aria-hidden className="size-3 shrink-0" />
        {forkCountLabel}
      </button>
      {open ? (
        <ul
          aria-label={gt`Forks`}
          // The rail sits under the chevron's center.
          className="ms-4 flex flex-col gap-0.5 border-s border-sidebar-border ps-1"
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
                onThreadClick={props.onThreadClick}
                onThreadActivate={props.onThreadActivate}
                onContextMenu={props.onContextMenu}
              />
            );
          })}
        </ul>
      ) : null}
    </div>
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
  const { onThreadActivate, onThreadClick, onContextMenu } = props;
  const messages = useMessages();
  const thread =
    useThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ?? props.thread;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const intentPrefetch = useThreadIntentPrefetch(threadRef);
  const status = resolveSidebarRowStatus({
    ...thread,
    lastVisitedAt: thread.lastVisitedAt ?? undefined,
  });
  const [statusIcon, statusClassName] = FORK_STATUS[status];
  const needsYou = ["ready", "approval", "input", "action"].includes(status);
  // Only a fork that waits on the user keeps full color.
  const loud = ["approval", "input", "action", "request", "limited", "failed", "ready"].includes(
    status,
  );
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: messages(FORK_STATUS_LABEL[status]),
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
          "flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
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
        <TopStatusIcon icon={statusIcon} className={cn("size-3.5", statusClassName)} />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
          {thread.title}
        </span>
        {props.jumpLabel ? (
          <JumpHintBadge label={props.jumpLabel} />
        ) : needsYou ? (
          <span aria-hidden className={cn("shrink-0 text-xs font-medium", statusClassName)}>
            {messages(NEEDS_YOU)}
          </span>
        ) : (
          <span className="shrink-0 text-xs text-secondary-label tabular-nums">
            <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
          </span>
        )}
      </div>
    </li>
  );
});
