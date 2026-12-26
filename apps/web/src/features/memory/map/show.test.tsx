import { fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { fact } from "../facts-fixtures";
import { computer, conversation, project, row } from "../fixtures";
import { type Api, makeApi, renderMemory } from "../test-utils";
import { fixtureDots, fixtureServer } from "./fixtures";
import { resetMapView, useMapView } from "./store";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => () => Promise.resolve(),
}));

const chosen = () => renderHook(useMapView).result.current;

beforeEach(() => {
	vi.resetAllMocks();
	resetMapView();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	const serve = fixtureServer(
		fixtureDots({ projects: 1, pages: 1, conversations: 1, facts: 2 }),
	);
	api.memory.map.query.mockImplementation(async (filter) => serve(filter));
});

describe("Show in map", () => {
	test("from a fact: the map opens with it chosen", async () => {
		const one = fact({ id: "f-hosts" });
		api.memory.facts.get.query.mockResolvedValue({ fact: one, history: [] });
		renderMemory("/memory/facts/f-hosts");
		fireEvent.click(await screen.findByRole("button", { name: "Show in map" }));
		await waitFor(() => expect(api.memory.map.query).toHaveBeenCalled());
		expect(chosen().selected).toBe("f-hosts");
	});

	test("from a conversation: the map opens with it chosen", async () => {
		api.memory.conversations.get.query.mockResolvedValue(
			conversation([row(1, { text: "hello" })]),
		);
		renderMemory("/memory/c/s-pdf");
		fireEvent.click(await screen.findByRole("button", { name: "Show in map" }));
		await waitFor(() => expect(api.memory.map.query).toHaveBeenCalled());
		expect(chosen().selected).toBe("s-pdf");
	});
});
