import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { HomeDataContext } from "../tiles/home-data";
import { allTiles, TILE_GROUPS, tileDef } from "../tiles/registry";
import { AddTilePanel } from "./AddTilePanel";

const state = vi.hoisted(() => ({
	features: [] as string[] | undefined,
	traffic: { enabled: false },
	devices: [] as unknown[],
	notes: [] as unknown[],
	processesLive: vi.fn(() => ({ unsubscribe: () => undefined })),
}));
// A feed that says nothing: what a tile follows.
const quiet = vi.hoisted(() => ({
	subscribe: () => ({ unsubscribe: () => undefined }),
}));

vi.mock("@/lib/features", () => ({ useFeatures: () => state.features }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		netflows: {
			status: { query: async () => state.traffic },
			live: quiet,
		},
		activity: { live: quiet, hardware: { live: quiet } },
		machines: { list: { query: async () => [] }, watch: quiet },
		stacks: { list: { query: async () => [] }, watch: quiet },
		assistant: {
			watch: quiet,
			chats: { list: { query: async () => [] } },
			usage: { summary: { query: async () => ({ monthMicros: 0 }) } },
		},
		lan: {
			topology: {
				query: async () => ({ devices: state.devices, tailnet: [] }),
			},
		},
		desktop: { apps: { list: { query: async () => [] } } },
		processes: { live: { subscribe: state.processesLive } },
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: vi.fn() }),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/features/notes/queries", () => ({
	useNotesTree: () => ({ data: state.notes, isPending: false }),
}));
// no router around the panel: the links are the real ones, over a router that goes nowhere
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useRouterState: () => "/",
	useRouter: () => ({ history: { push: () => {} } }),
}));

const ALL_FEATURES = [
	"home",
	"machines",
	"docker",
	"docker.tunnel",
	"terminal",
	"settings",
	"settings.network",
	"settings.backups",
	"activity",
	"updates",
	"notes",
	"assistant",
	"desktop",
	"desktop.services",
];

beforeEach(() => {
	state.features = ALL_FEATURES;
	state.traffic = { enabled: true };
	state.devices = [];
	state.notes = [];
	// no tile reports itself on screen: a card draws no preview (the tiles have their own tests)
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	onTestFinished(() => void vi.unstubAllGlobals());
});

function panel({
	columns = 12,
	placed = [] as string[],
	onDrag,
}: {
	columns?: number;
	placed?: string[];
	onDrag?: Parameters<typeof AddTilePanel>[0]["onDrag"];
} = {}) {
	const onAdd = vi.fn();
	const onClose = vi.fn();
	// As on the Overview: a preview reads the same data as the tile on the grid.
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ToastProvider>
				<HomeDataContext.Provider
					value={{
						conn: "live",
						latest: undefined,
						series: [],
						range: "1h",
						timeZone: "UTC",
						address: "neo-host",
					}}
				>
					<AddTilePanel
						columns={columns}
						placed={new Set(placed) as never}
						onAdd={onAdd}
						onClose={onClose}
						{...(onDrag ? { onDrag } : {})}
					/>
				</HomeDataContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { onAdd, onClose };
}

const card = (kind: string) =>
	document.querySelector(`li[data-kind="${kind}"]`) as HTMLElement;
const button = (name: string) => screen.getByRole("button", { name });
const words = (kind: string) => card(kind).querySelector("small")?.textContent;

describe("the groups of the panel", () => {
	it("hold every registered tile once, in the order of the approved screens", () => {
		expect(TILE_GROUPS.map((g) => g.title)).toEqual([
			"This computer",
			"Machines and Docker",
			"Network",
			"Safety",
			"Yours",
		]);
		const kinds = TILE_GROUPS.flatMap((g) => g.tiles.map((t) => t.kind));
		expect([...kinds].sort()).toEqual(
			allTiles()
				.map((t) => t.kind)
				.sort(),
		);
		expect(new Set(kinds).size).toBe(32);
		expect(TILE_GROUPS[0]?.tiles.map((t) => t.kind)).toEqual([
			"cpu",
			"memory",
			"disk-io",
			"network",
			"disks",
			"hardware",
			"system-info",
			"clock",
			"top-processes",
		]);
	});
});

