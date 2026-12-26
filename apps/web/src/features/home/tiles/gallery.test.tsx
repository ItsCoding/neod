import {
	GALLERY_TILE_KINDS,
	NetworkDevicesTileConfig,
	QuickActionsTileConfig,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AddTileSheet } from "../grid/AddTileSheet";
import { HomeDataContext } from "./home-data";
import { OPEN_PAGES, RUN_ACTIONS } from "./quick-actions";
import { allTiles, tileDef } from "./registry";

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
// no router around the sheet: the links are the real ones, over a router that goes nowhere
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
	// no tile reports itself on screen: a gallery card draws no preview (the tiles have their own tests)
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	onTestFinished(() => void vi.unstubAllGlobals());
});

function sheet(onAdd = vi.fn(), onClose = vi.fn(), columns = 4) {
	// As on the Overview, which opens the sheet: a preview reads the same data as the tile on the grid.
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
					<AddTileSheet columns={columns} onAdd={onAdd} onClose={onClose} />
				</HomeDataContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { onAdd, onClose };
}

describe("every registered tile", () => {
	it("is one of the thirty-one kinds, declares its sizes with the default among them, and has a blurb and an icon", () => {
		const kinds = allTiles().map((d) => d.kind);
		expect(new Set(kinds).size).toBe(31);
		for (const kind of GALLERY_TILE_KINDS) expect(tileDef(kind)).toBeDefined();
		for (const def of allTiles()) {
			expect(def.sizes.length).toBeGreaterThan(0);
			expect(def.sizes).toContain(def.defaultSize);
			expect(new Set(def.sizes).size).toBe(def.sizes.length);
			expect(def.blurb.length).toBeGreaterThan(10);
			expect(def.icon).toBeTruthy();
		}
	});

	it("opens the page of the spec table (a tile of buttons or a clock opens nothing of its own)", () => {
		const open = (kind: (typeof GALLERY_TILE_KINDS)[number], config?: never) =>
			tileDef(kind)?.open(config);
		expect(open("top-processes")).toBe("/activity/processes?box=local");
		expect(open("top-containers")).toBe("/activity/containers?box=local");
		expect(open("hardware")).toBe("/activity/hardware?box=local");
		expect(open("speed-test")).toBe("/network/speed");
		expect(open("network-devices")).toBe("/network/devices");
		expect(open("updates")).toBe("/maintenance");
		expect(open("published-apps")).toBe("/docker");
		expect(open("sessions")).toBe("/settings/sign-in");
		expect(open("tailscale")).toBe("/settings/tailscale");
		expect(open("notes")).toBe("/notes");
		expect(open("drop")).toBe("/drop");
		expect(open("assistant")).toBe("/assistant");
		expect(open("system-info")).toBe("/settings/about");
		expect(open("network-globe")).toBe("/network/traffic");
		expect(open("connections")).toBe("/network/traffic");
		expect(open("traffic")).toBe("/network/traffic");
		expect(open("top-talkers")).toBe("/network");
		for (const kind of ["clock", "quick-actions", "web-apps"] as const)
			expect(open(kind)).toBeNull();
	});

	it("the Notes tile opens the chosen note", () => {
		expect(tileDef("notes")?.open({ noteId: "abcdefghij12" })).toBe(
			"/notes/abcdefghij12",
		);
		expect(tileDef("notes")?.open({ noteId: "../x" })).toBe("/notes");
	});

	it("a tile that needs a feature names it, with the words the gallery gives when it is off", () => {
		const gated = allTiles().filter((d) => d.feature !== undefined);
		expect(gated.map((d) => d.kind)).toEqual(
			expect.arrayContaining([
				"top-processes",
				"top-containers",
				"hardware",
				"speed-test",
				"network-devices",
				"updates",
				"published-apps",
				"tailscale",
				"notes",
				"today",
				"assistant",
				"web-apps",
				"network-globe",
				"connections",
				"traffic",
				"top-talkers",
				"backups",
			]),
		);
		expect(tileDef("backups")?.feature).toBe("settings.backups");
		for (const def of gated.filter((d) =>
			GALLERY_TILE_KINDS.includes(d.kind as never),
		))
			expect(def.featureOff).toMatch(/^Needs /);
	});

	it("the four traffic tiles need network traffic turned on", () => {
		for (const kind of [
			"network-globe",
			"connections",
			"traffic",
			"top-talkers",
		] as const)
			expect(tileDef(kind)?.useNeeds).toBeTypeOf("function");
	});

	it("the tiles that need a choice have a settings sheet; their sample config is valid", () => {
		for (const kind of [
			"notes",
			"quick-actions",
			"network-devices",
			"web-apps",
		] as const)
			expect(tileDef(kind)?.configure).toBeTypeOf("function");
		expect(
			QuickActionsTileConfig.safeParse(tileDef("quick-actions")?.previewConfig)
				.success,
		).toBe(true);
		expect(NetworkDevicesTileConfig.safeParse({ macs: [] }).success).toBe(true);
	});
});

