import type { MapNode, MemoryMapFilter } from "@neo/shared";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer, project } from "../fixtures";
import { type Api, makeApi, renderMemory } from "../test-utils";
import { toScreen } from "./camera";
import { fitDots } from "./canvas";
import {
	type FixtureDot,
	fixtureDots,
	fixtureServer,
	fixtureSource,
} from "./fixtures";
import { hrefOf, indexMap } from "./model";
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

const SMALL = { projects: 2, facts: 6, conversations: 3, pages: 1 };
const LARGE = { projects: 4, facts: 200, conversations: 30, pages: 2 };
const ALL = {
	kinds: ["page", "fact", "conversation"] as (
		| "page"
		| "fact"
		| "conversation"
	)[],
	old: true,
};

const serve = (dots: FixtureDot[]) => {
	holder.use = fixtureSource(dots);
};

beforeEach(() => {
	vi.resetAllMocks();
	resetMapView();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.receiving.state.query.mockResolvedValue({
		open: true,
		reason: null,
	});
	api.memory.projects.list.query.mockResolvedValue([
		project({ id: "p0", name: "garden-planner" }),
		project({ id: "p1", name: "invoice-tool" }),
	]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	serve(fixtureDots(SMALL));
});
afterEach(() => vi.restoreAllMocks());

const button = (name: string | RegExp) => screen.findByRole("button", { name });
/** The line about the groups, over the list or the drawing. */
const said = () =>
	document.querySelector(".mm-note, .mm-gstatus")?.textContent ?? "";
const canvas = () =>
	screen.findByRole("application", { name: /Map of the memory/ });
const rows = () =>
	[...document.querySelectorAll<HTMLElement>("[data-row]")].map(
		(el) => el.dataset.row,
	);
const row = (id: string) =>
	document.querySelector<HTMLElement>(
		`[data-row="${id}"] .mm-item`,
	) as HTMLElement;
const section = (name: string) =>
	screen.findByRole("button", { name: new RegExp(`^${name},`) });
/** Every "show all" of the open sections pressed until none is left. */
async function showAll(user: ReturnType<typeof userEvent.setup>) {
	for (let more = 0; more < 10; more++) {
		const next = screen.queryAllByRole("button", {
			name: /^Show (all|\d+ more)/,
		});
		if (next.length === 0) break;
		for (const each of next) await user.click(each);
	}
}
/** Every section open, and all of it shown. */
async function openAll(user: ReturnType<typeof userEvent.setup>) {
	for (const toggle of document.querySelectorAll<HTMLElement>(
		".mm-proj h2 button[aria-expanded='false']",
	))
		await user.click(toggle);
	await showAll(user);
}
const list = async (user: ReturnType<typeof userEvent.setup>) => {
	await user.click(await button("List"));
};

describe("which view", () => {
	test("a desktop starts with the graph, and the list is one press away", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await canvas();
		// with a source there is a way to it
		expect(screen.getByRole("tab", { name: /^Map/ })).toBeTruthy();
		expect(rows()).toEqual([]);
		await list(user);
		expect(await section("garden-planner")).toBeTruthy();
		expect(screen.queryByRole("application")).toBeNull();
		expect(screen.getByText("20 items in 2 projects")).toBeTruthy();
	});

	test("a phone starts with the list", async () => {
		mockViewport(false);
		renderMemory("/memory/map");
		expect(await section("garden-planner")).toBeTruthy();
		expect(screen.queryByRole("application")).toBeNull();
	});
});

