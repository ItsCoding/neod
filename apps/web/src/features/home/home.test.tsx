import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { setCover } from "@/lib/signed-out";
import { mockViewport } from "@/test/media";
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
	NavLink: ({ href, children }: { href: string; children?: ReactNode }) => (
		<a href={href}>{children}</a>
	),
	useGo: () => vi.fn(),
	isPlainClick: () => true,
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
		expect(
			screen.getByRole("heading", { name: "All systems operational" }),
		).toBeTruthy();
		expect(mocks.history).toHaveBeenCalledWith({ range: "1h" });
	});

	it("says Checking… in a neutral banner until the attention list is read, then All systems operational", async () => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		let answer: (items: unknown[]) => void = () => {};
		mocks.attention.mockImplementation(
			() =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		);
		renderHome();
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		emit({ kind: "snapshot", latest: sample(T0, 23) });
		const heading = await screen.findByRole("heading", { name: "Checking…" });
		expect(screen.queryByText("All systems operational")).toBeNull();
		expect(
			heading.closest("section")?.querySelector(".hm-sdot")?.className,
		).toMatch(/is-neutral/);
		answer([]);
		expect(
			await screen.findByRole("heading", { name: "All systems operational" }),
		).toBeTruthy();
	});

	it("turns the banner into Needs attention while machines report a problem", async () => {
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
		expect(
			await screen.findByRole("heading", { name: "Needs attention" }),
		).toBeTruthy();
		expect(screen.getByText("1 needs attention")).toBeTruthy();
		expect(
			screen.getByRole("region", { name: "Needs attention" }),
		).toBeTruthy();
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

	it("a wide frame lays the grid out in 4 columns, a compact one in 2", async () => {
		renderIn(true);
		expect(
			(await screen.findByRole("region", { name: "CPU" }))
				.closest(".hm-grid")
				?.getAttribute("data-columns"),
		).toBe("4");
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
