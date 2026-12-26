import type {
	ActivityBoxView,
	ActivityPoint,
	ActivitySeries,
	ActivitySnapshot,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { type Mock, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { hwFacts } from "./hardware/fixtures";
import { events, facts, GIB, points, row, snapshot, T0 } from "./test-fixtures";

// The server as the Activity pages see it with a second box. Every answer says which computer it is of, so that a test can
// tell the numbers of one from the other's.

export const BOX = "box-00000b02";

export const HERE: ActivityBoxView = {
	box: "local",
	name: "neo-host",
	color: "blue",
	state: "live",
	since: null,
	lastAt: T0,
};
export const SECOND: ActivityBoxView = {
	box: BOX,
	name: "second-box",
	color: "violet",
	state: "live",
	since: null,
	lastAt: T0,
};

type Handlers = {
	onData: (event: unknown) => void;
	onConnectionStateChange: (state: { state: string }) => void;
	onError: (error: unknown) => void;
};
type Input = { box?: string } | undefined;

/** The calls of the fake server. */
type Call =
	| "features"
	| "hostInfo"
	| "boxes"
	| "boxList"
	| "wake"
	| "live"
	| "history"
	| "series"
	| "system"
	| "events"
	| "diskUse"
	| "hwLive"
	| "hwFacts"
	| "hwSeries"
	| "price"
	| "machines"
	| "stacks"
	| "procs"
	| "procTimeline"
	| "procTop"
	| "confirm";

export type BoxServer = {
	mocks: Record<Call, Mock>;
	client: object;
	/** The open subscriptions by the box they are of. */
	live: Map<string, Handlers>;
	hw: Map<string, Handlers>;
	procs: Map<string, Handlers>;
	reset: () => void;
};

export const boxMocks = (): BoxServer => {
	const live = new Map<string, Handlers>();
	const hw = new Map<string, Handlers>();
	const procs = new Map<string, Handlers>();
	const subscriber = (into: Map<string, Handlers>) =>
		vi.fn((input: Input, handlers: Handlers) => {
			into.set(input?.box ?? "local", handlers);
			return { unsubscribe: () => {} };
		});
	const mocks: Record<Call, Mock> = {
		features: vi.fn(),
		hostInfo: vi.fn(),
		boxes: vi.fn(),
		boxList: vi.fn(),
		wake: vi.fn(),
		live: subscriber(live),
		history: vi.fn(),
		series: vi.fn(),
		system: vi.fn(),
		events: vi.fn(),
		diskUse: vi.fn(),
		hwLive: subscriber(hw),
		hwFacts: vi.fn(),
		hwSeries: vi.fn(),
		price: vi.fn(),
		machines: vi.fn(),
		stacks: vi.fn(),
		procs: subscriber(procs),
		procTimeline: vi.fn(),
		procTop: vi.fn(),
		confirm: vi.fn(),
	};
	const client = {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		boxes: {
			list: { query: mocks.boxList },
			wake: { mutate: mocks.wake },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		machines: {
			list: { query: mocks.machines },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		stacks: {
			list: { query: mocks.stacks },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		processes: {
			overview: { subscribe: mocks.procs },
			timeline: { query: mocks.procTimeline },
			top: { query: mocks.procTop },
		},
		settings: { activity: { price: { get: { query: mocks.price } } } },
		activity: {
			boxes: { query: mocks.boxes },
			live: { subscribe: mocks.live },
			history: { query: mocks.history },
			series: { query: mocks.series },
			system: { query: mocks.system },
			events: { query: mocks.events },
			diskUse: { query: mocks.diskUse },
			hardware: {
				live: { subscribe: mocks.hwLive },
				facts: { query: mocks.hwFacts },
				series: { query: mocks.hwSeries },
			},
		},
	};
	/** The defaults: two computers, each answering with its own numbers. */
	const reset = () => {
		live.clear();
		hw.clear();
		procs.clear();
		for (const m of Object.values(mocks)) m.mockClear();
		mocks.features.mockResolvedValue([
			"home",
			"activity",
			"docker",
			"machines",
			"settings",
			"desktop",
		]);
		mocks.hostInfo.mockResolvedValue({ timeZone: "UTC" });
		mocks.boxes.mockResolvedValue([HERE, SECOND]);
		mocks.boxList.mockResolvedValue([]);
		mocks.wake.mockResolvedValue(undefined);
		mocks.history.mockImplementation(async () => points(30));
		mocks.series.mockResolvedValue([] as ActivitySeries[]);
		mocks.system.mockImplementation(async (input: Input) =>
			facts(input?.box ? { cpuCount: 16 } : {}),
		);
		mocks.events.mockResolvedValue(events);
		mocks.diskUse.mockReturnValue(new Promise(() => {}));
		mocks.hwFacts.mockResolvedValue(hwFacts());
		mocks.hwSeries.mockResolvedValue([]);
		mocks.price.mockResolvedValue(null);
		mocks.machines.mockResolvedValue([]);
		mocks.stacks.mockResolvedValue([]);
		mocks.procTimeline.mockReturnValue(new Promise(() => {}));
		mocks.procTop.mockReturnValue(new Promise(() => {}));
	};
	return { mocks, client, live, hw, procs, reset };
};

/** A round of this server: 40 % CPU, stacks "media" and "web", a machine "win11". */
export const localSnapshot = (): ActivitySnapshot => snapshot();

/** A round of the second box: 77 % CPU, a stack "photos", a machine "build-01". */
export const boxSnapshot = (): ActivitySnapshot =>
	snapshot({
		hostCpuCount: 16,
		rows: [
			row("host", "host", {
				name: "Host",
				cpuPct: 77,
				memBytes: 18 * GIB,
				totalBytes: 64 * GIB,
			}),
			row("stack", "photos", { cpuPct: 9, memBytes: 3 * GIB }),
			row("vm", "uuid-9", {
				name: "build-01",
				state: "running",
				cpuPct: 14,
				memBytes: 16 * GIB,
				totalBytes: 16 * GIB,
			}),
			row("unit", "box-only.service", { cpuPct: 1, memBytes: 1e8 }),
			row("container", "photos-server-1", {
				stack: "photos",
				service: "server",
				state: "running",
				cpuPct: 9,
				memBytes: 3 * GIB,
			}),
		],
	});

/** Points a minute apart with a hole of three hours in the middle, ending at `end`. */
export function holedPoints(end: number): ActivityPoint[] {
	const before = points(10).map((p, i) => ({
		...p,
		at: end - 200 * 60_000 + i * 60_000,
	}));
	const after = points(10).map((p, i) => ({
		...p,
		at: end - (9 - i) * 60_000,
	}));
	return [...before, ...after];
}

export function mountWith(
	children: ReactNode,
): RenderResult & { queryClient: QueryClient } {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const rendered = render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<main>{children}</main>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...rendered, queryClient };
}

export const emitTo = (
	handlers: Map<string, Handlers>,
	box: string,
	event: unknown,
) => act(() => handlers.get(box)?.onData(event));
