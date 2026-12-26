import type { ProcessesOverviewEvent } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	useScreenState,
} from "@/features/native/ScreenChrome";
import { proc as processOf, sample } from "@/features/processes/fixtures";
import { mockViewport } from "@/test/media";
import { ActivityPage } from "./ActivityPage";
import { hwFacts, reading } from "./hardware/fixtures";
import { events, facts, GIB, points, row, snapshot } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	history: vi.fn(),
	series: vi.fn(),
	system: vi.fn(),
	events: vi.fn(),
	features: vi.fn(),
	hostInfo: vi.fn(),
	procOverview: vi.fn(),
	hwLive: vi.fn(),
	hwFacts: vi.fn(),
	hwSeries: vi.fn(),
	hwPrice: vi.fn(),
	confirm: vi.fn(),
}));

vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		processes: { overview: { subscribe: mocks.procOverview } },
		settings: { activity: { price: { get: { query: mocks.hwPrice } } } },
		activity: {
			live: { subscribe: mocks.subscribe },
			history: { query: mocks.history },
			series: { query: mocks.series },
			system: { query: mocks.system },
			events: { query: mocks.events },
			hardware: {
				live: { subscribe: mocks.hwLive },
				facts: { query: mocks.hwFacts },
				series: { query: mocks.hwSeries },
			},
		},
	},
}));

vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		...props
	}: {
		href: string;
		children?: ReactNode;
	}) => (
		<a href={href} {...props}>
			{children}
		</a>
	),
	useGo: () => vi.fn(),
	isPlainClick: () => true,
}));

type Handlers = {
	onData: (event: unknown) => void;
	onConnectionStateChange: (state: { state: string }) => void;
};
let live: Handlers;
type ProcHandlers = { onData: (event: ProcessesOverviewEvent) => void };
let proc: ProcHandlers;
type HwHandlers = { onData: (live: unknown) => void };
let hw: HwHandlers;

/** The title and subtitle the page declared to the chrome of its window or phone app. */
function ScreenProbe() {
	const options = useScreenState()?.options;
	return (
		<p data-testid="screen">
			{options ? `${options.title} | ${options.subtitle ?? ""}` : "none"}
		</p>
	);
}

function hostOf(patch: Partial<AppHost>): AppHost {
	return {
		kind: "window",
		app: "activity",
		wide: true,
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
		...patch,
	};
}

function mount(tab?: string, host?: AppHost) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const page = (
		<main>
			<ActivityPage tab={tab} />
		</main>
	);
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				{host ? (
					<AppHostContext.Provider value={host}>
						<ScreenChromeProvider>
							<ScreenProbe />
							{page}
						</ScreenChromeProvider>
					</AppHostContext.Provider>
				) : (
					page
				)}
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const emit = (event: unknown) => act(() => live.onData(event));

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mockViewport(true);
	mocks.features.mockResolvedValue(["home", "activity", "docker", "machines"]);
	mocks.hostInfo.mockResolvedValue({ timeZone: "UTC" });
	mocks.history.mockResolvedValue(points(30));
	mocks.series.mockResolvedValue([]);
	mocks.system.mockResolvedValue(facts());
	mocks.events.mockResolvedValue(events);
	mocks.subscribe.mockImplementation((_input: unknown, handlers: Handlers) => {
		live = handlers;
		return { unsubscribe: () => {} };
	});
	mocks.procOverview.mockImplementation(
		(_input: unknown, handlers: ProcHandlers) => {
			proc = handlers;
			return { unsubscribe: () => {} };
		},
	);
	mocks.hwLive.mockImplementation((_input: unknown, handlers: HwHandlers) => {
		hw = handlers;
		return { unsubscribe: () => {} };
	});
	mocks.hwFacts.mockResolvedValue(hwFacts());
	mocks.hwSeries.mockResolvedValue([]);
	mocks.hwPrice.mockResolvedValue(null);
});

