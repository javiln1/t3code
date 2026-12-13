import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import { canShareGroup } from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

type Threads = ThreadManagement.ThreadManagementService["Service"];

/**
 * Puts a thread this machine just created in `group`. The command id is the thread's, so it joins
 * a launch group once, and never again after the user moves it.
 */
export const joinSpawnGroup = (threads: Threads, threadId: ThreadId, group: ThreadGroup) =>
  threads.dispatch({
    type: "thread.group.set",
    commandId: CommandId.make(`spawn-group:child:${threadId}`),
    threadId,
    group,
    expectedGroup: null,
  });

export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once?: string,
) {
  if (scope.threadGroups !== true) return;
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  // A subagent made before subagents stopped inheriting groups still carries its parent's.
  if (parent === null || !canShareGroup(parent)) return;
  const group = parent.group ?? null;
  if (once !== undefined) {
    // Linked launches cannot distinguish retries. Record a no-op even when ungrouped so a
    // retry after the parent moves cannot put the remote thread in a different group.
    const claim = yield* threads
      .dispatch({
        type: "thread.group.set",
        commandId: CommandId.make(`spawn-group:launch:${once}`),
        threadId: parentId,
        group,
        expectedGroup: group,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (claim === null || claim.replayed) return;
  }
  if (group !== null) yield* joinChild(group).pipe(Effect.ignore);
});
