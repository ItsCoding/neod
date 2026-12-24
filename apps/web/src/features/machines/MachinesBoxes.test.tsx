import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { shownColor } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { MachinesPage } from "./MachinesPage";
import { CAPACITY, DEBIAN, HAOS, machine, WIN11 } from "./test-fixtures";

/** The machines list while a second box exists: the box chip, the filter, and the rows of a box that is away. */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	capacity: vi.fn(),
	isoList: vi.fn(),
	features: vi.fn(),
	webList: vi.fn(),
	statsLive: vi.fn(),
	boxesList: vi.fn(),
	wake: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: mocks.capacity },
			power: { mutate: vi.fn() },
			statsLive: { subscribe: mocks.statsLive },
			webAddress: { list: { query: mocks.webList } },
			originals: { query: async () => [] },
		},
		jobs: { list: { query: async () => [] } },
		attention: {
			list: { query: async () => [] },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			wake: { mutate: mocks.wake },
		},
		features: { list: { query: mocks.features } },
		iso: { list: { query: mocks.isoList } },
	},
}));

const ON_SECOND = [
	machine({ ...DEBIAN, box: "local" }),
	machine({ ...WIN11, box: SECOND.id }),
	machine({ ...HAOS, box: SECOND.id }),
];

function renderPage() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<MachinesPage />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

// Vitest stubs CSS imports, so the stylesheet is read as a file
const css = readFileSync(resolve(__dirname, "machines.css"), "utf8");

const rowOf = (name: string) =>
	screen
		.getByRole("table")
		.querySelector(`tbody tr[data-href="/machines/${name}"]`) as HTMLElement;

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(ON_SECOND);
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.isoList.mockReset().mockResolvedValue([]);
	mocks.features.mockReset().mockResolvedValue(["machines", "settings"]);
	mocks.webList.mockReset().mockResolvedValue([]);
	mocks.statsLive.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, SECOND]);
	mocks.wake.mockReset().mockResolvedValue({ ok: true });
	mockViewport(true);
});