describe("tabs", () => {
	it("shows Overview, Processes, Disk use, Hardware, Containers, Machines, System", async () => {
		mount();
		const tablist = await screen.findByRole("tablist", {
			name: "Activity sections",
		});
		await waitFor(() =>
			expect(
				within(tablist)
					.getAllByRole("tab")
					.map((t) => t.textContent),
			).toEqual([
				"Overview",
				"Processes",
				"Disk use",
				"Hardware",
				"Containers",
				"Machines",
				"System",
			]),
		);
		expect(
			within(tablist).getByRole("tab", { name: "System" }).getAttribute("href"),
		).toBe("/activity/system");
		// Network, Connectivity and Speed are tabs of the Network app now
		expect(within(tablist).queryByRole("tab", { name: "Network" })).toBeNull();
	});

	it("leaves out the tabs of features that are off, and an unknown tab is the Overview", async () => {
		mocks.features.mockResolvedValue(["home", "activity"]);
		mount("containers");
		const tablist = await screen.findByRole("tablist");
		await waitFor(() =>
			expect(
				within(tablist)
					.getAllByRole("tab")
					.map((t) => t.textContent),
			).toEqual(["Overview", "Processes", "Disk use", "Hardware", "System"]),
		);
		expect(screen.queryByRole("heading", { name: "Containers" })).toBeNull();
		expect(screen.getByRole("tabpanel", { name: "Overview" })).toBeTruthy();
	});
});

describe("in an app of the native shell", () => {
	it("a wide window has its sections in the sidebar: the page draws no tab strip, and a header named after the tab, and says its title to the chrome", async () => {
		mount("system", hostOf({ wide: true }));
		expect(
			await screen.findByRole("tabpanel", { name: "System" }),
		).toBeTruthy();
		expect(screen.queryByRole("tablist")).toBeNull();
		expect(
			screen.getByRole("heading", { level: 1, name: "System" }),
		).toBeTruthy();
		expect(
			screen.getByText("Load, memory, disks, sensors and services"),
		).toBeTruthy();
		await waitFor(() =>
			expect(screen.getByTestId("screen").textContent).toBe(
				"Activity | What is using this host, and for how long",
			),
		);
	});

	it("a window under 640 px has no sidebar, so the page keeps its tab strip", async () => {
		mount("system", hostOf({ wide: false }));
		const tablist = await screen.findByRole("tablist", {
			name: "Activity sections",
		});
		expect(
			within(tablist)
				.getByRole("tab", { name: "System" })
				.getAttribute("aria-selected"),
		).toBe("true");
		expect(
			screen.getByRole("heading", { level: 1, name: "System" }),
		).toBeTruthy();
	});

	it("on the phone the sections are the pills of the chrome: the page draws no tab strip", async () => {
		mount("hardware", hostOf({ kind: "phone", wide: false }));
		expect(
			await screen.findByRole("tabpanel", { name: "Hardware" }),
		).toBeTruthy();
		expect(screen.queryByRole("tablist")).toBeNull();
		// the phone's navigation bar is the header
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
	});

	it("the banner while the connection is lost stays in the app", async () => {
		mount("system", hostOf({ wide: true }));
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		act(() => live.onConnectionStateChange({ state: "connecting" }));
		expect(await screen.findByText("Reconnecting")).toBeTruthy();
	});

	it("outside the shell the page keeps its own header and tab strip", async () => {
		mount("system");
		expect(
			await screen.findByRole("heading", { level: 1, name: "Activity" }),
		).toBeTruthy();
		expect(
			await screen.findByRole("tablist", { name: "Activity sections" }),
		).toBeTruthy();
	});
});

describe("the Processes tab (its own feature folder)", () => {
	const noRules = {
		rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
	};

	it("the Processes tab opens its live list, and the tab strip names it as the selected one", async () => {
		mount("processes");
		const panel = await screen.findByRole("tabpanel", { name: "Processes" });
		await waitFor(() => expect(mocks.procOverview).toHaveBeenCalled());
		expect(mocks.procOverview.mock.calls[0]?.[0]).toEqual({
			view: "processes",
		});
		act(() =>
			proc.onData(
				sample([
					processOf({
						pid: 7,
						user: "neo",
						name: "node",
						command: "node main.js",
						cpuPct: 3,
						rssBytes: 200 * 1e6,
						app: { kind: "service", name: "neo", service: null },
					}),
				]),
			),
		);
		expect(await within(panel).findByText("node")).toBeTruthy();
	});

	it("the Processes tab has no accessibility violations at phone width", async () => {
		mockViewport(true);
		const { container } = mount("processes");
		await waitFor(() => expect(mocks.procOverview).toHaveBeenCalled());
		expect(await axe(container, noRules)).toHaveProperty("violations", []);
	});

	it("a hidden page holds no process subscription (the one shared visibility hook)", async () => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		mount("processes");
		await screen.findByRole("tabpanel", { name: "Processes" });
		expect(mocks.procOverview).not.toHaveBeenCalled();
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "visible",
		});
	});
});