describe("the Add tile panel", () => {
	it("beside a wide grid is a panel, not a dialog, with every tile under its group and its size in columns", () => {
		panel();
		const aside = screen.getByRole("complementary", { name: "Add tile" });
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			within(aside).getByText(
				"Drag into the grid, or press Enter for the first free place.",
			),
		).toBeTruthy();
		expect(
			within(aside)
				.getAllByRole("heading", { level: 3 })
				.map((h) => h.textContent),
		).toEqual(TILE_GROUPS.map((g) => g.title));
		expect(aside.querySelectorAll("li.hm-card")).toHaveLength(32);
		expect(words("attention")).toBe("12 wide, 1 high");
		expect(words("memory")).toBe("3 wide, 1 high");
		expect(words("disks")).toBe("6 wide, 1 high");
		expect(words("today")).toBe("3 wide, 2 high");
		expect(words("notes")).toBe("6 wide, 2 high");
		expect(button("Add Memory")).toBeTruthy();
	});

	it("says which tiles are on the Overview, and adds them again all the same", async () => {
		const { onAdd } = panel({ placed: ["cpu"] });
		expect(words("cpu")).toBe("On the Overview");
		await userEvent.click(button("Add CPU, already on the Overview"));
		expect(onAdd).toHaveBeenCalledWith(tileDef("cpu"));
	});

	it("on a phone is a sheet; a tap adds the tile, says so and closes", async () => {
		const before = window.matchMedia;
		onTestFinished(() => {
			window.matchMedia = before;
		});
		mockViewport(false);
		const { onAdd, onClose } = panel({ columns: 2 });
		const sheet = screen.getByRole("dialog", { name: "Add tile" });
		expect(screen.queryByRole("complementary")).toBeNull();
		// no keyboard over the list until the search is asked for
		await waitFor(() =>
			expect(sheet.contains(document.activeElement)).toBe(true),
		);
		expect(document.activeElement).not.toBe(
			within(sheet).getByRole("searchbox"),
		);
		expect(within(sheet).queryByText(/Drag into the grid/)).toBeNull();
		expect(words("memory")).toBe("Half width");
		expect(words("disks")).toBe("Full width");
		await userEvent.click(button("Add Clock and uptime"));
		expect(onAdd).toHaveBeenCalledWith(tileDef("clock"));
		expect(onClose).toHaveBeenCalled();
		expect(await screen.findByText("Clock and uptime added")).toBeTruthy();
	});

	it("searches the names and the groups", async () => {
		panel();
		const search = screen.getByRole("searchbox", { name: "Search tiles" });
		expect(search.getAttribute("placeholder")).toBe("Search tiles");
		await userEvent.type(search, "globe");
		expect(document.querySelectorAll("li.hm-card")).toHaveLength(1);
		expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(1);
		await userEvent.clear(search);
		await userEvent.type(search, "SAFETY");
		expect(
			[...document.querySelectorAll("li.hm-card")].map((li) =>
				li.getAttribute("data-kind"),
			),
		).toEqual(["attention", "backups", "updates", "sessions", "recent-events"]);
		await userEvent.clear(search);
		await userEvent.type(search, "zzz");
		expect(screen.getByText("No tile matches.")).toBeTruthy();
	});

	it("adds with Enter, stays open and keeps the focus on the card", async () => {
		const { onAdd, onClose } = panel();
		button("Add CPU").focus();
		await userEvent.keyboard("{Enter}");
		expect(onAdd).toHaveBeenCalledWith(tileDef("cpu"));
		expect(onClose).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(button("Add CPU"));
	});

	it("starts in the search field and closes with Escape or its button", async () => {
		const { onClose } = panel();
		expect(document.activeElement).toBe(
			screen.getByRole("searchbox", { name: "Search tiles" }),
		);
		await userEvent.keyboard("{Escape}");
		expect(onClose).toHaveBeenCalledTimes(1);
		await userEvent.click(button("Close"));
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it("lists a tile whose feature is off with the reason and no way to add it", () => {
		state.features = ["home", "machines"];
		panel();
		expect(
			within(card("notes")).getByText(
				"Needs the Notes app, which is off on this host.",
			),
		).toBeTruthy();
		expect(within(card("notes")).queryByRole("button")).toBeNull();
		expect(within(card("clock")).getByRole("button")).toBeTruthy();
	});

	it("lists the traffic tiles with 'turn it on in Network > Traffic' while traffic is off", async () => {
		state.traffic = { enabled: false };
		panel();
		const globe = card("network-globe");
		await waitFor(() =>
			expect(
				within(globe).getByText(
					"Needs network traffic: turn it on in Network > Traffic.",
				),
			).toBeTruthy(),
		);
		expect(within(globe).queryByRole("button")).toBeNull();
		expect(
			within(globe)
				.getByRole("link", { name: "Open Traffic" })
				.getAttribute("href"),
		).toBe("/network/traffic");
	});

	it("closes when a card's link to the page that turns the tile on is followed", async () => {
		state.traffic = { enabled: false };
		const { onClose } = panel({ columns: 2 });
		const link = await within(card("network-globe")).findByRole("link", {
			name: "Open Traffic",
		});
		// a new tab leaves this page where it is: the sheet stays
		const user = userEvent.setup();
		await user.keyboard("{Meta>}");
		await user.click(link);
		await user.keyboard("{/Meta}");
		expect(onClose).not.toHaveBeenCalled();
		await user.click(link);
		expect(onClose).toHaveBeenCalled();
	});

	it("draws no live list of processes in a preview: the grid's own tile holds the one lease", async () => {
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				constructor(private cb: (e: unknown[]) => void) {}
				observe() {
					this.cb([{ isIntersecting: true }]);
				}
				disconnect() {}
			},
		);
		panel();
		await waitFor(() => expect(card("top-processes")).not.toBeNull());
		// let the previews that do draw (every other tile) settle before looking
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(state.processesLive).not.toHaveBeenCalled();
	});

	it("lets the traffic tiles be added once traffic is on", async () => {
		panel();
		await waitFor(() =>
			expect(within(card("network-globe")).getByRole("button")).toBeTruthy(),
		);
	});

	it("asks for the choice of a tile that needs one before it adds it", async () => {
		const { onAdd } = panel();
		await userEvent.click(button("Add Quick actions"));
		const dialog = await screen.findByRole("dialog", { name: "Quick actions" });
		const save = within(dialog).getByRole("button", { name: "Save" });
		// nothing chosen: no tile of empty buttons
		expect((save as HTMLButtonElement).disabled).toBe(true);
		await userEvent.click(
			within(dialog).getByRole("checkbox", { name: "Back up everything" }),
		);
		await userEvent.click(
			within(dialog).getByRole("checkbox", { name: "Machines" }),
		);
		await userEvent.click(save);
		expect(onAdd).toHaveBeenCalledWith(tileDef("quick-actions"), {
			actions: [
				{ type: "backup-all" },
				{ type: "open", href: "/machines", label: "Machines" },
			],
		});
	});

	it("adds nothing when the choice is cancelled", async () => {
		const { onAdd } = panel();
		await userEvent.click(button("Add Notes"));
		const dialog = await screen.findByRole("dialog", { name: "Notes" });
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Cancel" }),
		);
		expect(onAdd).not.toHaveBeenCalled();
	});

	it("Notes asks for recent notes or one note, and saves either", async () => {
		state.notes = [
			{
				id: "abcdefghij12",
				kind: "page",
				title: "Plan",
				trashedAt: null,
				updatedAt: 2,
				tags: [],
			},
			{
				id: "zzzzzzzzzz12",
				kind: "page",
				title: "Old",
				trashedAt: 5,
				updatedAt: 3,
				tags: [],
			},
		];
		const { onAdd } = panel();
		await userEvent.click(button("Add Notes"));
		const dialog = await screen.findByRole("dialog", { name: "Notes" });
		await userEvent.click(
			within(dialog).getByRole("radio", { name: "One note" }),
		);
		// the trashed page is not offered
		expect(within(dialog).queryByRole("option", { name: "Old" })).toBeNull();
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(onAdd).toHaveBeenCalledWith(tileDef("notes"), {
			noteId: "abcdefghij12",
		});
	});

	it("gives the focus back to the card after the sheet of a choice, cancelled or saved", async () => {
		panel();
		button("Add Quick actions").focus();
		await userEvent.keyboard("{Enter}");
		await screen.findByRole("dialog", { name: "Quick actions" });
		await userEvent.keyboard("{Escape}");
		await waitFor(() =>
			expect(document.activeElement).toBe(button("Add Quick actions")),
		);
		await userEvent.keyboard("{Enter}");
		const dialog = await screen.findByRole("dialog", { name: "Quick actions" });
		await userEvent.click(
			within(dialog).getByRole("checkbox", { name: "Back up everything" }),
		);
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(document.activeElement).toBe(button("Add Quick actions")),
		);
	});

	it("Escape empties the search first, from the field or a card, and closes only then", async () => {
		const { onClose } = panel();
		const search = screen.getByRole("searchbox", {
			name: "Search tiles",
		}) as HTMLInputElement;
		await userEvent.type(search, "cp");
		await userEvent.keyboard("{Escape}");
		expect(search.value).toBe("");
		expect(onClose).not.toHaveBeenCalled();
		await userEvent.type(search, "cp");
		button("Add CPU").focus();
		await userEvent.keyboard("{Escape}");
		expect(search.value).toBe("");
		expect(onClose).not.toHaveBeenCalled();
		await userEvent.keyboard("{Escape}");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("says in a live region that no tile matches", async () => {
		panel();
		const region = within(
			screen.getByRole("complementary", { name: "Add tile" }),
		).getByRole("status");
		expect(region.textContent).toBe("");
		await userEvent.type(screen.getByRole("searchbox"), "zzz");
		expect(region.textContent).toBe("No tile matches.");
	});

	it("on a touch screen offers a tap, not a drag or Enter", () => {
		const before = window.matchMedia;
		onTestFinished(() => {
			window.matchMedia = before;
		});
		mockViewport(true, { touch: true });
		panel({ onDrag: vi.fn() });
		expect(screen.getByText("Tap a tile to add it.")).toBeTruthy();
		expect(screen.queryByText(/Drag into the grid/)).toBeNull();
		expect(card("cpu").querySelector(".lucide-grip-vertical")).toBeNull();
		expect(card("cpu").querySelector(".lucide-plus")).not.toBeNull();
	});

	it("hands a press on a card to the drag, and a drag that moved is no click", async () => {
		const onDrag = vi.fn(
			(
				_event: unknown,
				_def: unknown,
				on: { moved: () => void; drop: (at: { x: number; y: number }) => void },
			) => {
				on.moved();
				on.drop({ x: 6, y: 2 });
			},
		);
		const { onAdd } = panel({ onDrag });
		await userEvent.click(button("Add CPU"));
		expect(onDrag).toHaveBeenCalledTimes(1);
		// once, where it was dropped
		expect(onAdd.mock.calls).toEqual([
			[tileDef("cpu"), undefined, { x: 6, y: 2 }],
		]);
	});
});
