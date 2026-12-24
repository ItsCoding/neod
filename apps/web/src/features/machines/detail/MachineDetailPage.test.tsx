import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { DEBIAN, detailOf, machine } from "@/features/machines/test-fixtures";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { MachineDetailPage, resolveTab } from "./MachineDetailPage";
import { DETAIL_TABS } from "./tabs";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	features: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
	stats: vi.fn(),
	logs: vi.fn(),
	hostInfo: vi.fn(),
	isoList: vi.fn(),
	terminalStatus: vi.fn(),
	originals: vi.fn(),
	attention: vi.fn(),
	settlePlan: vi.fn(),
	settle: vi.fn(),
	boxes: vi.fn(),
	list: vi.fn(),
	setColour: vi.fn(),
	remove: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		look: { custom: { list: { query: async () => [] } } },
		machines: {
			list: { query: mocks.list },
			colour: { set: { mutate: mocks.setColour } },
			delete: { mutate: mocks.remove },
			get: { query: mocks.get },
			watch: { subscribe: mocks.watch },
			capacity: { query: mocks.capacity },
			stats: { query: mocks.stats },
			statsLive: { subscribe: () => ({ unsubscribe: () => {} }) },
			logs: { query: mocks.logs },
			terminal: { status: { query: mocks.terminalStatus } },
			originals: { query: mocks.originals },
			moveSettlePlan: { query: mocks.settlePlan },
			moveSettle: { mutate: mocks.settle },
			originalOnlyOnCopy: { query: async () => ({ kinds: [] }) },
		},
		boxes: {
			list: { query: mocks.boxes },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		jobs: { list: { query: async () => [] } },
		attention: {
			list: { query: mocks.attention },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		iso: { list: { query: mocks.isoList } },
	},
}));

// The console itself is tested in ConsoleTab.test.tsx; here it only has to be on the page.
vi.mock("@/features/machines/detail/ConsoleTab", () => ({
	ConsoleTab: () => <p>console here</p>,
}));

/** An app frame around the page, as a window of the native shell gives it (`wide: false` is a frame under 640 px). */
const frameHost = (wide: boolean): AppHost => ({
	kind: "window",
	app: "machines",
	wide,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
});

