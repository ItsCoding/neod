import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { HardwareLive } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { hwFacts, MIB, points, reading, seriesFor } from "./fixtures";
import { HardwareTab } from "./HardwareTab";
import { resetHardwareBuffer } from "./useHardware";

// Vitest stubs CSS imports (even `?raw`), so read the file itself.
const hardwareCss = readFileSync(resolve(__dirname, "hardware.css"), "utf8");

const mocks = vi.hoisted(() => ({
	live: vi.fn(),
	series: vi.fn(),
	facts: vi.fn(),
	price: vi.fn(),
	hostInfo: vi.fn(),
	activityLive: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		activity: {
			live: { subscribe: mocks.activityLive },
			hardware: {
				live: { subscribe: mocks.live },
				series: { query: mocks.series },
				facts: { query: mocks.facts },
			},
		},
		settings: { activity: { price: { get: { query: mocks.price } } } },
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

type Handlers = { onData: (live: unknown) => void };
let handlers: Handlers;
let activityHandlers: Handlers;

function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, retryDelay: 0 } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<HardwareTab />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

/** Three readings a few seconds apart: enough for a live chart. */
async function feed(patch: Partial<HardwareLive> = {}, n = 3) {
	await waitFor(() => expect(mocks.live).toHaveBeenCalled());
	for (let i = 0; i < n; i++) act(() => handlers.onData(reading(i, patch)));
}

const noContrast = {
	rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
};

beforeEach(() => {
	resetHardwareBuffer();
	for (const m of Object.values(mocks)) m.mockReset();
	mockViewport(true);
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => "visible",
	});
	mocks.hostInfo.mockResolvedValue({ timeZone: "UTC" });
	mocks.facts.mockResolvedValue(hwFacts());
	mocks.price.mockResolvedValue(null);
	mocks.series.mockImplementation(async (input: { names: string[] }) =>
		seriesFor(input.names),
	);
	mocks.activityLive.mockImplementation((_input: unknown, h: Handlers) => {
		activityHandlers = h;
		return { unsubscribe: () => {} };
	});
	mocks.live.mockImplementation((_input: unknown, h: Handlers) => {
		handlers = h;
		return { unsubscribe: () => {} };
	});
});

afterEach(() => {
	delete document.documentElement.dataset.theme;
});

describe("the first readings", () => {
	it("says once that readings are being collected; the charts hold their place and no chart repeats it", async () => {
		mount();
		await feed({}, 1);
		await screen.findByRole("heading", { name: "Core 1" });
		expect(screen.getAllByText(/Collecting readings…/)).toHaveLength(1);
		expect(screen.queryByText(/waiting for more readings/)).toBeNull();
		act(() => handlers.onData(reading(1)));
		act(() => handlers.onData(reading(2)));
		expect(screen.queryByText(/Collecting readings…/)).toBeNull();
	});
});

