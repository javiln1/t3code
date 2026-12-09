import "~/index.css";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../state/entities";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/state/entities";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const activeProject: Project = {
  id: ProjectId.make("active"),
  environmentId,
  title: "active",
  workspaceRoot: "/projects/active",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

function shell(
  id: string,
  title: string,
  overrides: Partial<EnvironmentThreadShell> & { forkOf?: string } = {},
): EnvironmentThreadShell {
  const { forkOf, ...rest } = overrides;
  return makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: activeProject.id,
    title,
    runtime: null,
    lineage: {
      rootThreadId: ThreadId.make(forkOf ?? id),
      parentThreadId: forkOf === undefined ? null : ThreadId.make(forkOf),
      relationshipToParent: forkOf === undefined ? null : "fork",
    },
    ...rest,
  });
}

const working = {
  runtime: {
    status: "running" as const,
    activeRunId: RunId.make("run-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  latestRun: {
    runId: RunId.make("run-1"),
    status: "running" as const,
    requestedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    assistantMessageId: null,
  },
};

function mockRoute(routeThreadId: string | null) {
  const routeThreadRef: ScopedThreadRef | null =
    routeThreadId === null ? null : { environmentId, threadId: ThreadId.make(routeThreadId) };
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef === null ? null : { kind: "server", threadRef: routeThreadRef },
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId, projectId: activeProject.id },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
}

const sidebar = () => (
  <SidebarProvider>
    <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
  </SidebarProvider>
);

async function renderSidebar(threads: EnvironmentThreadShell[], routeThreadId: string | null) {
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  mockRoute(routeThreadId);
  localStorage.removeItem("t3code:sidebar:open-fork-families");
  return render(sidebar(), routeThreadId === null ? {} : { router: `/local/${routeThreadId}` });
}

const family = () => [
  shell("hq", "Lead pipeline"),
  shell("diamond", "Diamond views", { forkOf: "hq" }),
  shell("closers", "Closers in dialer", { forkOf: "diamond" }),
];

describe("sidebar fork families", () => {
  it("folds forks, forks of forks included, under their HQ until the line opens them", async () => {
    await using screen = await renderSidebar(family(), null);
    await expect.element(screen.getByText("Lead pipeline").first()).toBeInTheDocument();
    expect(screen.getByText("Diamond views").elements()).toHaveLength(0);
    const line = screen.getByRole("button", { name: "2 forks" });
    await expect.element(line).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(line);
    await expect.element(line).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Diamond views")).toBeInTheDocument();
    await expect.element(screen.getByText("Closers in dialer")).toBeInTheDocument();
    expect(localStorage.getItem("t3code:sidebar:open-fork-families")).toContain("hq");

    await userEvent.click(line);
    await expect.element(line).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Diamond views").elements()).toHaveLength(0);
  });

  it("opens the family of the open fork, and a fork row opens its own thread", async () => {
    await using screen = await renderSidebar(family(), "diamond");
    const open = screen.getByTestId("sidebar-fork-row").filter({ hasText: "Diamond views" });
    await expect.element(open).toHaveAttribute("aria-current", "page");
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    await userEvent.click(screen.getByText("Closers in dialer"));
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "closers" }) }),
    );
  });

  it("keeps an auto-opened family closed on its fork only until the route moves", async () => {
    await using screen = await renderSidebar(family(), "diamond");
    const line = screen.getByRole("button", { name: "2 forks" });
    await expect.element(line).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(line);
    await expect.element(line).toHaveAttribute("aria-expanded", "false");

    mockRoute(null);
    await screen.rerender(sidebar());
    await expect.element(line).toHaveAttribute("aria-expanded", "false");
    mockRoute("diamond");
    await screen.rerender(sidebar());
    await expect.element(line).toHaveAttribute("aria-expanded", "true");
  });

  it("says Needs you for a stopped fork, on the folded HQ and on the fork's row", async () => {
    await using screen = await renderSidebar(
      [
        shell("hq", "Lead pipeline"),
        shell("idle", "Diamond views", { forkOf: "hq" }),
        shell("busy", "Closers in dialer", { forkOf: "hq", ...working }),
      ],
      null,
    );
    const needsYou = () => screen.getByText("Needs you", { exact: true });
    await expect.element(needsYou()).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "2 forks" }));
    const rows = screen.getByTestId("sidebar-fork-row");
    await expect
      .element(rows.filter({ hasText: "Diamond views" }).getByText("Needs you"))
      .toBeInTheDocument();
    expect(
      rows.filter({ hasText: "Closers in dialer" }).getByText("Needs you").elements(),
    ).toHaveLength(0);
    // Open, the HQ shows its own status again.
    expect(needsYou().elements()).toHaveLength(1);
  });

  it("moves a quiet HQ whose fork works to the Working shelf, not the inbox", async () => {
    await using screen = await renderSidebar(
      [shell("hq", "Lead pipeline"), shell("busy", "Diamond views", { forkOf: "hq", ...working })],
      null,
    );
    const shelf = screen.getByRole("button", { name: /Working/ });
    await expect.element(shelf).toBeInTheDocument();
    // The Working shelf starts closed, so the family is out of the inbox.
    expect(screen.getByText("Lead pipeline").elements()).toHaveLength(0);
    await userEvent.click(shelf);
    await expect.element(screen.getByText("Lead pipeline").first()).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "1 fork" })).toBeInTheDocument();
  });

  it("moves a snoozed fork to the Snoozed shelf and shows Snooze/Settle on active fork rows", async () => {
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    try {
      await using screen = await renderSidebar(
        [
          shell("hq", "Lead pipeline"),
          shell("active", "Closers in dialer", { forkOf: "hq" }),
          shell("snoozed", "Diamond views", {
            forkOf: "hq",
            snoozedAt: "2026-01-01T00:00:00.000Z",
            snoozedUntil: "2099-01-01T00:00:00.000Z",
          }),
        ],
        null,
      );
      const forksLine = screen.getByRole("button", { name: "1 fork" });
      await expect.element(forksLine).toBeInTheDocument();
      await userEvent.click(forksLine);
      const forkRow = screen
        .getByTestId("sidebar-fork-row")
        .filter({ hasText: "Closers in dialer" });
      await expect
        .element(forkRow.getByRole("button", { name: "Snooze thread" }))
        .toBeInTheDocument();
      await expect
        .element(forkRow.getByRole("button", { name: "Settle thread" }))
        .toBeInTheDocument();
      expect(screen.getByText("Diamond views").elements()).toHaveLength(0);

      const shelf = screen.getByRole("button", { name: /Snoozed/ });
      await expect.element(shelf).toBeInTheDocument();
      await userEvent.click(shelf);
      await expect.element(screen.getByText("Diamond views")).toBeInTheDocument();
    } finally {
      vi.mocked(useServerConfigs).mockReset();
    }
  });
});
