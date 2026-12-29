import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	useScreenState,
} from "@/features/native/ScreenChrome";
import { setCover } from "@/lib/signed-out";
import { mockViewport } from "@/test/media";
import { attentionKey } from "./attention";
import { HomePage } from "./HomePage";

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	history: vi.fn(),
	hostInfo: vi.fn(),
	features: vi.fn(),
	attention: vi.fn(),
	layout: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		features: { list: { query: mocks.features } },
		attention: {
			list: { query: mocks.attention },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		home: { layout: { get: { query: mocks.layout } } },
		disk: { filesystems: { query: () => Promise.resolve([]) } },
		machines: {
			list: { query: () => Promise.resolve([]) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		stacks: {
			list: { query: () => Promise.resolve([]) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		activity: {
			events: { query: () => Promise.resolve([]) },
			live: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		netflows: { status: { query: () => Promise.resolve({ enabled: true }) } },
		metrics: {
			live: { subscribe: mocks.subscribe },
			history: { query: mocks.history },
		},
	},
}));

// The attention links are plain anchors here: no router in this test.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		onFollow,
		"aria-label": label,
	}: {
		href: string;
		children?: ReactNode;
		onFollow?: () => void;
		"aria-label"?: string;
	}) => (
		<a
			href={href}
			aria-label={label}
			onClick={(event) => {
				event.preventDefault();
				onFollow?.();
			}}
		>
			{children}
		</a>
	),
	useGo: () => vi.fn(),
	isPlainClick: () => true,
}));

// The choices of an item ask for the password again through this; nothing here gets that far.
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

// Spy on the real chart so the tests can read the points each card is given.
vi.mock("@/components/charts/TimeSeriesChart", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@/components/charts/TimeSeriesChart")
		>();
	return { ...actual, TimeSeriesChart: vi.fn(actual.TimeSeriesChart) };
});

type Sample = ReturnType<typeof sample>;
type Handlers = {
	onData: (event: unknown) => void;
	onError: (error: unknown) => void;
	onConnectionStateChange: (state: { state: string; error: unknown }) => void;
};

const T0 = Date.UTC(2026, 9, 27, 12);
let live: Handlers;

function sample(timestamp: number, cpuPercent = 23) {
	return {
		timestamp,
		cpuPercent,
		load1: 1.2,
		load5: 0.9,
		load15: 0.7,
		memory: {
			total: 32_000_000_000,
			used: 14_200_000_000,
			cache: 6_100_000_000,
		},
		disk: {
			total: 931_000_000_000,
			used: 412_000_000_000,
			readBps: 12_000_000,
			writeBps: 3_000_000,
		},
		network: [{ iface: "br0", rxBps: 6_000_000, txBps: 775_000 }],
		temperatureC: 54,
	};
}

function renderHome() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<HomePage />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return client;
}

/** The CPU tile at another size than its default (a stored layout of the desktop class). */
function storeCpuAs(size: "1x1" | "2x1" | "2x2") {
	mocks.layout.mockResolvedValue({
		version: 1,
		classes: {
			desktop: { placements: [{ id: "cpu", kind: "cpu", x: 0, y: 0, size }] },
		},
	});
}

const emit = (event: unknown) => act(() => live.onData(event));

/** The props a card's chart was last given, found by the start of its label ("CPU", "Storage", ...). */
function lastChart(label: string) {
	return vi
		.mocked(TimeSeriesChart)
		.mock.calls.map(([p]) => p)
		.filter((p) => p.ariaLabel.startsWith(label))
		.at(-1);
}

/** CPU values the CPU card's chart was last given. */
function cpuSeries() {
	return lastChart("CPU")?.series[0]?.data;
}

beforeEach(() => {
	for (const mock of [
		mocks.subscribe,
		mocks.history,
		mocks.hostInfo,
		mocks.features,
		mocks.attention,
		mocks.layout,
	]) {
		mock.mockReset();
	}
	// nothing was saved: every width class shows its default layout
	mocks.layout.mockResolvedValue({ version: 1, classes: {} });
	mocks.features.mockResolvedValue(["home"]);
	mocks.attention.mockResolvedValue([]);
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian 13",
		timeZone: "UTC",
	});
	vi.mocked(TimeSeriesChart).mockClear();
	mocks.subscribe.mockImplementation((_input: unknown, handlers: Handlers) => {
		live = handlers;
		return { unsubscribe: vi.fn() };
	});
	mocks.history.mockResolvedValue([] as Sample[]);
	mockViewport(true);
});