describe("the CPU section", () => {
	it("groups the sibling threads of a core and shows usage and clock per thread", async () => {
		mount();
		await feed();
		const first = (
			await screen.findByRole("heading", { name: "Core 1" })
		).closest("li") as HTMLElement;
		expect(within(first).getByText("Thread 0")).toBeTruthy();
		expect(within(first).getByText("Thread 1")).toBeTruthy();
		expect(within(first).getByText("10 %")).toBeTruthy();
		expect(within(first).getByText("2.0 GHz")).toBeTruthy();
		expect(within(first).getByText("2.1 GHz")).toBeTruthy();
		expect(screen.getAllByRole("heading", { name: /^Core \d$/ })).toHaveLength(
			6,
		);
		const sixth = screen.getByRole("heading", { name: "Core 6" }).closest("li");
		expect(within(sixth as HTMLElement).getByText("Thread 11")).toBeTruthy();
	});

	it("the usage chart starts with the average only and a ticked thread adds its line to the usage, clock and idle charts", async () => {
		const user = userEvent.setup();
		mount();
		await feed();
		expect(
			await screen.findByLabelText("CPU usage: Average over time"),
		).toBeTruthy();
		expect(
			screen.getByLabelText("Clock speed: Average over time"),
		).toBeTruthy();
		expect(screen.getByLabelText("Idle depth: Average over time")).toBeTruthy();
		await user.click(
			screen.getByRole("checkbox", { name: "Show thread 3 in the charts" }),
		);
		expect(
			screen.getByLabelText("CPU usage: Average and Thread 3 over time"),
		).toBeTruthy();
		expect(
			screen.getByLabelText("Clock speed: Average and Thread 3 over time"),
		).toBeTruthy();
		expect(
			screen.getByLabelText("Idle depth: Average and Thread 3 over time"),
		).toBeTruthy();
		await user.click(
			screen.getByRole("checkbox", { name: "Show thread 3 in the charts" }),
		);
		expect(screen.getByLabelText("CPU usage: Average over time")).toBeTruthy();
	});

	it("draws the idle-depth chart and the Tctl chart with the warning level, assumed when the sensor reports none", async () => {
		mount();
		await feed();
		expect(
			await screen.findByLabelText("Package temperature: Tctl over time"),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Warning level 90 °C (assumed: this sensor reports no limit)",
			),
		).toBeTruthy();
		expect(screen.getByText("64 °C")).toBeTruthy();
	});

	it("takes the sensor's own limit as the warning level when it reports one, and marks a hot reading", async () => {
		mount();
		await feed({
			temps: [{ name: "Tctl", celsius: 96, highCelsius: 95 }],
		});
		expect(
			await screen.findByText("Warning level 95 °C (the sensor's own limit)"),
		).toBeTruthy();
		expect(screen.getByText("96 °C").className).toContain("is-hot");
	});

	it("says this CPU reports one package temperature and no per-core value", async () => {
		mount();
		await feed();
		expect(
			await screen.findByText(
				/This CPU reports one package temperature \(Tctl\) and no per-core value/,
			),
		).toBeTruthy();
	});

	it("lists the power profile facts: mode, governor, boost, energy profile, model, threads and cores", async () => {
		mount();
		await feed();
		const kv = (await screen.findByText("P-state mode")).closest(
			"dl",
		) as HTMLElement;
		const text = kv.textContent ?? "";
		for (const expected of [
			"AMD Ryzen 5 5600U",
			"12 threads on 6 cores",
			"active",
			"powersave",
			"on",
			"performance",
		])
			expect(text).toContain(expected);
	});

	it("without cpufreq the clock chart gives the one-line reason and the rest stays", async () => {
		mocks.facts.mockResolvedValue(
			hwFacts(
				{},
				{ cpufreq: "The kernel gives no clock speeds on this machine." },
			),
		);
		mount();
		await feed();
		expect(
			await screen.findByText(
				"The kernel gives no clock speeds on this machine.",
			),
		).toBeTruthy();
		expect(
			screen.queryByLabelText("Clock speed: Average over time"),
		).toBeNull();
		expect(screen.getByLabelText("CPU usage: Average over time")).toBeTruthy();
	});

	it("without cpuidle the idle-depth chart gives the reason", async () => {
		mocks.facts.mockResolvedValue(
			hwFacts({}, { cpuidle: "This kernel has no idle-state counters." }),
		);
		mount();
		await feed();
		expect(
			await screen.findByText("This kernel has no idle-state counters."),
		).toBeTruthy();
		expect(screen.queryByLabelText("Idle depth: Average over time")).toBeNull();
	});

	it("without a temperature source the Tctl chart gives the reason and no per-core note", async () => {
		mocks.facts.mockResolvedValue(
			hwFacts({}, { temperature: "No temperature sensors here (hwmon)." }),
		);
		mount();
		await feed({ temps: [] });
		expect(
			await screen.findByText("No temperature sensors here (hwmon)."),
		).toBeTruthy();
		expect(screen.queryByText(/per-core value/)).toBeNull();
		expect(screen.queryByLabelText(/Package temperature/)).toBeNull();
	});

	it("without the cpu source the section gives the reason and no grid", async () => {
		mocks.facts.mockResolvedValue(
			hwFacts({}, { cpu: "/proc/stat could not be read." }),
		);
		mount();
		await feed();
		expect(
			await screen.findByText("/proc/stat could not be read."),
		).toBeTruthy();
		expect(
			screen.queryByRole("list", { name: "CPU threads by core" }),
		).toBeNull();
	});

	it("waits for the first reading with a sentence, not a blank card", async () => {
		mount();
		await waitFor(() => expect(mocks.live).toHaveBeenCalled());
		act(() => handlers.onData(reading(0, { threads: [] })));
		expect(
			await screen.findByText("Waiting for the first CPU reading."),
		).toBeTruthy();
	});
});

