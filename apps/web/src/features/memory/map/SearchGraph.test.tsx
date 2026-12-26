import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { fact } from "../facts-fixtures";
import { computer, project } from "../fixtures";
import { resetSearch, setSearch } from "../search-store";
import { type Api, makeApi, renderMemory } from "../test-utils";
import { fixtureDots, fixtureServer, fixtureSource } from "./fixtures";
import type { UseMemoryMap } from "./source";
import { resetMapView } from "./store";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => () => Promise.resolve(),
}));
const holder = vi.hoisted(() => ({ use: null as unknown }));
vi.mock("./source", () => ({
	mapSource: (filter: unknown) => (holder.use as UseMemoryMap)(filter as never),
}));

const reply = (session: string, project: string) => ({
	conversations: [
		{
			session,
			title: "Sorting the list",
			project,
			device: "d-laptop",
			at: Date.UTC(2026, 11, 20),
			best: {
				address: `${session}/3`,
				kind: "message" as const,
				text: "sort the list by date",
				marks: [[0, 4]] as [number, number][],
			},
			more: [],
		},
	],
	facts: [fact({ id: "f0_1", project: "p0", text: "Sorting uses the date." })],
	rebuilding: false,
});

beforeEach(() => {
	vi.resetAllMocks();
	resetMapView();
	resetSearch();
	mockViewport(true);
	Object.assign(api, makeApi());
	holder.use = fixtureSource(
		fixtureDots({ projects: 2, facts: 6, conversations: 3, pages: 1 }),
	);
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.overview.query.mockResolvedValue({
		sessions: 3,
		projects: 2,
		computers: 1,
		bytes: 5000,
		oldestAt: null,
		waiting: [],
		keepOrDelete: [],
	});
	api.memory.projects.list.query.mockResolvedValue([
		project({ id: "p0", name: "garden-planner" }),
	]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.search.mutate.mockResolvedValue(reply("c0_0", "p0"));
	setSearch({ q: "sort" });
});

const canvas = () =>
	screen.findByRole("application", { name: /Map of the memory/ });
const hit = () => screen.findByRole("link", { name: /Sorting the list/ });
const factHit = () =>
	screen.findByRole("link", { name: /Sorting uses the date/ });
const card = () => screen.queryByRole("group", { name: /^\w+: / });

/** A click the app would follow: whether something stopped it. */
function followed(user: ReturnType<typeof userEvent.setup>, el: HTMLElement) {
	let prevented = false;
	const see = (event: MouseEvent) => {
		prevented = event.defaultPrevented;
		// jsdom has no pages to go to
		event.preventDefault();
	};
	document.addEventListener("click", see);
	return user.click(el).then(() => {
		document.removeEventListener("click", see);
		return !prevented;
	});
}

describe("the graph beside a search", () => {
	test("results are beside it, the first press selects, the second opens", async () => {
		const user = userEvent.setup();
		renderMemory("/memory");
		await canvas();
		const row = await hit();
		expect(await followed(user, row)).toBe(false);
		expect(row.getAttribute("aria-current")).toBe("true");
		expect(row.hasAttribute("data-map-selected")).toBe(true);
		// chosen in the list: the dot is shown, the card is not in the way
		expect(card()).toBeNull();
		expect(await followed(user, row)).toBe(true);
		const other = await factHit();
		expect(await followed(user, other)).toBe(false);
		expect(row.hasAttribute("data-map-selected")).toBe(false);
	});

	test("hiding it is remembered, and then one press opens", async () => {
		const user = userEvent.setup();
		const first = renderMemory("/memory");
		await canvas();
		await user.click(screen.getByRole("button", { name: "Hide graph" }));
		expect(screen.queryByRole("application")).toBeNull();
		expect(await followed(user, await hit())).toBe(true);
		first.unmount();
		// as after a reload
		resetMapView();
		renderMemory("/memory");
		await hit();
		expect(screen.queryByRole("application")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show graph" }));
		expect(await canvas()).toBeTruthy();
	});

	test("a phone has results and graph as two tabs, and a result opens at once", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderMemory("/memory");
		const row = await hit();
		expect(screen.queryByRole("application")).toBeNull();
		expect(await followed(user, row)).toBe(true);
		await user.click(screen.getByRole("button", { name: /^Graph/ }));
		(await canvas()).focus();
		// the arrows reach a result, and its card leads back to it
		const back = () =>
			screen.queryByRole("button", { name: "Show in results" });
		const keys = ["{ArrowRight}", "{ArrowDown}", "{ArrowLeft}", "{ArrowUp}"];
		for (let i = 0; i < 80 && !back(); i++)
			await user.keyboard(keys[Math.floor(i / 2) % 4] as string);
		await user.click(back() as HTMLElement);
		expect(await hit()).toBeTruthy();
		expect(screen.queryByRole("application")).toBeNull();
	});

	test("a dot that is not a result says so", async () => {
		const user = userEvent.setup();
		renderMemory("/memory");
		(await canvas()).focus();
		await hit();
		const notIn = () => screen.queryByText(/^Not in your results/);
		const keys = ["{ArrowRight}", "{ArrowDown}", "{ArrowLeft}", "{ArrowUp}"];
		for (let i = 0; i < 80 && !notIn(); i++)
			await user.keyboard(keys[Math.floor(i / 2) % 4] as string);
		expect(notIn()).toBeTruthy();
	});

	test("a result inside a group opens its group", async () => {
		holder.use = fixtureSource(
			fixtureDots({ projects: 4, facts: 200, conversations: 30, pages: 2 }),
		);
		const user = userEvent.setup();
		renderMemory("/memory");
		await canvas();
		expect(screen.getByText(/grouped by project/)).toBeTruthy();
		expect(await followed(user, await hit())).toBe(false);
		await waitFor(() =>
			expect(document.querySelector(".mm-gstatus")?.textContent).toContain(
				"garden-planner is open",
			),
		);
	});

	// which project a page is of, and so which group holds it, comes from the list of pages
	test("a page among the results opens the group of its project", async () => {
		holder.use = fixtureSource(
			fixtureDots({ projects: 4, facts: 200, conversations: 30, pages: 2 }),
		);
		api.memory.search.mutate.mockResolvedValue({
			conversations: [],
			pages: [
				{
					page: "g0x0",
					noteId: "note00000000",
					title: "How the list sorts",
					best: { text: "sort by date", marks: [[0, 4]] },
				},
			],
			rebuilding: false,
		});
		api.memory.pages.list.query.mockResolvedValue([
			{
				id: "g0x0",
				noteId: "note00000000",
				kind: "project",
				project: "p0",
				title: "How the list sorts",
				paragraphs: 1,
				sources: 1,
				open: 0,
				changedAt: Date.UTC(2026, 11, 20),
			},
		]);
		const user = userEvent.setup();
		renderMemory("/memory");
		await canvas();
		const row = await screen.findByRole("link", { name: /How the list sorts/ });
		await waitFor(() => expect(api.memory.pages.list.query).toHaveBeenCalled());
		expect(await followed(user, row)).toBe(false);
		expect(row.getAttribute("aria-current")).toBe("true");
		await waitFor(() =>
			expect(document.querySelector(".mm-gstatus")?.textContent).toContain(
				"garden-planner is open",
			),
		);
	});

	test("another search lets go of the chosen result", async () => {
		const user = userEvent.setup();
		renderMemory("/memory");
		await canvas();
		const row = await hit();
		await followed(user, row);
		expect(row.hasAttribute("data-map-selected")).toBe(true);
		await user.type(screen.getByRole("searchbox"), "ing");
		await waitFor(() =>
			expect(document.querySelector("[data-map-selected]")).toBeNull(),
		);
		// so the first press selects again
		expect(await followed(user, await hit())).toBe(false);
	});

	test("a group is asked to open once while its map is on the way", async () => {
		const server = fixtureServer(
			fixtureDots({ projects: 4, facts: 200, conversations: 30, pages: 2 }),
		);
		const closed = server({
			kinds: ["page", "fact", "conversation"],
			old: true,
		});
		let asked = 0;
		// the map with the group open never arrives: the one before it stays
		holder.use = (filter: { open?: string[] }) => {
			if (filter.open?.length) asked++;
			return { map: closed, error: null };
		};
		const user = userEvent.setup();
		renderMemory("/memory");
		await canvas();
		await followed(user, await hit());
		await new Promise((done) => setTimeout(done, 200));
		expect(asked).toBeGreaterThan(0);
		expect(asked).toBeLessThan(20);
	});

	test("what is typed stays out of the address", async () => {
		const view = renderMemory("/memory");
		await canvas();
		await hit();
		expect(view.router.state.location.pathname).toBe("/memory");
		expect(view.router.state.location.searchStr).toBe("");
	});
});