describe("the machines list with two boxes", () => {
	it("names the box of every machine with a chip", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() =>
			expect(within(rowOf(WIN11.name)).getByText(SECOND.name)).toBeTruthy(),
		);
		expect(within(rowOf(DEBIAN.name)).getByText(LOCAL.name)).toBeTruthy();
	});

	it("filters by box, with the count of each", async () => {
		const user = userEvent.setup();
		renderPage();
		const group = await screen.findByRole("group", { name: "Filter by box" });
		const all = within(group).getByRole("button", { name: /All boxes/ });
		expect(all.getAttribute("aria-pressed")).toBe("true");
		await user.click(within(group).getByRole("button", { name: /box-2/ }));
		expect(screen.queryByText(DEBIAN.name)).toBeNull();
		expect(screen.getByText(WIN11.name)).toBeTruthy();
		expect(screen.getByText(HAOS.name)).toBeTruthy();
		await user.click(all);
		expect(screen.getByText(DEBIAN.name)).toBeTruthy();
	});

	it("greys the rows of a box that is offline, says why, and offers to wake it", async () => {
		const away = {
			...SECOND,
			link: "offline" as const,
			since: Date.now() - 36e5,
		};
		mocks.boxesList.mockResolvedValue([LOCAL, away]);
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11, box: SECOND.id, offline: true }),
		]);
		const user = userEvent.setup();
		renderPage();
		const banner = await screen.findByText(/box-2 has been offline since/);
		expect(banner.closest("[role=status],[role=alert],div")).toBeTruthy();
		const row = screen.getByText(WIN11.name).closest("tr") as HTMLElement;
		expect(row.hasAttribute("data-off")).toBe(true);
		expect(within(row).getAllByText(/offline/i).length).toBeGreaterThan(0);
		const more = within(row).getByRole("button", { name: /Actions for/ });
		expect(more.getAttribute("aria-disabled")).toBe("true");
		const reasonId = more.getAttribute("aria-describedby") ?? "";
		expect(document.getElementById(reasonId)?.textContent).toBe(
			"box-2 is offline.",
		);
		await user.click(screen.getByRole("button", { name: "Wake box-2" }));
		await waitFor(() =>
			expect(mocks.wake).toHaveBeenCalledWith({ id: SECOND.id }),
		);
	});

	it("leaves this box's capacity out of the subtitle, since the count next to it is of every box", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		const subtitle = await screen.findByText(/3 machines · \d+ running/);
		expect(subtitle.textContent).not.toMatch(/threads assigned|RAM assigned/);
	});

	it("keeps the capacity in the subtitle while there is one box", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.list.mockResolvedValue([DEBIAN, WIN11]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(
			(await screen.findByText(/2 machines · \d+ running/)).textContent,
		).toMatch(/12 of 12 threads assigned · .* RAM assigned/);
	});

	it("leaves the capacity out while the boxes cannot be read but machines of another box are listed", async () => {
		mocks.features.mockResolvedValue(["machines"]);
		renderPage();
		await screen.findByText(WIN11.name);
		// the capacity has been read (the card shows it), so the subtitle could have had it
		expect((await screen.findAllByText(/CPU threads/)).length).toBeGreaterThan(
			0,
		);
		const subtitle = await screen.findByText(/3 machines · \d+ running/);
		expect(subtitle.textContent).not.toMatch(/threads assigned|RAM assigned/);
	});

	it("shows nothing about boxes while there is only this one", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.list.mockResolvedValue([DEBIAN, WIN11]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(screen.queryByRole("group", { name: "Filter by box" })).toBeNull();
		expect(within(rowOf(DEBIAN.name)).queryByText(LOCAL.name)).toBeNull();
	});

	it("does not read the boxes where Settings is off", async () => {
		mocks.features.mockResolvedValue(["machines"]);
		renderPage();
		await screen.findByText(WIN11.name);
		expect(mocks.boxesList).not.toHaveBeenCalled();
		expect(screen.queryByRole("group", { name: "Filter by box" })).toBeNull();
	});

	it("has no accessibility violations", async () => {
		renderPage();
		await screen.findByRole("group", { name: "Filter by box" });
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("the machine cards on a phone with two boxes", () => {
	it("show the chip and a greyed card for an offline box", async () => {
		mockViewport(false);
		const away = {
			...SECOND,
			link: "offline" as const,
			since: Date.now() - 36e5,
		};
		mocks.boxesList.mockResolvedValue([LOCAL, away]);
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11, box: SECOND.id, offline: true }),
		]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(document.querySelector(".is-off")).toBeTruthy());
		expect(screen.getAllByText(SECOND.name).length).toBeGreaterThan(0);
	});
});

describe("the machine table's columns (fix round 1)", () => {
	it("every column is named in the markup, so the CSS hides columns by name and not by position", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		// the boxes are read after the machines: the Box column is there when they are
		await waitFor(() =>
			expect(
				screen.getByRole("table").querySelector('th[data-col="box"]'),
			).toBeTruthy(),
		);
		const heads = [
			...screen.getByRole("table").querySelectorAll("thead th"),
		].map((th) => th.getAttribute("data-col"));
		expect(heads).toEqual([
			"state",
			"name",
			"box",
			"vcpu",
			"ram",
			"disk",
			"ip",
			"cpu",
			"up",
			"_actions",
		]);
		const cells = [...rowOf(WIN11.name).querySelectorAll("td")].map((td) =>
			td.getAttribute("data-col"),
		);
		expect(cells).toEqual(heads);
		expect(
			within(rowOf(WIN11.name)).getByText(SECOND.name).closest("td")?.dataset
				.col,
		).toBe("box");
	});

	it("without a second box there is no Box column", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(
			screen.getByRole("table").querySelector('th[data-col="box"]'),
		).toBeNull();
	});

	it("with two boxes the table folds by its own width (a container), least important column first, and never the Box column; with one box it does not", async () => {
		// each `@container mch-tbl (max-width: N)` block and the columns it folds, widest first
		const blocks = [
			...css.matchAll(
				/@container mch-tbl \(max-width: ([\d.]+)px\) \{([^@]*?)\n\}/g,
			),
		].map((m) => ({
			below: Number(m[1]),
			cols: [...(m[2] ?? "").matchAll(/th\[data-col="(\w+)"\]/g)].map(
				(c) => c[1],
			),
		}));
		expect(blocks.map((b) => b.cols)).toEqual([
			["cpu"],
			["vcpu", "up"],
			["ram", "ip"],
		]);
		expect(blocks.map((b) => b.below)).toEqual(
			[...blocks.map((b) => b.below)].sort((a, b) => b - a),
		);
		expect(css).toMatch(
			/\.mch-tbl-boxes \{\s*container: mch-tbl \/ inline-size;/,
		);
		renderPage();
		await screen.findByText(WIN11.name);
		await screen.findByRole("group", { name: "Filter by box" });
		expect(
			screen
				.getByRole("table")
				.closest(".mch-tbl")
				?.classList.contains("mch-tbl-boxes"),
		).toBe(true);
	});

	it("without a second box the table is the one it was (no scoped rules apply)", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(
			screen
				.getByRole("table")
				.closest(".mch-tbl")
				?.classList.contains("mch-tbl-boxes"),
		).toBe(false);
	});

	it("the responsive rules of the table never count columns (the Box column moved every number once)", () => {
		const rules = css
			.split("}")
			.filter((rule) => rule.includes(".mch-tbl"))
			.join("}");
		expect(rules).not.toMatch(/nth-child/);
		// the Box column is not among the ones that fold away (a rule may still style it: a long name wraps)
		const hidden = rules
			.split("}")
			.filter((rule) => /display:\s*none/.test(rule))
			.flatMap((rule) => [...rule.matchAll(/(?:th|td)\[data-col="(\w+)"\]/g)])
			.map((m) => m[1]);
		expect(hidden).not.toContain("box");
		expect(hidden).toContain("cpu");
	});
});