describe("a hardware read that takes too long", () => {
	const snapshot = (hardware?: { ok: boolean; reason: string | null }) => ({
		kind: "snapshot",
		latest: {
			at: 1,
			hostCpuCount: 2,
			memTotalBytes: 1,
			rows: [],
			sources: {
				cgroups: { ok: true, reason: null },
				docker: { ok: true, reason: null },
				libvirt: { ok: true, reason: null },
				...(hardware ? { hardware } : {}),
			},
		},
	});

	it("shows the server's sentence in a banner while the snapshot says the hardware source is not ok, and removes it when it recovers", async () => {
		mount();
		await feed();
		await waitFor(() => expect(mocks.activityLive).toHaveBeenCalled());
		expect(
			screen.queryByText("The hardware readings are not up to date"),
		).toBeNull();
		act(() =>
			activityHandlers.onData(
				snapshot({
					ok: false,
					reason:
						"Reading the hardware is taking too long; the last reading is kept",
				}),
			),
		);
		expect(
			await screen.findByText("The hardware readings are not up to date"),
		).toBeTruthy();
		expect(
			screen.getByText(/Reading the hardware is taking too long/),
		).toBeTruthy();
		// the numbers stay on the page
		expect(screen.getByText("22 W")).toBeTruthy();
		act(() =>
			activityHandlers.onData({
				kind: "delta",
				snapshot: (snapshot({ ok: true, reason: null }) as { latest: unknown })
					.latest,
			}),
		);
		await waitFor(() =>
			expect(
				screen.queryByText("The hardware readings are not up to date"),
			).toBeNull(),
		);
	});
});

describe("an NFS share that several mounts report together", () => {
	it("lists the other mount points beside the share, and says the numbers are for all of them", async () => {
		mount();
		await feed({
			nfs: [
				{
					mount: "docker",
					also: ["/mnt/neo/nas", "/var/lib/neonotesnas"],
					readBps: 0,
					writeBps: 0,
					latencyMs: null,
				},
				{ mount: "movies", readBps: 0, writeBps: 0, latencyMs: null },
			],
		});
		const text = await screen.findByText(
			/Also mounted at \/mnt\/neo\/nas, \/var\/lib\/neonotesnas/,
		);
		expect(text.textContent).toMatch(/for all of them/);
		expect(screen.getAllByText(/Also mounted at/)).toHaveLength(1);
	});
});

