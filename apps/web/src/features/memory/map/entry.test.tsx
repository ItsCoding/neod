import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { memoryNav } from "../app-nav";
import { computer, project } from "../fixtures";
import { type Api, makeApi, renderMemory } from "../test-utils";
import { mapSource } from "./source";

// neod as it is: the server serves no map yet.

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => () => Promise.resolve(),
}));

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.overview.query.mockResolvedValue({
		sessions: 1,
		projects: 1,
		computers: 1,
		bytes: 1,
		oldestAt: null,
		waiting: [],
		keepOrDelete: [],
	});
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
});

describe("without a source", () => {
	test("neod shows no way to the map", async () => {
		expect(mapSource).toBeNull();
		expect(memoryNav.roots.map((r) => r.id)).not.toContain("map");
		renderMemory("/memory");
		await screen.findByRole("searchbox");
		await screen.findByRole("tab", { name: /Timeline/ });
		expect(screen.queryByRole("tab", { name: /^Map/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /graph/i })).toBeNull();
		expect(screen.queryByRole("application")).toBeNull();
	});

	test("its address says there is no map yet", async () => {
		renderMemory("/memory/map");
		expect(await screen.findByText("There is no map yet")).toBeTruthy();
	});
});
