import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("groups working members when expanded and omits group outlines on collapsed shelves", () => {
    const group = { id: "g", name: "Group" };
    const groupedActive = { ...active!, group };
    const groupedWorkingA = { ...working!, group };
    const groupedWorkingB = { ...pinned!, group };
    const isWorking = (thread: { readonly id: string }) =>
      thread.id === groupedWorkingA.id || thread.id === groupedWorkingB.id;

    const expanded = buildThreadListV2Items({
      threads: [groupedActive, groupedWorkingA, groupedWorkingB],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${groupedWorkingA.environmentId}:${groupedWorkingA.id}`,
    });
    expect(expanded.workingCount).toBe(2);
    expect(expanded.items.map((item) => [item.thread.id, item.outline?.heading ?? null])).toEqual([
      [groupedActive.id, "Group  ·  1"],
      [groupedWorkingB.id, "Group  ·  2"],
      [groupedWorkingA.id, null],
    ]);

    const collapsed = buildThreadListV2Items({
      threads: [groupedActive, groupedWorkingA, groupedWorkingB],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking,
      workingShelfExpanded: false,
      settledShelfExpanded: false,
      selectedThreadKey: `${groupedWorkingA.environmentId}:${groupedWorkingA.id}`,
    });
    expect(collapsed.items.map((item) => [item.thread.id, item.outline ?? null])).toEqual([
      [groupedActive.id, expect.objectContaining({ heading: "Group  ·  1" })],
      [groupedWorkingA.id, null],
    ]);
  });
});