describe("the Power section", () => {
	it("shows package and core watts, the energy of the range and no cost line without a price", async () => {
		mount();
		await feed();
		const power = (await screen.findByText("Package")).closest(
			".card",
		) as HTMLElement;
		expect(within(power).getByText("22 W")).toBeTruthy();
		expect(within(power).getByText("12 W")).toBeTruthy();
		// the RAPL "core" domain is not called "Cores": whether it is one core or all depends on the CPU
		expect(within(power).getByText("Core domain")).toBeTruthy();
		expect(within(power).queryByText("Cores")).toBeNull();
		expect(
			within(power).getByText(/one core or all, depending on the CPU/),
		).toBeTruthy();
		expect(within(power).getByText("Energy, the last 5 minutes")).toBeTruthy();
		expect(within(power).getByText("0.0001 kWh")).toBeTruthy();
		expect(screen.queryByText(/^Cost /)).toBeNull();
		// the price card says the same words in its description, so the cost scope is checked in the power card only
		expect(within(power).queryByText(/CPU package only/)).toBeNull();
		expect(
			await screen.findByRole("button", { name: "Hardware settings" }),
		).toBeTruthy();
	});

	it("with a price the cost line shows the amount and the words CPU package only, not the machine at the wall", async () => {
		const user = userEvent.setup();
		mocks.price.mockResolvedValue({ perKwh: 0.3, currency: "EUR" });
		mocks.series.mockImplementation(async (input: { names: string[] }) =>
			input.names.map((name) => ({
				name,
				// an hour at 100 W: 0.1 kWh
				points: points(61, () => 100),
			})),
		);
		mount();
		await feed();
		await user.click(screen.getByRole("button", { name: "24 h" }));
		expect(await screen.findByText("Cost 0.03 EUR")).toBeTruthy();
		expect(screen.getByText("0.100 kWh")).toBeTruthy();
		expect(screen.getByText("Energy, the last 24 hours")).toBeTruthy();
		expect(
			screen.getByText("CPU package only, not the machine at the wall"),
		).toBeTruthy();
		expect(screen.getByText(/at 0\.30 EUR per kWh/)).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Hardware settings" }),
		).toBeNull();
	});

	it("says since when the energy is counted when the saved history is shorter than the range, and nothing when it covers it", async () => {
		const user = userEvent.setup();
		// 61 minutes of points under a 24 h range
		mocks.series.mockImplementation(async (input: { names: string[] }) =>
			input.names.map((name) => ({ name, points: points(61, () => 100) })),
		);
		mount();
		await feed();
		await user.click(screen.getByRole("button", { name: "24 h" }));
		expect(await screen.findByText("Energy, the last 24 hours")).toBeTruthy();
		expect((await screen.findAllByText(/^since [0-9]/)).length).toBeGreaterThan(
			0,
		);
		// a full hour of points under the 1 h range: no "since"
		await user.click(screen.getByRole("button", { name: "1 h" }));
		expect(await screen.findByText("Energy, the last hour")).toBeTruthy();
		expect(screen.queryAllByText(/^since [0-9]/)).toHaveLength(0);
	});

	it("the kWh is the integral of the package series of the selected range", async () => {
		const user = userEvent.setup();
		mocks.series.mockImplementation(async (input: { names: string[] }) =>
			input.names.map((name) => ({
				name,
				// 30 minutes at 200 W, a gap of two days, 30 more minutes at 200 W: the gap counts for nothing
				points: [
					...points(31, () => 200).map((p) => ({
						...p,
						at: p.at - 3_600_000 * 48,
					})),
					...points(31, () => 200),
				],
			})),
		);
		mount();
		await feed();
		await user.click(screen.getByRole("button", { name: "7 d" }));
		expect(await screen.findByText("0.200 kWh")).toBeTruthy();
		expect(mocks.series).toHaveBeenCalledWith(
			expect.objectContaining({ range: "7d" }),
		);
	});

	it("shows the reason and no number when power.read is unavailable", async () => {
		mocks.facts.mockResolvedValue(
			hwFacts(
				{},
				{
					power:
						"Power readings need the root helper (neo-helper), which is not running.",
				},
			),
		);
		mount();
		await feed({ power: { packageW: null, coreW: null, gpuW: 18 } });
		expect(
			await screen.findByText(
				"Power readings need the root helper (neo-helper), which is not running.",
			),
		).toBeTruthy();
		expect(screen.queryByText("Core domain")).toBeNull();
		expect(screen.queryByLabelText(/Power draw/)).toBeNull();
	});

	it("says the history is still being collected when a saved range is empty", async () => {
		const user = userEvent.setup();
		mocks.series.mockResolvedValue([]);
		mount();
		await feed();
		await user.click(screen.getByRole("button", { name: "1 h" }));
		expect(
			(
				await screen.findAllByText(
					/History for Power draw is still being collected/,
				)
			).length,
		).toBeGreaterThan(0);
		expect(screen.getByText("needs two readings")).toBeTruthy();
	});
});