describe("Home live metrics", () => {
	it("renders the live snapshot and asks for the 1h history", async () => {
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());

		emit({ kind: "snapshot", latest: sample(T0, 23) });

		const cpu = screen.getByRole("region", { name: "CPU" });
		expect(within(cpu).getByText("23", { exact: true })).toBeTruthy();
		const status = screen.getByRole("region", { name: "System status" });
		expect(
			within(status).getByRole("heading", { name: "neo-host" }),
		).toBeTruthy();
		expect(mocks.history).toHaveBeenCalledWith({ range: "1h" });
	});

	it("keeps the attention list out of the banner: its tile shows what is open", async () => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		mocks.attention.mockResolvedValue([
			{
				id: "pool-below-reserve",
				level: "error",
				title: "Pool below reserve",
				detail: "4 GB free",
				href: "/machines",
			},
		]);
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0, 23) });
		const tile = screen.getByRole("region", { name: "Needs attention" });
		expect(await within(tile).findByText("Pool below reserve")).toBeTruthy();
		const status = screen.getByRole("region", { name: "System status" });
		expect(within(status).queryByText("Pool below reserve")).toBeNull();
		expect(
			within(status).getByRole("heading", { name: "neo-host" }),
		).toBeTruthy();
		expect(status.querySelector(".hm-sdot")?.className).toBe("hm-sdot");
	});

	it("shows Reconnecting after a drop, then takes the fresh snapshot without duplicate points", async () => {
		mocks.history.mockResolvedValue([
			sample(T0, 10),
			sample(T0 + 10_000, 11),
			sample(T0 + 20_000, 12),
		]);
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0 + 20_000, 12) });
		emit({ kind: "delta", sample: sample(T0 + 30_000, 13) });
		await waitFor(() => expect(cpuSeries()).toEqual([10, 11, 12, 13]));

		act(() =>
			live.onConnectionStateChange({
				state: "connecting",
				error: new Error("socket closed"),
			}),
		);
		expect(screen.getByText("Reconnecting")).toBeTruthy();

		// The server sends the snapshot again, including the point we already have.
		emit({ kind: "snapshot", latest: sample(T0 + 30_000, 13) });
		expect(screen.queryByText("Reconnecting")).toBeNull();
		expect(cpuSeries()).toEqual([10, 11, 12, 13]);

		emit({ kind: "snapshot", latest: sample(T0 + 40_000, 14) });
		expect(cpuSeries()).toEqual([10, 11, 12, 14]);
	});

	it("the status says Signed out while the sign-in covers the desktop, not Connection lost", async () => {
		mocks.history.mockResolvedValue([sample(T0, 10)]);
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0, 10) });
		act(() =>
			live.onConnectionStateChange({
				state: "connecting",
				error: new Error("socket closed"),
			}),
		);
		expect(screen.getByText("Reconnecting")).toBeTruthy();
		const status = screen.getByRole("region", { name: "System status" });

		act(() => setCover("signed-out"));
		expect(within(status).getByRole("heading").textContent).toBe("Signed out");
		expect(screen.queryByText("Reconnecting")).toBeNull();

		act(() => setCover(null));
		expect(within(status).getByRole("heading").textContent).not.toBe(
			"Signed out",
		);
		expect(screen.getByText("Reconnecting")).toBeTruthy();
	});

	it("requests metrics.history with the new range when the range changes", async () => {
		const user = userEvent.setup();
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0) });

		await user.click(screen.getByRole("button", { name: "6h" }));

		await waitFor(() =>
			expect(mocks.history).toHaveBeenLastCalledWith({ range: "6h" }),
		);
	});

	it("lists only the LAN reachability row while Tailscale and tunnel are not built", async () => {
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0) });

		const reach = screen.getByRole("region", { name: "Reachability" });
		expect(within(reach).getByText("LAN")).toBeTruthy();
		expect(within(reach).queryByText("Tailscale")).toBeNull();
		expect(within(reach).queryByText("Cloudflare Tunnel")).toBeNull();
	});
});

describe("Home time zone", () => {
	// 12:00 UTC on 27 Oct 2026: 01:00 the next day in Auckland (NZDT, +13), 05:00 in Los Angeles (PDT, -7).
	it.each([
		["Pacific/Auckland", "01:00"],
		["America/Los_Angeles", "05:00"],
	])("labels chart times in the host's zone (%s)", async (timeZone, clock) => {
		mocks.hostInfo.mockResolvedValue({
			hostname: "neo-host",
			os: "Debian 13",
			timeZone,
		});
		mocks.history.mockResolvedValue([
			sample(T0, 10),
			sample(T0 + 10_000, 11),
			sample(T0 + 20_000, 12),
		]);
		storeCpuAs("2x1");
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0 + 20_000, 12) });

		await waitFor(() =>
			expect(lastChart("CPU")?.times?.at(0)).toContain(clock),
		);
	});
});