describe("feature off", () => {
	it("a direct visit says the app is switched off, and asks the server for nothing", async () => {
		mocks.features.mockResolvedValue(["home", "docker"]);
		mount();
		expect(await screen.findByText("Activity is switched off")).toBeTruthy();
		expect(screen.getByText(/NEO_FEATURES/)).toBeTruthy();
		expect(screen.queryByRole("tablist")).toBeNull();
		expect(mocks.subscribe).not.toHaveBeenCalled();
		expect(mocks.history).not.toHaveBeenCalled();
	});
});

describe("visibility", () => {
	const setVisibility = (state: "hidden" | "visible") => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => state,
		});
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
	};

	it("a hidden tab drops the live subscription, and coming back starts one again", async () => {
		const unsubscribe = vi.fn();
		mocks.subscribe.mockImplementation((_input: unknown, h: Handlers) => {
			live = h;
			return { unsubscribe };
		});
		mount();
		try {
			await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledTimes(1));
			setVisibility("hidden");
			await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
			expect(mocks.subscribe).toHaveBeenCalledTimes(1);
			setVisibility("visible");
			await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledTimes(2));
		} finally {
			setVisibility("visible");
		}
	});

	// G3 M-3: a minimized Activity window, or a phone Activity app behind another one, stays mounted and kept the server at its fast cadence.
	it("an app that is not in front (a minimized window, a phone app behind another) holds no live subscription", async () => {
		mount(undefined, hostOf({ visible: false }));
		await screen.findByRole("tabpanel", { name: "Overview" });
		expect(mocks.subscribe).not.toHaveBeenCalled();
	});

	it("the same app in front does hold it", async () => {
		mount(undefined, hostOf({ visible: true }));
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledTimes(1));
	});
});