describe("GPU, Memory, Disk and Network", () => {
	it("GPU shows busy, clock, temperature, power, video and shared memory", async () => {
		mount();
		await feed();
		const gpu = (await screen.findByText("Video memory")).closest(
			".card",
		) as HTMLElement;
		expect(within(gpu).getByText("6.0 %")).toBeTruthy();
		expect(within(gpu).getByText("800 MHz")).toBeTruthy();
		expect(within(gpu).getByText("49 °C")).toBeTruthy();
		expect(within(gpu).getByText("18 W")).toBeTruthy();
		expect(within(gpu).getByText("256 MB of 512 MB")).toBeTruthy();
		expect(within(gpu).getByText("12 MB of 15 GB")).toBeTruthy();
		expect(screen.getByLabelText("GPU busy: Busy over time")).toBeTruthy();
		expect(
			screen.getByLabelText(
				"GPU memory: Video memory and Shared memory over time",
			),
		).toBeTruthy();
	});

	it("a host without a GPU shows its one-line reason, not an error", async () => {
		mount();
		await feed({
			gpu: null,
			temps: [{ name: "Tctl", celsius: 60, highCelsius: null }],
		});
		expect(
			await screen.findByText(
				"This host has no GPU that the kernel reports here.",
			),
		).toBeTruthy();
		expect(screen.queryByLabelText(/^GPU busy/)).toBeNull();
	});

	it("Memory shows swap in and out, major faults, dirty pages and OOM kills", async () => {
		mount();
		await feed({
			memory: {
				swapInPps: 2,
				swapOutPps: 3,
				majFaultPs: 5,
				dirtyBytes: 400 * 1024,
				oomKills: 2,
			},
		});
		const memory = (await screen.findByText("Swap in")).closest(
			".card",
		) as HTMLElement;
		expect(within(memory).getByText("2.0 /s")).toBeTruthy();
		expect(within(memory).getByText("3.0 /s")).toBeTruthy();
		expect(within(memory).getByText("5.0 /s")).toBeTruthy();
		expect(within(memory).getByText("410 kB")).toBeTruthy();
		expect(within(memory).getByText("2").className).toContain("is-hot");
		expect(
			screen.getByLabelText("Swap activity: Swap in and Swap out over time"),
		).toBeTruthy();
		expect(screen.getByLabelText("Dirty pages: Dirty over time")).toBeTruthy();
	});

	it("Disk lists each disk with throughput, operations and busy time", async () => {
		mount();
		await feed();
		const disk = (await screen.findByRole("region", {
			name: "Disk sda",
		})) as HTMLElement;
		expect(within(disk).getByText("2 MB/s")).toBeTruthy();
		expect(within(disk).getByText("1 MB/s")).toBeTruthy();
		expect(within(disk).getByText("120 /s")).toBeTruthy();
		expect(within(disk).getByText("8.0 %")).toBeTruthy();
		expect(
			screen.getByLabelText("Disk sda throughput: Read and Write over time"),
		).toBeTruthy();
		expect(
			screen.getByLabelText("Disk sda operations: Operations over time"),
		).toBeTruthy();
		expect(screen.getByLabelText("Disk sda busy: Busy over time")).toBeTruthy();
	});

	it("NFS shares show throughput and latency, and a share without requests shows a dash for latency", async () => {
		mount();
		await feed({
			nfs: [
				{ mount: "movies", readBps: 20 * MIB, writeBps: 0, latencyMs: 6 },
				{ mount: "backup", readBps: 0, writeBps: 0, latencyMs: null },
			],
		});
		const movies = await screen.findByRole("region", { name: "Share movies" });
		expect(within(movies).getByText("20 MB/s")).toBeTruthy();
		expect(within(movies).getByText("6.0 ms")).toBeTruthy();
		const backup = screen.getByRole("region", { name: "Share backup" });
		expect(within(backup).getByText("-")).toBeTruthy();
		expect(within(backup).getByText("no requests just now")).toBeTruthy();
		expect(
			screen.getByLabelText("Share movies latency: Latency over time"),
		).toBeTruthy();
	});

	it("more disks than the page draws are counted, not drawn", async () => {
		mount();
		const disks = Array.from({ length: 10 }, (_, i) => ({
			name: `sd${i}`,
			readBps: 0,
			writeBps: 0,
			iops: 0,
			busyPct: 0,
		}));
		await feed({ disks, nfs: [] });
		expect(
			await screen.findByRole("region", { name: "Disk sd7" }),
		).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Disk sd8" })).toBeNull();
		expect(screen.getByText("2 more are not drawn here.")).toBeTruthy();
	});

	it("Network shows retransmits, errors, connections, conntrack fill as a percent of its maximum, and open files", async () => {
		mount();
		await feed();
		const net = (await screen.findByText("Retransmits")).closest(
			".card",
		) as HTMLElement;
		expect(within(net).getByText("0.3 /s")).toBeTruthy();
		expect(within(net).getByText("0.1 /s")).toBeTruthy();
		expect(within(net).getByText("7")).toBeTruthy();
		expect(within(net).getByText("164 of 262,144")).toBeTruthy();
		expect(within(net).getByText("0.06 % full")).toBeTruthy();
		expect(within(net).getByText("2,700")).toBeTruthy();
		expect(
			screen.getByLabelText("Conntrack fill: Conntrack over time"),
		).toBeTruthy();
	});

	it("each section whose source is absent shows its explanation, and no section shows an error", async () => {
		const reasons = {
			gpu: "No GPU files here.",
			memory: "No memory counters here.",
			disk: "No disk counters here.",
			nfs: "No NFS shares are mounted.",
			network: "No network counters here.",
			power: "No power counters here.",
		};
		mocks.facts.mockResolvedValue(hwFacts({}, reasons));
		mount();
		await feed();
		for (const reason of Object.values(reasons))
			expect(await screen.findByText(reason)).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText(/error/i)).toBeNull();
	});
});