/** Renders the detail page for `name` inside a small router, so links and params are real. */
function renderDetail(
	name: string,
	path = `/machines/${name}`,
	host: AppHost | null = null,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<Outlet />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const detailRoute = createRoute({
		getParentRoute: () => root,
		path: "/machines/$name/$tab",
		component: function Detail() {
			const params = detailRoute.useParams();
			return (
				<MachineDetailPage
					name={params.name}
					tab={resolveTab(params.tab, DETAIL_TABS)}
					tabs={DETAIL_TABS}
				/>
			);
		},
	});
	const overviewRoute = createRoute({
		getParentRoute: () => root,
		path: "/machines/$name",
		component: function Overview() {
			const params = overviewRoute.useParams();
			return (
				<MachineDetailPage
					name={params.name}
					tab="overview"
					tabs={DETAIL_TABS}
				/>
			);
		},
	});
	const router = createRouter({
		routeTree: root.addChildren([overviewRoute, detailRoute]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	render(
		<AppHostContext.Provider value={host}>
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</AppHostContext.Provider>,
	);
	return router;
}

beforeEach(() => {
	mocks.terminalStatus
		.mockReset()
		.mockResolvedValue({ enrolled: false, user: null, tmux: null });
	mocks.get.mockReset().mockResolvedValue(detailOf(DEBIAN));
	mocks.features
		.mockReset()
		.mockResolvedValue(["home", "machines", "terminal"]);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.capacity.mockReset().mockResolvedValue({
		threads: 12,
		memoryMiB: 32768,
		pool: { availableBytes: 519 * 1024 ** 3 },
	});
	mocks.stats.mockReset().mockResolvedValue([]);
	mocks.logs.mockReset().mockResolvedValue([]);
	mocks.hostInfo.mockReset().mockResolvedValue({
		hostname: "neo-host",
		os: "Debian",
		timeZone: "Europe/Berlin",
	});
	mocks.isoList.mockReset().mockResolvedValue([]);
	mocks.originals.mockReset().mockResolvedValue([]);
	mocks.attention.mockReset().mockResolvedValue([]);
	mocks.boxes.mockReset().mockResolvedValue([LOCAL]);
	mocks.list.mockReset().mockResolvedValue([DEBIAN]);
	mocks.setColour
		.mockReset()
		.mockImplementation(async ({ color }) => ({ ...DEBIAN, color }));
	mockViewport(true);
});

const headerOf = () => document.querySelector("section.hero") as HTMLElement;

describe("MachineDetailPage", () => {
	it("header shows Restart pending when pendingRestart is not empty", async () => {
		mocks.get.mockResolvedValue({
			...detailOf(DEBIAN),
			pendingRestart: ["vcpus"],
		});
		renderDetail(DEBIAN.name);
		expect(await screen.findByText("Restart pending")).toBeTruthy();
	});

	it("follows machines.watch: an upsert switches the open machine from Stopped to Running", async () => {
		let onData: (event: unknown) => void = () => {};
		mocks.watch.mockImplementation(
			(_input: unknown, handlers: { onData: typeof onData }) => {
				onData = handlers.onData;
				return { unsubscribe: () => {} };
			},
		);
		mocks.get.mockResolvedValue(detailOf({ ...DEBIAN, state: "stopped" }));
		renderDetail(DEBIAN.name);
		await screen.findByRole("heading", { level: 1 });
		const badges = headerOf().querySelector(".hero-badges") as HTMLElement;
		expect(within(badges).getByText("Stopped")).toBeTruthy();
		act(() =>
			onData({ kind: "upsert", machine: { ...DEBIAN, state: "running" } }),
		);
		expect(await within(badges).findByText("Running")).toBeTruthy();
	});

	it("a 404 machine shows the not-found empty state", async () => {
		mocks.get.mockRejectedValue(trpcError("No such machine", "NOT_FOUND"));
		renderDetail("ghost");
		expect(await screen.findByText("No machine called “ghost”")).toBeTruthy();
	});

	it("the page of a machine that is on neither box has the notice of its move and its button", async () => {
		mocks.features.mockResolvedValue(["home", "machines", "settings"]);
		mocks.boxes.mockResolvedValue([LOCAL, SECOND]);
		mocks.get.mockRejectedValue(trpcError("No such machine", "NOT_FOUND"));
		mocks.originals.mockResolvedValue([
			{
				uuid: DEBIAN.id,
				name: DEBIAN.name,
				fromBox: "local",
				toBox: SECOND.id,
				state: "moving",
				movedAt: 0,
				bytes: 1,
				volumes: [],
				canGoBack: false,
				canDelete: false,
			},
		]);
		mocks.attention.mockResolvedValue([
			{
				id: `machine-move:${DEBIAN.id}`,
				level: "warn",
				title: `The move of ${DEBIAN.name} is not finished`,
				detail: "Its definition is on no box.",
				href: "/machines",
				action: "settle-move",
			},
		]);
		renderDetail(DEBIAN.name);
		expect(
			await screen.findByRole("button", { name: "Settle this move…" }),
		).toBeTruthy();
		expect(screen.getByText("Its definition is on no box.")).toBeTruthy();
		// settling brings the machine back, and with it another page: the dialog still says what was done
		mocks.settlePlan.mockResolvedValue({
			name: DEBIAN.name,
			facts: [],
			choices: [
				{ id: "define-original", label: "Settle this move", will: "Again." },
			],
			warning: null,
			refused: null,
			away: [],
			seen: "0123456789abcdef",
		});
		mocks.settle.mockImplementation(async () => {
			mocks.get.mockResolvedValue(detailOf(DEBIAN));
			mocks.attention.mockResolvedValue([]);
			return { message: "It is defined on box 1 again." };
		});
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Settle this move…" }));
		await user.click(
			await screen.findByRole("button", { name: "Settle this move" }),
		);
		expect(
			await screen.findByRole("heading", { level: 1, hidden: true }),
		).toBeTruthy();
		expect(screen.getByText("It is defined on box 1 again.")).toBeTruthy();
	});

	it("Export and Open terminal are absent without their features", async () => {
		const user = userEvent.setup();
		renderDetail(DEBIAN.name);
		await user.click(
			await screen.findByRole("button", {
				name: `More actions for ${DEBIAN.name}`,
			}),
		);
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByText("Rename…")).toBeTruthy();
		expect(within(menu).queryByText("Export / convert…")).toBeNull();
		expect(within(menu).queryByText("Open terminal")).toBeNull();
	});

	it("Open terminal appears with terminal.vms", async () => {
		mocks.features.mockResolvedValue([
			"home",
			"machines",
			"terminal",
			"terminal.vms",
		]);
		const user = userEvent.setup();
		renderDetail(DEBIAN.name);
		await user.click(
			await screen.findByRole("button", {
				name: `More actions for ${DEBIAN.name}`,
			}),
		);
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByText("Open terminal")).toBeTruthy();
	});

	it("opens the Hardware tab for the hardware URL and the Overview for the name", async () => {
		renderDetail(DEBIAN.name, `/machines/${DEBIAN.name}/hardware`);
		expect(await screen.findByText("Virtual CPUs")).toBeTruthy();
		expect(screen.queryByText("Recent events")).toBeNull();
	});

	it("lists the Console, Snapshots and Logs tabs next to Overview and Hardware", async () => {
		renderDetail(DEBIAN.name);
		const tabs = await screen.findByRole("tablist", {
			name: "Machine sections",
		});
		expect(
			within(tabs)
				.getAllByRole("tab")
				.map((link) => link.textContent?.trim()),
		).toEqual(["Overview", "Console", "Hardware", "Snapshots", "Logs"]);
		expect(resolveTab("console", DETAIL_TABS)).toBe("console");
		expect(resolveTab("snapshots", DETAIL_TABS)).toBe("snapshots");
		expect(resolveTab("logs", DETAIL_TABS)).toBe("logs");
	});

	it("the header has a Console button on every tab but the Console tab (M-8)", async () => {
		renderDetail(DEBIAN.name);
		await screen.findByRole("tablist", { name: "Machine sections" });
		expect(
			within(headerOf()).getByRole("link", { name: "Console" }),
		).toBeTruthy();
	});

	it("on the Console tab the header has no Console button (its toolbar is the way in)", async () => {
		renderDetail(DEBIAN.name, `/machines/${DEBIAN.name}/console`);
		await screen.findByText("console here");
		expect(
			within(headerOf()).queryByRole("link", { name: "Console" }),
		).toBeNull();
		expect(
			within(headerOf()).getByRole("button", { name: "Restart" }),
		).toBeTruthy();
	});

	it("resolves old tab names to their new tab", () => {
		expect(resolveTab("settings", DETAIL_TABS)).toBe("hardware");
		expect(resolveTab("vitals", DETAIL_TABS)).toBe("overview");
		expect(resolveTab("backups", DETAIL_TABS)).toBe("backups");
		expect(resolveTab("nonsense", DETAIL_TABS)).toBe("overview");
	});

	it("has no accessibility violations", async () => {
		renderDetail(DEBIAN.name);
		await screen.findByRole("tablist");
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("uses the machine name as the title when there is none", async () => {
		mocks.get.mockResolvedValue(
			detailOf(machine({ name: "plain-vm", state: "stopped" })),
		);
		renderDetail("plain-vm");
		expect(
			await screen.findByRole("heading", { level: 1, name: /plain-vm/ }),
		).toBeTruthy();
	});
});

describe("MachineDetailPage tab strip", () => {
	it("snapshots badge shows the count", async () => {
		mocks.get.mockResolvedValue({ ...detailOf(DEBIAN), snapshotCount: 3 });
		renderDetail("dev-debian-01");
		const tab = await screen.findByRole("tab", { name: /Snapshots/ });
		expect(within(tab).getByText("3")).toBeTruthy();
	});

	it("no badge without snapshots", async () => {
		renderDetail("dev-debian-01");
		const tab = await screen.findByRole("tab", { name: /Snapshots/ });
		expect(tab.querySelector(".count")).toBeNull();
	});

	it("the Backups tab is there only with the machines.backups feature", async () => {
		renderDetail("dev-debian-01");
		await screen.findByRole("tab", { name: /Snapshots/ });
		expect(screen.queryByRole("tab", { name: /Backups/ })).toBeNull();
	});

	it("shows the Backups tab with the feature on", async () => {
		mocks.features.mockResolvedValue(["home", "machines", "machines.backups"]);
		renderDetail("dev-debian-01");
		expect(await screen.findByRole("tab", { name: /Backups/ })).toBeTruthy();
	});

	it("the tabs sit under the hero card, and navigate inside the window", async () => {
		const user = userEvent.setup();
		const router = renderDetail("dev-debian-01", undefined, frameHost(true));
		const strip = await screen.findByRole("tablist", {
			name: "Machine sections",
		});
		const hero = headerOf();
		expect(
			hero.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		await user.click(within(strip).getByRole("tab", { name: /Hardware/ }));
		await screen.findByText("Virtual CPUs");
		expect(router.state.location.pathname).toBe(
			"/machines/dev-debian-01/hardware",
		);
	});

	it("a frame under 640 px shows the tabs as pills, a wide one as the underline strip", async () => {
		renderDetail("dev-debian-01", undefined, frameHost(false));
		const compact = await screen.findByRole("tablist", {
			name: "Machine sections",
		});
		expect(compact.classList.contains("is-pills")).toBe(true);
		cleanup();
		renderDetail("dev-debian-01", undefined, frameHost(true));
		const wide = await screen.findByRole("tablist", {
			name: "Machine sections",
		});
		expect(wide.classList.contains("is-pills")).toBe(false);
	});

	it("the strip is inset like the click dummy (tabs-flush)", async () => {
		renderDetail("dev-debian-01");
		const strip = await screen.findByRole("tablist", {
			name: "Machine sections",
		});
		expect(strip.classList.contains("tabs-flush")).toBe(true);
		expect(strip.classList.contains("mch-tabs")).toBe(true);
	});
});

describe("deleting a machine", () => {
	it("leaves its page for the list, marked as done so that nothing is asked", async () => {
		const user = userEvent.setup();
		mocks.features.mockResolvedValue(["machines", "settings"]);
		mocks.get.mockResolvedValue(detailOf({ ...DEBIAN, state: "stopped" }));
		mocks.remove.mockResolvedValue({ ok: true });
		const router = renderDetail(DEBIAN.name);
		await user.click(await screen.findByRole("button", { name: /^More/ }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
		await user.type(
			await screen.findByPlaceholderText(DEBIAN.name),
			DEBIAN.name,
		);
		await user.click(screen.getByRole("button", { name: "Delete machine" }));
		await waitFor(() =>
			expect(router.history.location.pathname).toBe("/machines"),
		);
		expect(router.history.location.state).toMatchObject(DONE);
	});
});

describe("the delete dialog of a machine that was moved", () => {
	const open = async (state: "kept" | "deleting") => {
		mocks.features.mockResolvedValue(["home", "machines", "settings"]);
		mocks.boxes.mockResolvedValue([LOCAL, SECOND]);
		mocks.get.mockResolvedValue({
			...detailOf({ ...DEBIAN, state: "stopped" }),
			box: SECOND.id,
			tpm: true,
		});
		mocks.originals.mockResolvedValue([
			{
				uuid: DEBIAN.id,
				name: DEBIAN.name,
				fromBox: "local",
				toBox: SECOND.id,
				state,
				movedAt: 0,
				bytes: 1,
				volumes: [],
				canGoBack: state === "kept",
				canDelete: state === "kept",
			},
		]);
		renderDetail(DEBIAN.name);
		const user = userEvent.setup();
		// the menu gets its entries of the move once the originals are read
		if (state === "kept") await screen.findByText(/Moved here from/);
		await user.click(await screen.findByRole("button", { name: /^More/ }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
		return await screen.findByRole("dialog");
	};

	it("says that the original is kept", async () => {
		const dialog = await open("kept");
		await within(dialog).findByText(/is kept on/);
	});

	it("says only that it is being deleted while it is", async () => {
		const dialog = await open("deleting");
		await within(dialog).findByText(
			"The original of this machine is being deleted",
		);
		expect(dialog.textContent).not.toContain("is kept on");
	});
});

describe("a machine's own colour", () => {
	const headerTile = () =>
		headerOf().querySelector<HTMLElement>(".bx-tile[data-colour]");
	const shown = () => headerTile()?.style.getPropertyValue("--c-dark");
	const radio = (name: string) =>
		screen.getByRole("radio", { name }) as HTMLInputElement;

	beforeEach(() => {
		mocks.features.mockResolvedValue(["machines", "settings"]);
	});

	it("with one box and nothing picked the header is as before: a plain tile", async () => {
		renderDetail(DEBIAN.name);
		expect(
			await screen.findByRole("radio", { name: "Like its box (blue)" }),
		).toBeTruthy();
		expect(headerOf().querySelector("[data-colour]")).toBeNull();
		expect(headerOf().querySelector(".tile-lg")).not.toBeNull();
	});

	it("is picked on the Overview, applies at once and shows in the header", async () => {
		const user = userEvent.setup();
		renderDetail(DEBIAN.name);
		await screen.findByRole("radio", { name: "Like its box (blue)" });
		await user.click(radio("Violet"));
		expect(mocks.setColour).toHaveBeenCalledWith({
			id: DEBIAN.id,
			color: "violet",
		});
		await waitFor(() => expect(shown()).toBe("#a78bfa"));
		expect(radio("Violet").checked).toBe(true);
		await user.click(radio("Like its box (blue)"));
		expect(mocks.setColour).toHaveBeenLastCalledWith({
			id: DEBIAN.id,
			color: null,
		});
		await waitFor(() => expect(headerTile()).toBeNull());
	});

	it("shows a pick as picked at once, before the answer is there", async () => {
		mocks.setColour.mockReturnValue(new Promise(() => {}));
		renderDetail(DEBIAN.name);
		await screen.findByRole("radio", { name: "Like its box (blue)" });
		fireEvent.click(radio("Violet"));
		expect(radio("Violet").checked).toBe(true);
	});

	it("takes the box's colour once another machine has one of its own", async () => {
		mocks.list.mockResolvedValue([
			DEBIAN,
			machine({ name: "web-01", color: "pink" }),
		]);
		renderDetail(DEBIAN.name);
		await waitFor(() => expect(shown()).toBe("#5aa0ff"));
	});

	it("shows where the colour shows, with a picture in that colour", async () => {
		renderDetail(DEBIAN.name);
		await screen.findByRole("radio", { name: "Like its box (blue)" });
		const card = screen
			.getByRole("heading", { name: "Where this colour shows" })
			.closest(".card") as HTMLElement;
		expect(card.textContent).toContain(
			"The list of machines, this page's header, and everything in Terminal.",
		);
		expect(card.querySelector("[data-colour]")).toBeNull();
		fireEvent.click(radio("Violet"));
		await waitFor(() =>
			expect(
				card
					.querySelector<HTMLElement>(".bx-ptab")
					?.style.getPropertyValue("--c-dark"),
			).toBe("#a78bfa"),
		);
		expect(card.querySelector(".nv-h .bx-dot")).not.toBeNull();
		expect(card.querySelector(".nv-i[data-colour]")).not.toBeNull();
	});

	it("names the box in the header once there is a second one, and not before", async () => {
		renderDetail(DEBIAN.name);
		await screen.findByRole("radio", { name: "Like its box (blue)" });
		expect(headerOf().querySelector(".mch-on")).toBeNull();
		cleanup();
		mocks.boxes.mockResolvedValue([LOCAL, SECOND]);
		renderDetail(DEBIAN.name);
		await waitFor(() =>
			expect(headerOf().querySelector(".mch-on")?.textContent).toBe(
				`· on ${LOCAL.name}`,
			),
		);
	});

	it("says when it could not be changed", async () => {
		const user = userEvent.setup();
		mocks.setColour.mockRejectedValue(
			trpcError("There is no such machine", "NOT_FOUND"),
		);
		renderDetail(DEBIAN.name);
		await screen.findByRole("radio", { name: "Like its box (blue)" });
		await user.click(radio("Violet"));
		expect(
			await screen.findByText(`Could not change the colour of ${DEBIAN.name}`),
		).toBeTruthy();
		expect(radio("Like its box (blue)").checked).toBe(true);
	});

	it("is changed in a sheet on a phone, and only Save changes it", async () => {
		const user = userEvent.setup();
		mockViewport(false);
		renderDetail(DEBIAN.name);
		const open = () =>
			screen.getByRole("button", {
				name: `Change the colour of ${DEBIAN.name}`,
			});
		await screen.findByText("Colour: like its box");
		expect(screen.queryByRole("radio")).toBeNull();
		await user.click(open());
		expect(
			screen.getByRole("dialog", { name: `Colour of ${DEBIAN.name}` }),
		).toBeTruthy();
		await user.click(radio("Orange"));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(mocks.setColour).not.toHaveBeenCalled();
		await user.click(open());
		expect(radio("Like its box (blue)").checked).toBe(true);
		await user.click(radio("Orange"));
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setColour).toHaveBeenCalledWith({
			id: DEBIAN.id,
			color: "orange",
		});
		await screen.findByText("Colour: Orange");
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});