describe("Overview", () => {
	it("waits for the first round, then shows the host, who uses what and the events", async () => {
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(await screen.findByText("40 %")).toBeTruthy();
		expect(screen.getByText("of 32 GB")).toBeTruthy();
		// ranked: the largest CPU user first, a service and a machine among the stacks
		const rank = await screen.findByRole("list", {
			name: "Largest users of CPU",
		});
		const names = within(rank)
			.getAllByRole("listitem")
			.map((li) => li.textContent);
		expect(names[0]).toContain("win11");
		expect(names[1]).toContain("media");
		// 40 % host, 35 % attributed: 5 % is not attributed to anyone
		expect(within(rank).getByText("Other (not attributed)")).toBeTruthy();
		// drill-down links
		expect(
			within(rank).getByRole("link", { name: "media" }).getAttribute("href"),
		).toBe("/docker/media");
		expect(
			within(rank).getByRole("link", { name: "win11" }).getAttribute("href"),
		).toBe("/machines/win11");
		// the timeline
		expect(
			await screen.findByText("Container web-nginx-1 ran out of memory"),
		).toBeTruthy();
		expect(screen.getByText("Deployed media (revision 4)")).toBeTruthy();
	});

	it("switches the metric: memory ranks by bytes, containers in a stack are not counted twice", async () => {
		const user = userEvent.setup();
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByRole("list", { name: "Largest users of CPU" });
		await user.click(screen.getByRole("button", { name: "Memory" }));
		const rank = screen.getByRole("list", { name: "Largest users of Memory" });
		const items = within(rank).getAllByRole("listitem");
		expect(items[0]?.textContent).toContain("win11");
		expect(items[0]?.textContent).toContain("8 GB");
		// no container row that belongs to a stack
		expect(within(rank).queryByText("media-jellyfin-1")).toBeNull();
	});

	it("explains a missing cgroup source instead of showing an error", async () => {
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({
			kind: "snapshot",
			latest: snapshot({
				sources: {
					cgroups: { ok: false, reason: "No cgroup v2 here." },
					docker: { ok: true, reason: null },
					libvirt: { ok: true, reason: null },
				},
			}),
		});
		expect(await screen.findByText("No cgroup numbers")).toBeTruthy();
		expect(screen.getByText(/No cgroup v2 here\./)).toBeTruthy();
		expect(screen.getByText(/stat -fc %T \/sys\/fs\/cgroup/)).toBeTruthy();
	});

	it("says history is still being collected when a chart has under two points", async () => {
		mocks.history.mockResolvedValue(points(1));
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(
			(await screen.findAllByText(/is still being collected/)).length,
		).toBeGreaterThan(0);
	});

	it("offers the desktop widgets only with the desktop feature, and remembers the choice", async () => {
		const user = userEvent.setup();
		mocks.features.mockResolvedValue(["home", "activity", "desktop"]);
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		const cpu = await screen.findByRole("switch", { name: "CPU" });
		expect((cpu as HTMLInputElement).checked).toBe(false);
		await user.click(cpu);
		expect(
			JSON.parse(localStorage.getItem("neo-desktop-widgets:v1") ?? "{}"),
		).toEqual({
			cpu: true,
			memory: false,
			network: false,
		});
		expect(
			(screen.getByRole("switch", { name: "CPU" }) as HTMLInputElement).checked,
		).toBe(true);
	});

	it("has no accessibility violations", async () => {
		const { container } = mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByText("Deployed media (revision 4)");
		const result = await axe(container, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(result.violations).toEqual([]);
	});
});

describe("approximate container rates", () => {
	const note = /Container network and disk rates are approximate/;

	it("the Containers tab says so, and Overview only for disk and network", async () => {
		const user = userEvent.setup();
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByRole("list", { name: "Largest users of CPU" });
		expect(screen.queryByText(note)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Network" }));
		expect(await screen.findByText(note)).toBeTruthy();
	});

	it("the Containers tab carries it under the table", async () => {
		mount("containers");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByRole("table");
		expect(screen.getByText(note)).toBeTruthy();
	});
});

describe("Containers", () => {
	const open = async () => {
		mount("containers");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		return screen.findByRole("table");
	};

	it("lists the containers by CPU, with the stack and service, and links to the stack", async () => {
		const table = await open();
		const rows = within(table).getAllByRole("row").slice(1);
		expect(rows).toHaveLength(3);
		expect(rows[0]?.textContent).toContain("media-jellyfin-1");
		expect(rows[0]?.textContent).toContain("media / jellyfin");
		expect(rows[0]?.textContent).toContain("11 %");
		expect(
			within(table)
				.getByRole("link", { name: "web-nginx-1" })
				.getAttribute("href"),
		).toBe("/docker/web");
	});

	it("a row opens the breakdown screen of its stack, while its name still links to the stack's Docker page", async () => {
		const table = await open();
		const row = within(table)
			.getAllByRole("row")
			.find((r) => r.textContent?.includes("web-nginx-1"));
		expect(row?.getAttribute("data-href")).toBe("/activity/containers/web");
		expect(
			within(row as HTMLElement)
				.getByRole("link", { name: "web-nginx-1" })
				.getAttribute("href"),
		).toBe("/docker/web");
	});

	it("a container that belongs to no stack has no breakdown to open", async () => {
		mount("containers");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({
			kind: "snapshot",
			latest: snapshot({
				rows: [row("container", "loose", { state: "running", cpuPct: 1 })],
			}),
		});
		const loose = within(await screen.findByRole("table"))
			.getAllByRole("row")
			.find((r) => r.textContent?.includes("loose"));
		expect(loose?.getAttribute("data-href")).toBeNull();
	});

	it("sorts by the clicked column and filters by the search text", async () => {
		const user = userEvent.setup();
		const table = await open();
		await user.click(within(table).getByRole("button", { name: /Memory/ }));
		let rows = within(table).getAllByRole("row").slice(1);
		// ascending by memory first
		expect(rows[0]?.textContent).toContain("media-db-1");
		await user.click(within(table).getByRole("button", { name: /Memory/ }));
		rows = within(table).getAllByRole("row").slice(1);
		expect(rows[0]?.textContent).toContain("media-jellyfin-1");
		await user.type(
			screen.getByRole("searchbox", { name: "Search containers" }),
			"nginx",
		);
		rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("web-nginx-1");
	});

	it("shows a sparkline from the saved series", async () => {
		mocks.series.mockResolvedValue([
			{ kind: "container", key: "web-nginx-1", points: points(10) },
		]);
		const table = await open();
		await waitFor(() =>
			expect(
				within(table).getByRole("img", {
					name: "CPU of web-nginx-1, last hour",
				}),
			).toBeTruthy(),
		);
	});

	it("an empty list says why, depending on whether Docker answers", async () => {
		mount("containers");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({
			kind: "snapshot",
			latest: snapshot({
				rows: [row("host", "host")],
				sources: {
					cgroups: { ok: true, reason: null },
					docker: { ok: false, reason: "Docker did not answer." },
					libvirt: { ok: true, reason: null },
				},
			}),
		});
		expect(await screen.findByText("No running containers")).toBeTruthy();
		expect(
			screen.getByText("Docker is not answering, so there is nothing to list."),
		).toBeTruthy();
		expect(screen.getByText("Docker numbers are not available")).toBeTruthy();
	});

	it("on a phone the rows are a list, still with the name and its numbers", async () => {
		mockViewport(false);
		mount("containers");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(await screen.findByText("media-jellyfin-1")).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
	});
});

describe("Machines", () => {
	it("lists running machines with the memory they were given and links to the machine", async () => {
		mount("vms");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		const table = await screen.findByRole("table");
		const rows = within(table).getAllByRole("row").slice(1);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("win11");
		expect(rows[0]?.textContent).toContain("8 GB given");
		expect(
			within(table).getByRole("link", { name: "win11" }).getAttribute("href"),
		).toBe("/machines/win11");
	});

	it("a row opens the breakdown screen of its machine", async () => {
		mount("vms");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		const table = await screen.findByRole("table");
		const rows = within(table).getAllByRole("row").slice(1);
		expect(rows[0]?.getAttribute("data-href")).toBe("/activity/vms/win11");
	});

	it("with libvirt down the empty state says so", async () => {
		mount("vms");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({
			kind: "snapshot",
			latest: snapshot({
				rows: [],
				sources: {
					cgroups: { ok: true, reason: null },
					docker: { ok: true, reason: null },
					libvirt: { ok: false, reason: "libvirt did not answer." },
				},
			}),
		});
		expect(await screen.findByText("No running machines")).toBeTruthy();
		expect(
			screen.getByText(
				"libvirt is not answering, so there is nothing to list.",
			),
		).toBeTruthy();
	});
});

describe("System", () => {
	it("shows load, memory, pressure, disks with their forecast, sensors and failed units, and no card for the health of drives", async () => {
		mount("system");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(await screen.findByText("0.52")).toBeTruthy();
		expect(screen.getByText("3 d 5 h")).toBeTruthy();
		expect(screen.getByText("1.5 %")).toBeTruthy();
		// disks
		expect(screen.getByText("/mnt/data")).toBeTruthy();
		expect(screen.getByText(/full in 50 days/)).toBeTruthy();
		expect(
			screen.getByText(/Not enough history for a forecast yet/),
		).toBeTruthy();
		// sensors and failed units
		expect(screen.getByText("54 °C")).toBeTruthy();
		expect(screen.getByText("1180 rpm")).toBeTruthy();
		expect(screen.getByText("neo-backup.service")).toBeTruthy();
		// the health of the drives is on Disk > Drives, not here
		expect(screen.queryByText("Disk health (SMART)")).toBeNull();
		// services come from the live numbers, with column headers, and each row opens Processes
		expect(screen.getByText("docker.service")).toBeTruthy();
		const units = document.querySelector(".act-units");
		expect(units?.querySelector(".act-units-h")?.textContent).toBe(
			"ServiceCPUMemoryDisk I/O",
		);
		// the heading over the names is aligned as they are, not as the numbers beside it
		expect(
			units
				?.querySelector(".act-units-h span")
				?.classList.contains("act-unit-name"),
		).toBe(true);
		expect(
			screen.getByText("docker.service").closest("a")?.getAttribute("href"),
		).toBe("/activity/processes");
	});

	it("each missing piece is an explanation: no pressure files, no sensors, systemd not asked", async () => {
		mocks.system.mockResolvedValue(
			facts({
				pressure: { cpu: null, memory: null, io: null },
				sensors: [],
				failedUnits: { known: false, units: [] },
				disks: [],
				swap: { totalBytes: 0, usedBytes: 0 },
			}),
		);
		mount("system");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(await screen.findByText(/no pressure files/)).toBeTruthy();
		expect(screen.getByText(/reports no sensors here/)).toBeTruthy();
		expect(screen.getByText(/systemd could not be asked/)).toBeTruthy();
		expect(screen.getByText("No local disks found")).toBeTruthy();
		expect(screen.getByText("No swap is set up.")).toBeTruthy();
	});

	it("a failing call is a banner that keeps trying, not an error page", async () => {
		mocks.system.mockRejectedValue(new Error("down"));
		mount("system");
		expect(
			await screen.findByText("System numbers are not available"),
		).toBeTruthy();
	});

	it("memory and sizes use GB", async () => {
		mount("system");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(await screen.findByText(/16 GB of 32 GB/)).toBeTruthy();
		expect(GIB).toBe(1e9);
	});
});

describe("connection", () => {
	it("a lost connection is said and the numbers stay; a new snapshot brings it back", async () => {
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByText("40 %");
		act(() => live.onConnectionStateChange({ state: "connecting" }));
		expect(await screen.findByText("Reconnecting")).toBeTruthy();
		expect(screen.getByText("40 %")).toBeTruthy();
		emit({ kind: "snapshot", latest: snapshot() });
		await waitFor(() => expect(screen.queryByText("Reconnecting")).toBeNull());
	});
});

describe("the Hardware tab", () => {
	it("is /activity/hardware, opens its own subscription and shows the CPU", async () => {
		mount("hardware");
		const tablist = await screen.findByRole("tablist", {
			name: "Activity sections",
		});
		expect(
			within(tablist)
				.getByRole("tab", { name: "Hardware" })
				.getAttribute("href"),
		).toBe("/activity/hardware");
		await waitFor(() => expect(mocks.hwLive).toHaveBeenCalledTimes(1));
		act(() => hw.onData(reading(0)));
		expect(await screen.findByRole("heading", { name: "Core 1" })).toBeTruthy();
		expect(screen.getByRole("tabpanel", { name: "Hardware" })).toBeTruthy();
	});

	it("is left out when the activity feature is off (the page then says the app is off)", async () => {
		mocks.features.mockResolvedValue(["home", "docker"]);
		mount("hardware");
		expect(await screen.findByText("Activity is switched off")).toBeTruthy();
		expect(mocks.hwLive).not.toHaveBeenCalled();
		expect(mocks.hwFacts).not.toHaveBeenCalled();
	});
});

describe("the Overview's hardware tiles", () => {
	it("shows CPU temperature and package power from the newest hardware reading", async () => {
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByText("40 %");
		await waitFor(() => expect(mocks.hwLive).toHaveBeenCalledTimes(1));
		act(() => hw.onData(reading(0)));
		const tiles = screen.getByLabelText("The host now");
		expect(within(tiles).getByText("CPU temperature")).toBeTruthy();
		expect(within(tiles).getByText("62 °C")).toBeTruthy();
		expect(within(tiles).getByText("CPU power")).toBeTruthy();
		expect(within(tiles).getByText("20 W")).toBeTruthy();
	});

	it("leaves a tile out when its value is absent (no sensor, no power counters)", async () => {
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByText("40 %");
		await waitFor(() => expect(mocks.hwLive).toHaveBeenCalled());
		act(() =>
			hw.onData(
				reading(0, {
					temps: [],
					power: { packageW: null, coreW: null, gpuW: null },
				}),
			),
		);
		const tiles = screen.getByLabelText("The host now");
		expect(within(tiles).queryByText("CPU temperature")).toBeNull();
		expect(within(tiles).queryByText("CPU power")).toBeNull();
		expect(within(tiles).getByText("Memory")).toBeTruthy();
	});

	it("shows no tile and no empty box before the first hardware reading", async () => {
		mount();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		await screen.findByText("40 %");
		const tiles = screen.getByLabelText("The host now");
		expect(within(tiles).queryByText("CPU temperature")).toBeNull();
		expect(tiles.querySelectorAll(".act-tile")).toHaveLength(4);
	});

	it("opens no hardware subscription while the page is hidden", async () => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		mount();
		await screen.findByRole("tabpanel", { name: "Overview" });
		expect(mocks.hwLive).not.toHaveBeenCalled();
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "visible",
		});
	});
});