describe("the tab as a whole", () => {
	it("says hardware metrics are not on this host when the server has none, with no sections", async () => {
		mocks.facts.mockRejectedValue(trpcError("Not found", "NOT_FOUND"));
		mount();
		expect(
			await screen.findByText(
				"Hardware metrics are not available on this host",
			),
		).toBeTruthy();
		expect(screen.queryByText("CPU")).toBeNull();
	});

	it("keeps the live numbers and warns once when only the facts fail", async () => {
		mocks.facts.mockRejectedValue(new Error("boom"));
		mount();
		await feed();
		expect(
			await screen.findByText("Some details are not available"),
		).toBeTruthy();
		expect(screen.getByRole("heading", { name: "Core 1" })).toBeTruthy();
	});

	it("a hidden page holds no hardware subscription and asks for no history", async () => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		mount();
		await screen.findByRole("group", { name: "Time range" });
		expect(mocks.live).not.toHaveBeenCalled();
	});

	it("the Live range asks the server for no history; a saved range asks in groups of at most 32 names", async () => {
		const user = userEvent.setup();
		mount();
		await feed();
		await screen.findByLabelText("CPU usage: Average over time");
		expect(mocks.series).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "1 h" }));
		await waitFor(() => expect(mocks.series).toHaveBeenCalled());
		for (const call of mocks.series.mock.calls)
			expect((call[0] as { names: string[] }).names.length).toBeLessThanOrEqual(
				32,
			);
		const asked = new Set(
			mocks.series.mock.calls.flatMap(
				(c) => (c[0] as { names: string[] }).names,
			),
		);
		expect(asked.has("cpu.thread.11.usage")).toBe(true);
		expect(asked.has("cpu.temp.tctl")).toBe(true);
		expect(asked.has("disk.sda.read.bps")).toBe(true);
		expect(asked.has("nfs.movies.latency.ms")).toBe(true);
	});
});

