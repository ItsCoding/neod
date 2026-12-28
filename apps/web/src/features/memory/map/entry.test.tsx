import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { memoryNav } from "../app-nav";
import { computer, project } from "../fixtures";
import { type Api, makeApi, renderMemory } from "../test-utils";
import { fixtureDots, fixtureServer } from "./fixtures";

// The ways to the map in the app, with the map the server serves.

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
	const serve = fixtureServer(
		fixtureDots({ projects: 1, pages: 1, conversations: 1, facts: 2 }),
	);
	api.memory.map.query.mockImplementation(async (filter) => serve(filter));
});

describe("with the map served", () => {
	test("the app has a Map entry and its page reads the map", async () => {
		expect(memoryNav.roots.map((r) => r.id)).toContain("map");
		renderMemory("/memory/map");
		await waitFor(() =>
			expect(api.memory.map.query).toHaveBeenCalledWith(
				expect.objectContaining({
					kinds: ["page", "topic", "fact", "conversation"],
					old: true,
				}),
			),
		);
		expect(screen.queryByText("There is no map yet")).toBeNull();
		expect(
			await screen.findByRole("button", { name: "Old and replaced" }),
		).toBeTruthy();
	});

	test("a map that cannot be read says so", async () => {
		api.memory.map.query.mockRejectedValue(new Error("Memory is switched off"));
		renderMemory("/memory/map");
		expect(
			await screen.findByText(/Memory is switched off/, undefined, {
				timeout: 5000,
			}),
		).toBeTruthy();
	});
});