describe("the list", () => {
	test("has every item of the map once", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		const map = fixtureServer(fixtureDots(SMALL))(ALL);
		expect(rows().sort()).toEqual(map.nodes.map((n) => n.id).sort());
	});

	test("one press selects, the second opens", async () => {
		const user = userEvent.setup();
		const view = renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		await user.click(row("f0_0"));
		expect(row("f0_0").getAttribute("aria-expanded")).toBe("true");
		expect(
			screen.getByRole("link", { name: "Open the fact" }).getAttribute("href"),
		).toBe("/memory/facts/f0_0");
		expect(view.router.state.location.pathname).toBe("/memory/map");
		await user.click(row("f0_0"));
		await waitFor(() =>
			expect(view.router.state.location.pathname).toBe("/memory/facts/f0_0"),
		);
	});

	test("every item can be opened, and its links are the lines of the map", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		const index = indexMap(fixtureServer(fixtureDots(SMALL))(ALL));
		for (const node of index.map.nodes) {
			await user.click(row(node.id));
			const open = document.querySelector(".mm-row.is-sel a.btn");
			expect(open?.getAttribute("href")).toBe(hrefOf(node));
			const all = screen.queryByRole("button", { name: /^Show all \d+ links/ });
			if (all) await user.click(all);
			expect(
				[...document.querySelectorAll<HTMLElement>("[data-link]")]
					.map((el) => el.dataset.link)
					.sort(),
			).toEqual([...(index.near.get(node.id)?.keys() ?? [])].sort());
		}
	}, 30_000);

	test("a link selects the other item and puts the keyboard on it", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		await user.click(row("f0_0"));
		await user.click(
			document.querySelector('[data-link="c0_0"]') as HTMLElement,
		);
		await waitFor(() => expect(document.activeElement).toBe(row("c0_0")));
		expect(row("c0_0").getAttribute("aria-expanded")).toBe("true");
	});

	test("an item that is not confirmed says so", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		expect(row("f0_0").textContent).toContain("You said");
		expect(row("f0_1").textContent).toContain("Not confirmed");
		expect(row("f0_2").textContent).toContain("Seen in a conversation");
		expect(row("f0_3").textContent).toContain("Guess");
	});

	test("keyboard only reaches and opens a fact", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		const view = renderMemory("/memory/map");
		const toggle = await section("garden-planner");
		toggle.focus();
		// a project folds and unfolds with Enter
		await user.keyboard("{Enter}");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		await user.keyboard("{Enter}");
		const target = () => row("f0_1");
		for (let i = 0; i < 40 && document.activeElement !== target(); i++)
			await user.tab();
		expect(document.activeElement).toBe(target());
		await user.keyboard("{Enter}");
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(view.router.state.location.pathname).toBe("/memory/facts/f0_1"),
		);
	});

	test("filters take items off the list", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		expect(rows()).toContain("f0_0");
		const facts = await button("Facts");
		expect(facts.getAttribute("aria-pressed")).toBe("true");
		await user.click(facts);
		expect(facts.getAttribute("aria-pressed")).toBe("false");
		expect(rows()).not.toContain("f0_0");
		expect(rows()).toContain("c0_0");
		await user.click(await button("All projects"));
		await user.click(
			await screen.findByRole("menuitem", { name: "invoice-tool" }),
		);
		await waitFor(() => expect(rows()).not.toContain("c0_0"));
		expect(rows()).toContain("c1_0");
	});
});