describe("the jump chips", () => {
	const scrolled: string[] = [];
	beforeEach(() => {
		scrolled.length = 0;
		Element.prototype.scrollIntoView = function (this: Element) {
			scrolled.push(this.id);
		};
	});
	afterEach(() => {
		// biome-ignore lint/suspicious/noExplicitAny: jsdom has no scrollIntoView; the test installed one
		delete (Element.prototype as any).scrollIntoView;
	});

	it("name the six sections in the order of the page", async () => {
		mount();
		await feed();
		const chips = await screen.findByRole("navigation", {
			name: "Jump to a section",
		});
		expect(
			within(chips)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["CPU", "Power", "GPU", "Memory", "Disk and shares", "Network"]);
	});

	it("a chip scrolls its own section into view", async () => {
		const user = userEvent.setup();
		mount();
		await feed();
		const chips = await screen.findByRole("navigation", {
			name: "Jump to a section",
		});
		await user.click(within(chips).getByRole("button", { name: "Memory" }));
		await user.click(
			within(chips).getByRole("button", { name: "Disk and shares" }),
		);
		expect(scrolled).toEqual(["hw-memory", "hw-disk"]);
		for (const id of ["hw-cpu", "hw-power", "hw-gpu", "hw-network"]) {
			expect(document.getElementById(id)).not.toBeNull();
		}
	});

	// G3 M-4: the ids are global, so a second Hardware page (a window and the phone app, or two renders) must not take the jump.
	it("a chip scrolls the section of its own page, whatever else in the document has the same id", async () => {
		const user = userEvent.setup();
		const decoy = document.createElement("div");
		decoy.id = "hw-memory";
		decoy.dataset.decoy = "true";
		document.body.prepend(decoy);
		Element.prototype.scrollIntoView = function (this: Element) {
			scrolled.push(this.hasAttribute("data-decoy") ? "decoy" : this.id);
		};
		try {
			mount();
			await feed();
			const chips = await screen.findByRole("navigation", {
				name: "Jump to a section",
			});
			await user.click(within(chips).getByRole("button", { name: "Memory" }));
			expect(scrolled).toEqual(["hw-memory"]);
		} finally {
			decoy.remove();
		}
	});

	it("are not offered while there is nothing to jump to", async () => {
		mocks.facts.mockRejectedValue(trpcError("Not found", "NOT_FOUND"));
		mount();
		await screen.findByText("Hardware metrics are not available on this host");
		expect(
			screen.queryByRole("navigation", { name: "Jump to a section" }),
		).toBeNull();
	});
});

describe("accessibility and themes", () => {
	it.each([
		["desktop", true],
		["phone", false],
	])("has no accessibility violations at %s width", async (_name, desktop) => {
		mockViewport(desktop);
		const { container } = mount();
		await feed();
		await screen.findByLabelText("CPU usage: Average over time");
		expect(await axe(container, noContrast)).toHaveProperty("violations", []);
	});

	it.each(["light", "dark"])(
		"has no accessibility violations in the %s theme",
		async (theme) => {
			document.documentElement.dataset.theme = theme;
			const { container } = mount();
			await feed();
			await screen.findByLabelText("CPU usage: Average over time");
			expect(await axe(container, noContrast)).toHaveProperty("violations", []);
		},
	);

	it("has no accessibility violations with sources missing", async () => {
		mocks.facts.mockResolvedValue(
			hwFacts({}, { gpu: "No GPU.", power: "No power.", nfs: "No NFS." }),
		);
		const { container } = mount();
		await feed({ gpu: null });
		await screen.findByText("No power.");
		expect(await axe(container, noContrast)).toHaveProperty("violations", []);
	});

	it("colours come from the theme variables only, so both themes follow", () => {
		expect(hardwareCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
		expect(hardwareCss).not.toMatch(/\b(rgb|rgba|hsl|hsla)\(/);
		expect(hardwareCss).toContain("var(--");
	});

	it("keeps a single column of cores and two columns of numbers on a phone (a rule on the app frame under 640 px)", () => {
		expect(hardwareCss).toMatch(
			/@container app \(max-width: 639\.98px\)[\s\S]*\.hw-cores/,
		);
		expect(hardwareCss).toMatch(/\.hw-stats[\s\S]*repeat\(2,/);
	});
});

describe("an Intel processor", () => {
	const intel = {
		temps: [
			{ name: "coretemp Core 0", celsius: 71, highCelsius: 100 },
			{ name: "coretemp Package id 0", celsius: 64, highCelsius: 100 },
		],
	};

	it("shows its package temperature, without the sentence about AMD's one sensor", async () => {
		mount();
		await feed(intel);
		const box = (
			await screen.findByRole("heading", { name: "Package temperature" })
		).closest(".act-chart") as HTMLElement;
		expect(within(box).getByText("64 °C")).toBeTruthy();
		expect(box.textContent).toContain("Warning level 100 °C");
		expect(box.textContent).not.toContain("Tctl");
		expect(screen.queryByText("Package temperature (Tctl)")).toBeNull();
	});
});