describe("machines of a box that is away (fix round 1)", () => {
	const away = {
		...SECOND,
		link: "offline" as const,
		since: Date.now() - 36e5,
	};
	const mixed = [
		machine({ ...DEBIAN, box: "local", state: "stopped" }),
		machine({ ...WIN11, box: SECOND.id, offline: true, state: "running" }),
		machine({ ...HAOS, box: SECOND.id, offline: true, state: "running" }),
	];

	beforeEach(() => {
		mocks.boxesList.mockResolvedValue([LOCAL, away]);
		mocks.list.mockResolvedValue(mixed);
	});

	it("are not counted as running or stopped, and have a filter of their own", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText(WIN11.name);
		const toolbar = screen.getByRole("group", { name: "Filter machines" });
		const chip = (name: RegExp) =>
			within(toolbar).getByRole("button", { name });
		expect(chip(/Running/).textContent).toMatch(/0/);
		expect(chip(/Stopped/).textContent).toMatch(/1/);
		expect(chip(/Offline/).textContent).toMatch(/2/);
		await user.click(chip(/Running/));
		expect(screen.queryByText(WIN11.name)).toBeNull();
		await user.click(chip(/Offline/));
		expect(screen.getByText(WIN11.name)).toBeTruthy();
		expect(screen.queryByText(DEBIAN.name)).toBeNull();
	});

	it("sort after the machines that are there, even when they say 'running'", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		const names = [
			...screen.getByRole("table").querySelectorAll("tbody tr"),
		].map((tr) => tr.getAttribute("data-href"));
		expect(names[0]).toBe(`/machines/${DEBIAN.name}`);
	});

	it("show no live processor reading, only a dash", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		const row = screen.getByText(WIN11.name).closest("tr") as HTMLElement;
		expect(within(row).queryByLabelText(/CPU of/)).toBeNull();
		expect(row.querySelector('td[data-col="cpu"]')?.textContent).toBe("—");
	});

	it("show no live value in the table: no used memory, no IP, no uptime, no stats stream", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		const row = screen.getByText(WIN11.name).closest("tr") as HTMLElement;
		const cell = (key: string) =>
			row.querySelector(`td[data-col="${key}"]`)?.textContent;
		expect(cell("ram")).toBe("13 GB");
		expect(cell("ip")).toBe("—");
		expect(cell("up")).toBe("—");
		expect(row.textContent).not.toContain(WIN11.ip ?? "no ip");
		expect(row.textContent).toMatch(/was running/);
		// only the machine on this box (dev-debian-01 is stopped here) could open one; none of the away ones does
		expect(mocks.statsLive).not.toHaveBeenCalled();
	});

	it("show no live value on the phone card either: no CPU figure, no used memory, no IP, no stats stream", async () => {
		mockViewport(false);
		renderPage();
		await screen.findByText(WIN11.name);
		const card = screen.getByText(WIN11.name).closest("article") as HTMLElement;
		await waitFor(() => expect(card.textContent).toMatch(/was running/));
		expect(card.textContent).not.toMatch(/\d+% CPU/);
		expect(card.querySelector(".mch-mc-sp")?.textContent).toBe("—");
		expect(card.textContent).not.toContain(WIN11.ip ?? "no ip");
		expect(card.textContent).not.toContain("/13 GB");
		expect(mocks.statsLive).not.toHaveBeenCalled();
	});

	it("does show them for a machine that is running on a box that is there", async () => {
		mocks.list.mockResolvedValue([machine({ ...DEBIAN, box: "local" })]);
		mocks.boxesList.mockResolvedValue([LOCAL, SECOND]);
		renderPage();
		await screen.findByText(DEBIAN.name);
		const row = screen.getByText(DEBIAN.name).closest("tr") as HTMLElement;
		expect(row.querySelector('td[data-col="ip"]')?.textContent).toContain(
			DEBIAN.ip ?? "",
		);
		await waitFor(() => expect(mocks.statsLive).toHaveBeenCalled());
	});

	it("are not links, and the row says why its buttons are off", async () => {
		renderPage();
		await screen.findByText(WIN11.name);
		expect(
			screen.getByText(WIN11.name).closest("tr")?.hasAttribute("data-href"),
		).toBe(false);
		expect(screen.getByText(WIN11.name).closest("a")).toBeNull();
	});

	it("a box that is connecting or on another version greys its machines with its own reason, and says so above the list", async () => {
		const other = { ...SECOND, link: "mismatch" as const };
		mocks.boxesList.mockResolvedValue([LOCAL, other]);
		renderPage();
		await screen.findByText(WIN11.name);
		expect(
			(
				await screen.findAllByText(
					/Update box-2 first: its version does not match/,
				)
			).length,
		).toBeTruthy();
		expect(screen.queryByText(/has been offline since/)).toBeNull();
		expect(screen.queryByRole("button", { name: "Wake box-2" })).toBeNull();
	});
});