describe("the graph", () => {
	const size = { w: 800, h: 600 };
	const press = (at: HTMLElement, x: number, y: number) => {
		fireEvent.pointerDown(at, { pointerId: 1, clientX: x, clientY: y });
		fireEvent.pointerUp(at, { pointerId: 1, clientX: x, clientY: y });
	};
	const card = () => screen.queryByRole("group", { name: /^\w+: / });

	test("one press selects and moves there, the second opens", async () => {
		const view = renderMemory("/memory/map");
		const drawing = await canvas();
		const map = fixtureServer(fixtureDots(SMALL))(ALL);
		const cam = fitDots(indexMap(map), map.nodes, size);
		const dot = map.nodes.find((n) => n.id === "p1");
		if (!cam || !dot) throw new Error("no dot");
		act(() => press(drawing, ...toScreen(cam, size, dot.x, dot.y)));
		expect(card()?.getAttribute("aria-label")).toBe("Project: invoice-tool");
		expect(view.router.state.location.pathname).toBe("/memory/map");
		// it went to the middle
		act(() => press(drawing, 400, 300));
		await waitFor(() =>
			expect(view.router.state.location.pathname).toBe("/memory/projects/p1"),
		);
	});

	test("the canvas is as large as its box", async () => {
		vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800);
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
		renderMemory("/memory/map");
		const drawing = (await canvas()) as HTMLCanvasElement;
		expect([drawing.width, drawing.height]).toEqual([800, 600]);
	});

	test("a double press on a dot opens it", async () => {
		const view = renderMemory("/memory/map");
		const drawing = await canvas();
		const map = fixtureServer(fixtureDots(SMALL))(ALL);
		const cam = fitDots(indexMap(map), map.nodes, size);
		const dot = map.nodes.find((n) => n.id === "p1");
		if (!cam || !dot) throw new Error("no dot");
		const at = toScreen(cam, size, dot.x, dot.y);
		act(() => press(drawing, ...at));
		act(() => press(drawing, ...at));
		await waitFor(() =>
			expect(view.router.state.location.pathname).toBe("/memory/projects/p1"),
		);
	});

	test("keyboard only: arrows reach a fact, Enter opens it, Escape lets go", async () => {
		const user = userEvent.setup();
		const view = renderMemory("/memory/map");
		(await canvas()).focus();
		const keys = ["{ArrowRight}", "{ArrowDown}", "{ArrowLeft}", "{ArrowUp}"];
		const onFact = () =>
			card()?.getAttribute("aria-label")?.startsWith("Fact: ");
		for (let i = 0; i < 60 && !onFact(); i++)
			await user.keyboard(keys[Math.floor(i / 2) % 4] as string);
		expect(onFact()).toBe(true);
		await user.keyboard("{Escape}");
		expect(card()).toBeNull();
		for (let i = 0; i < 60 && !onFact(); i++)
			await user.keyboard(keys[Math.floor(i / 2) % 4] as string);
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(view.router.state.location.pathname).toMatch(
				/^\/memory\/facts\/f\d_\d$/,
			),
		);
	});

	test("plus and minus zoom, 0 shows everything again", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		const drawing = await canvas();
		const map = fixtureServer(fixtureDots(SMALL))(ALL);
		const cam = fitDots(indexMap(map), map.nodes, size);
		const dot = map.nodes.find((n) => n.id === "p1");
		if (!cam || !dot) throw new Error("no dot");
		const at = toScreen(cam, size, dot.x, dot.y);
		const frame = () =>
			act(
				() => new Promise<void>((done) => requestAnimationFrame(() => done())),
			);
		/** What a press where the dot first stood chooses. */
		const there = async () => {
			await frame();
			act(() => press(drawing, ...at));
			const chosen = card()?.getAttribute("aria-label") ?? null;
			if (chosen) {
				drawing.focus();
				await user.keyboard("{Escape}");
			}
			// not a double press with the next one
			await new Promise((done) => setTimeout(done, 450));
			return chosen;
		};
		drawing.focus();
		expect(await there()).toBe("Project: invoice-tool");
		await user.keyboard("0++++");
		expect(await there()).not.toBe("Project: invoice-tool");
		await user.keyboard("0");
		expect(await there()).toBe("Project: invoice-tool");
		await user.keyboard("----");
		expect(await there()).not.toBe("Project: invoice-tool");
	});

	test("the card opens with the keyboard too", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		(await canvas()).focus();
		await user.keyboard("{ArrowRight}");
		await user.tab();
		expect(card()?.contains(document.activeElement)).toBe(true);
		await user.click(await button("Close"));
		expect(card()).toBeNull();
		// the keyboard is not left nowhere
		expect(document.activeElement).toBe(await canvas());
	});
});

describe("bubbles", () => {
	beforeEach(() => serve(fixtureDots(LARGE)));

	test("open and close in the list", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		expect(screen.getByText("928 items in 4 projects")).toBeTruthy();
		const first = await section("garden-planner");
		expect(first.getAttribute("aria-expanded")).toBe("false");
		await user.click(first);
		await waitFor(() => expect(rows()).toContain("p0"));
		expect(said()).toContain("garden-planner is open");
		await showAll(user);
		expect(rows()).toContain("f0_199");
		await user.click(await button("Close group"));
		await waitFor(() => expect(rows()).toEqual([]));
	}, 30_000);

	test("open from the keyboard on the graph, and Escape closes", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		(await canvas()).focus();
		expect(screen.getByText(/grouped by project/)).toBeTruthy();
		await user.keyboard("{ArrowRight}");
		expect(screen.getByText(/a group of \d+\. Enter opens it\./)).toBeTruthy();
		await user.keyboard("{Enter}");
		await waitFor(() => expect(said()).toContain(" is open"));
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.getByText(/grouped by project/)).toBeTruthy(),
		);
	});
});