describe("Home tiles adapt to their size and the frame to its width", () => {
	const hostOf = (wide: boolean): AppHost => ({
		kind: "window",
		app: "home",
		wide,
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
	});
	function renderIn(wide: boolean) {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<AppHostContext.Provider value={hostOf(wide)}>
						<HomePage />
					</AppHostContext.Provider>
				</ToastProvider>
			</QueryClientProvider>,
		);
	}

	it("a small tile draws a sparkline, a wide one the chart with its axis", async () => {
		renderIn(true);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0, 23) });
		expect(await screen.findByLabelText("CPU history")).toBeTruthy();
		expect(lastChart("CPU")?.spark).toBe(true);
	});

	it("the same tile at 2 × 1 draws the chart, not the sparkline", async () => {
		storeCpuAs("2x1");
		renderIn(true);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0, 23) });
		await waitFor(() => expect(lastChart("CPU")?.spark).toBeFalsy());
		expect(screen.queryByLabelText("CPU history")).toBeNull();
	});

	it("a wide frame lays the grid out in 12 columns, a compact one in 2", async () => {
		renderIn(true);
		expect(
			(await screen.findByRole("region", { name: "CPU" }))
				.closest(".hm-grid")
				?.getAttribute("data-columns"),
		).toBe("12");
	});

	it("a compact frame uses the phone layout in 2 columns", async () => {
		renderIn(false);
		const grid = (await screen.findByRole("region", { name: "CPU" })).closest(
			".hm-grid",
		);
		expect(grid?.getAttribute("data-columns")).toBe("2");
		expect(grid?.getAttribute("data-class")).toBe("phone");
	});
});

describe("the Needs attention tile stays usable", () => {
	const items = [
		{
			id: "crashed:vm1",
			level: "error",
			title: "vm1 crashed",
			detail: "It stopped by itself.",
			href: "/machines/vm1",
		},
	];
	const tileOf = (name: string) => screen.getByRole("region", { name });
	const bodyOf = (name: string) =>
		tileOf(name).querySelector(".hm-tc") as HTMLElement;

	beforeEach(() => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		mocks.attention.mockResolvedValue(items);
	});

	it("is not dimmed or out of reach while the other tiles are", async () => {
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0) });
		await screen.findByText("vm1 crashed");
		act(() =>
			live.onConnectionStateChange({
				state: "connecting",
				error: new Error("socket closed"),
			}),
		);
		expect(tileOf("CPU").className).toContain("is-dim");
		expect(bodyOf("CPU").hasAttribute("inert")).toBe(true);
		expect(tileOf("Needs attention").className).not.toContain("is-dim");
		expect(bodyOf("Needs attention").hasAttribute("inert")).toBe(false);
	});

	it("keeps its list while its window is not in front", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<AppHostContext.Provider
						value={{
							kind: "window",
							app: "home",
							wide: true,
							visible: false,
							setImmersive: () => {},
							setBadge: () => {},
							back: () => {},
						}}
					>
						<HomePage />
					</AppHostContext.Provider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByText("vm1 crashed")).toBeTruthy();
		expect(bodyOf("CPU").querySelector("[aria-busy]")).not.toBeNull();
	});

	it("says Signed out behind the sign-in, not a placeholder", async () => {
		renderHome();
		await screen.findByText("vm1 crashed");
		act(() => setCover("signed-out"));
		expect(within(tileOf("Needs attention")).getByText("Signed out"));
		act(() => setCover(null));
	});
});

/** The bar of the screen: its actions, pressed as the navigation bar presses them. */
function Bar() {
	const state = useScreenState();
	return (
		<nav aria-label="Actions">
			{state?.options.actions?.map((a) => (
				<button key={a.id} type="button" onClick={() => state.select(a.id)}>
					{a.count === undefined ? a.label : `${a.label} [${a.count}]`}
				</button>
			))}
		</nav>
	);
}