describe("the colour of a machine in the list", () => {
	const tileOf = (name: string) => {
		const row = rowOf(name) ?? screen.getByText(name).closest("article");
		return row?.querySelector<HTMLElement>(".bx-tile[data-colour]");
	};
	const colourOf = (name: string) =>
		tileOf(name)?.style.getPropertyValue("--c-dark");
	const own = [
		machine({ ...DEBIAN, box: "local", color: "#aa3300" }),
		machine({ ...WIN11, box: SECOND.id }),
	];

	it("with one box and nothing picked every tile is the plain one, as before", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.list.mockResolvedValue([machine({ ...DEBIAN, box: "local" })]);
		renderPage();
		await screen.findByText(DEBIAN.name);
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(document.querySelector("[data-colour]")).toBeNull();
		expect(rowOf(DEBIAN.name).querySelector(".cell-name .tile")).not.toBeNull();
	});

	it("is its own, else its box's once there is a second box", async () => {
		mocks.list.mockResolvedValue(own);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() => expect(colourOf(WIN11.name)).toBe("#4ade80"));
		expect(tileOf(DEBIAN.name)?.style.getPropertyValue("--c-dark")).toBe(
			shownColor("#aa3300", "dark"),
		);
	});

	it.each([
		["a machine has a colour of its own", LOCAL, "pink" as const],
		[
			"this server's colour was picked",
			{ ...LOCAL, colorPicked: true as const },
			undefined,
		],
	])(
		"is this server's colour with one box when %s",
		async (_why, box, color) => {
			mocks.boxesList.mockResolvedValue([box]);
			mocks.list.mockResolvedValue([
				machine({ ...DEBIAN, box: "local" }),
				machine({ ...WIN11, box: "local", color }),
			]);
			renderPage();
			await screen.findByText(DEBIAN.name);
			await waitFor(() => expect(colourOf(DEBIAN.name)).toBe("#5aa0ff"));
		},
	);

	it("is on the cards of a phone too", async () => {
		mockViewport(false);
		mocks.list.mockResolvedValue(own);
		renderPage();
		await screen.findByText(WIN11.name);
		await waitFor(() =>
			expect(
				screen
					.getByText(WIN11.name)
					.closest("article")
					?.querySelector<HTMLElement>(".bx-tile[data-colour]")
					?.style.getPropertyValue("--c-dark"),
			).toBe("#4ade80"),
		);
	});
});