describe("the quick action list", () => {
	it("offers a page to open, and the three runs that ask first", () => {
		expect(RUN_ACTIONS.map((a) => a.type)).toEqual([
			"backup-all",
			"check-updates",
			"speed-test",
		]);
		// Back up everything asks with the Backups app's own dialog; the other two have words of their own
		for (const a of RUN_ACTIONS.filter((x) => x.type !== "backup-all")) {
			expect(a.ask?.title.endsWith("?")).toBe(true);
			expect(a.ask?.confirm.length).toBeGreaterThan(0);
		}
		for (const page of OPEN_PAGES) {
			expect(page.href).toMatch(/^\/[a-z]/);
			expect(
				QuickActionsTileConfig.safeParse({
					actions: [{ type: "open", href: page.href, label: page.label }],
				}).success,
			).toBe(true);
		}
	});
});

describe("the Add tile gallery", () => {
	it("has a card for every tile, with its name, its line and a chip per size", () => {
		sheet();
		const cards = document.querySelectorAll("li.hm-gc");
		expect(cards).toHaveLength(31);
		const memory = document.querySelector(
			'li[data-kind="memory"]',
		) as HTMLElement;
		expect(within(memory).getByText("Memory")).toBeTruthy();
		expect(
			within(memory).getByRole("button", { name: "Add Memory, Small (1 × 1)" }),
		).toBeTruthy();
		expect(
			within(memory).getByRole("button", { name: "Add Memory, Large (2 × 2)" }),
		).toBeTruthy();
	});

	it("shows only the distinct sizes in a narrow grid (a full row is two columns there)", () => {
		sheet(vi.fn(), vi.fn(), 2);
		const disks = document.querySelector(
			'li[data-kind="disks"]',
		) as HTMLElement;
		const names = within(disks)
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"Add Disks, Wide (2 × 1)",
			"Add Disks, Large (2 × 2)",
		]);
	});

	it("adds a tile in the size of the chip and closes", async () => {
		const { onAdd, onClose } = sheet();
		await userEvent.click(
			screen.getByRole("button", {
				name: "Add Clock and uptime, Wide (2 × 1)",
			}),
		);
		expect(onAdd).toHaveBeenCalledWith(tileDef("clock"), "2x1");
		expect(onClose).toHaveBeenCalled();
	});

	it("lists a tile whose feature is off with the reason and no way to add it", () => {
		state.features = ["home", "machines"];
		sheet();
		const notes = document.querySelector(
			'li[data-kind="notes"]',
		) as HTMLElement;
		expect(
			within(notes).getByText(
				"Needs the Notes app, which is off on this host.",
			),
		).toBeTruthy();
		expect(within(notes).queryByRole("button")).toBeNull();
		// a tile that needs nothing is still there
		const clock = document.querySelector(
			'li[data-kind="clock"]',
		) as HTMLElement;
		expect(within(clock).getAllByRole("button").length).toBeGreaterThan(0);
	});

	it("lists the traffic tiles with 'turn it on in Network > Traffic' while traffic is off", async () => {
		state.traffic = { enabled: false };
		sheet();
		const globe = document.querySelector(
			'li[data-kind="network-globe"]',
		) as HTMLElement;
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

	it("closes the gallery when a card's link to the page that turns the tile on is followed", async () => {
		state.traffic = { enabled: false };
		const { onClose } = sheet();
		const globe = document.querySelector(
			'li[data-kind="network-globe"]',
		) as HTMLElement;
		const link = await within(globe).findByRole("link", {
			name: "Open Traffic",
		});
		// a new tab leaves this page where it is: the gallery stays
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
		sheet();
		await waitFor(() =>
			expect(
				document.querySelector('li[data-kind="top-processes"]'),
			).not.toBeNull(),
		);
		// let the previews that do draw (every other tile) settle before looking
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(state.processesLive).not.toHaveBeenCalled();
	});

	it("lets the traffic tiles be added once traffic is on", async () => {
		sheet();
		const globe = document.querySelector(
			'li[data-kind="network-globe"]',
		) as HTMLElement;
		await waitFor(() =>
			expect(within(globe).getAllByRole("button").length).toBe(2),
		);
	});

	it("asks for the choice of a tile that needs one before it adds it", async () => {
		const { onAdd } = sheet();
		await userEvent.click(
			screen.getByRole("button", { name: "Add Quick actions, Wide (2 × 1)" }),
		);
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
		expect(onAdd).toHaveBeenCalledWith(tileDef("quick-actions"), "2x1", {
			actions: [
				{ type: "backup-all" },
				{ type: "open", href: "/machines", label: "Machines" },
			],
		});
	});

	it("adds nothing when the choice is cancelled", async () => {
		const { onAdd } = sheet();
		await userEvent.click(
			screen.getByRole("button", { name: "Add Notes, Large (2 × 2)" }),
		);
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
		const { onAdd } = sheet();
		await userEvent.click(
			screen.getByRole("button", { name: "Add Notes, Large (2 × 2)" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Notes" });
		await userEvent.click(
			within(dialog).getByRole("radio", { name: "One note" }),
		);
		// the trashed page is not offered
		expect(within(dialog).queryByRole("option", { name: "Old" })).toBeNull();
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(onAdd).toHaveBeenCalledWith(tileDef("notes"), "2x2", {
			noteId: "abcdefghij12",
		});
	});
});