describe("the counter of a hidden Needs attention tile, on a phone", () => {
	const items = [1, 2].map((n) => ({
		id: `crashed:vm${n}`,
		level: n === 1 ? "error" : "warn",
		title: `vm${n} crashed`,
		detail: "It stopped by itself.",
		href: `/machines/vm${n}`,
	}));
	const app = (kind: "phone" | "window"): AppHost => ({
		kind,
		app: "home",
		wide: false,
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
	});
	function renderIn(kind: "phone" | "window") {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<AppHostContext.Provider value={app(kind)}>
						<ScreenChromeProvider>
							<Bar />
							<HomePage />
						</ScreenChromeProvider>
					</AppHostContext.Provider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		return client;
	}
	const store = (kinds: ("attention" | "cpu")[]) => {
		const placements = kinds.map((kind, y) => ({
			id: kind,
			kind,
			x: 0,
			y,
			size: kind === "attention" ? "row" : "1x1",
		}));
		mocks.layout.mockResolvedValue({
			version: 2,
			classes: { phone: { placements }, desktop: { placements } },
		});
	};
	const bar = () => screen.getByRole("navigation", { name: "Actions" });

	beforeEach(() => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		mocks.attention.mockResolvedValue(items);
	});

	it("counts the open items beside Edit and opens their list", async () => {
		const user = userEvent.setup();
		store(["cpu"]);
		renderIn("phone");
		const counter = await within(bar()).findByRole("button", {
			name: "2 items need attention [2]",
		});
		await user.click(counter);
		const sheet = await screen.findByRole("dialog", {
			name: "Needs attention",
		});
		expect(
			within(sheet)
				.getAllByRole("link", { name: /^Open / })
				.map((a) => a.getAttribute("href")),
		).toEqual(["/machines/vm1", "/machines/vm2"]);
		await user.click(
			within(sheet).getByRole("link", { name: "Open vm2 crashed" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	/** The counter, pressed: the sheet it opens. */
	async function openSheet(name: RegExp) {
		const user = userEvent.setup();
		await user.click(await within(bar()).findByRole("button", { name }));
		const sheet = await screen.findByRole("dialog", {
			name: "Needs attention",
		});
		return { user, sheet };
	}

	it("has every button the tile has, so a choice can still be answered", async () => {
		mocks.attention.mockResolvedValue([
			{ ...items[0], id: "autoupdate-reboot:h1", action: "reboot" },
			{
				...items[1],
				action: { jobId: "j1", machine: "vm2", back: true },
			},
		]);
		store(["cpu"]);
		renderIn("phone");
		const { user, sheet } = await openSheet(/need attention/);
		expect(
			within(sheet).getByRole("button", { name: "Restart…" }),
		).toBeTruthy();
		expect(
			within(sheet).getByRole("button", { name: "Put the old state back…" }),
		).toBeTruthy();
		await user.click(
			within(sheet).getByRole("button", { name: "Leave it as it is…" }),
		);
		expect(
			await screen.findByRole("dialog", { name: "Leave it as it is?" }),
		).toBeTruthy();
	});

	it("stays open when the last item goes, and never opens again by itself", async () => {
		store(["cpu"]);
		const client = renderIn("phone");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0) });
		const { user, sheet } = await openSheet(/need attention/);
		act(() => void client.setQueryData(attentionKey, []));
		expect(
			await within(sheet).findByText("Nothing needs attention"),
		).toBeTruthy();
		await user.click(within(sheet).getByRole("button", { name: "Close" }));
		act(() => void client.setQueryData(attentionKey, items));
		await within(bar()).findByRole("button", { name: /need attention/ });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says that the list could not be read, on the counter and behind it", async () => {
		mocks.attention.mockRejectedValue(new Error("boom"));
		store(["cpu"]);
		renderIn("phone");
		const { sheet } = await openSheet(
			/^Could not check what needs attention \[\?\]$/,
		);
		expect(
			within(sheet).getByText("Could not check what needs attention"),
		).toBeTruthy();
	});

	it("stands in the status line on a page that has no bar of its own", async () => {
		store(["cpu"]);
		const user = userEvent.setup();
		renderHome();
		const status = await screen.findByRole("region", { name: "System status" });
		await user.click(
			await within(status).findByRole("button", {
				name: "2 items need attention",
			}),
		);
		expect(
			await screen.findByRole("dialog", { name: "Needs attention" }),
		).toBeTruthy();
	});

	it("is not there while the tile is on the Overview", async () => {
		store(["attention", "cpu"]);
		renderIn("phone");
		await screen.findByText("vm1 crashed");
		expect(within(bar()).getAllByRole("button")).toHaveLength(1);
	});

	it("is the phone’s alone: a window has the counter of the menu bar", async () => {
		store(["cpu"]);
		renderIn("window");
		await screen.findByRole("region", { name: "CPU" });
		await waitFor(() => expect(mocks.attention).toHaveBeenCalled());
		await act(async () => {});
		expect(within(bar()).getAllByRole("button")).toHaveLength(1);
	});
});