describe("what a name may hold", () => {
	const HOSTILE =
		'<img src="x" onerror="alert(1)">\u202E see https://example.com';

	beforeEach(() => {
		const dots = fixtureDots(SMALL);
		for (const dot of dots) if (dot.id === "f0_0") dot.label = HOSTILE;
		serve(dots);
	});

	test("it is text, never markup, and never in an address", async () => {
		const user = userEvent.setup();
		const view = renderMemory("/memory/map");
		await list(user);
		await openAll(user);
		await user.click(row("f0_0"));
		expect(row("f0_0").textContent).toContain(
			'<img src="x" onerror="alert(1)">',
		);
		expect(row("f0_0").textContent).toContain("⟨U+202E⟩");
		expect(row("f0_0").textContent).not.toContain("\u202E");
		expect(document.querySelector("img")).toBeNull();
		for (const link of document.querySelectorAll("a"))
			expect(link.getAttribute("href")).toMatch(/^\/[\w/-]*$/);
		expect(view.router.state.location.searchStr).toBe("");
	});

	test("nothing of it is written to the console", async () => {
		const said = ["log", "info", "warn", "error", "debug"].map((level) =>
			vi.spyOn(console, level as "log").mockImplementation(() => {}),
		);
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await canvas();
		await list(user);
		await openAll(user);
		for (const spy of said)
			for (const call of spy.mock.calls)
				expect(String(call)).not.toContain("onerror");
	});
});

describe("projects and topics", () => {
	const topic: MapNode = {
		id: "t1",
		kind: "topic",
		label: "Watering",
		project: null,
		x: 40,
		y: 40,
	};
	const asked: MemoryMapFilter[] = [];
	beforeEach(() => {
		asked.length = 0;
		const everything = fixtureServer(fixtureDots(SMALL))(ALL);
		const maps = {
			all: {
				...everything,
				nodes: [...everything.nodes, topic],
				lines: [
					...everything.lines,
					["t1", "p0", 2] as [string, string, number],
				],
			},
			topics: {
				nodes: [...everything.nodes.filter((n) => n.kind === "project"), topic],
				lines: [["t1", "p0", 2] as [string, string, number]],
				grouped: false,
				total: 3,
			},
		};
		holder.use = (filter: MemoryMapFilter) => {
			asked.push(filter);
			return { map: filter.topics ? maps.topics : maps.all, error: null };
		};
		api.memory.topics.list.query.mockResolvedValue({
			topics: [
				{ id: "t1", name: "Watering", hidden: false, facts: 2, projects: [] },
			],
			alike: [],
		});
	});

	test("are drawn on the same map as everything, with other data", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		expect(await canvas()).toBeTruthy();
		expect(asked.at(-1)).toMatchObject({ topics: true, kinds: ["topic"] });
		expect(screen.getByRole("button", { name: "List" })).toBeTruthy();
		// what is not on this map has no switch
		expect(screen.queryByRole("button", { name: "Facts" })).toBeNull();

		await user.click(await button("Everything"));
		expect(await canvas()).toBeTruthy();
		expect(asked.at(-1)?.topics).toBeUndefined();
		expect(asked.at(-1)?.kinds).toContain("topic");
		expect(await button("Topics")).toBeTruthy();
	});

	test("a topic is in the list of both, and opens its page", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		for (const tab of ["Projects and topics", "Everything"]) {
			await user.click(await button(tab));
			await openAll(user);
			if (row("t1").getAttribute("aria-expanded") !== "true")
				await user.click(row("t1"));
			expect(
				screen
					.getByRole("link", { name: "Open the topic" })
					.getAttribute("href"),
			).toBe("/memory/topics/t1");
		}
	});
});

describe("when there is nothing", () => {
	test("an empty memory says so", async () => {
		serve([]);
		renderMemory("/memory/map");
		expect(await screen.findByText("Nothing on the map yet")).toBeTruthy();
		expect(screen.queryByRole("application")).toBeNull();
	});

	test("filters that leave nothing say so", async () => {
		const user = userEvent.setup();
		renderMemory("/memory/map");
		await list(user);
		for (const name of ["Pages", "Facts", "Conversations"])
			await user.click(await button(name));
		const first = await section("garden-planner");
		expect(
			within(first.closest("section") as HTMLElement).getByText(
				"Nothing else with these filters.",
			),
		).toBeTruthy();
	});

	test("a map that cannot be read says so", async () => {
		holder.use = () => ({ map: undefined, error: new Error("no answer") });
		renderMemory("/memory/map");
		expect(await screen.findByText("The map cannot be read")).toBeTruthy();
	});
});
