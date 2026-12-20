import type { VmStatsLiveEvent, VmStatsPoint } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEBIAN, detailOf, HAOS } from "@/features/machines/test-fixtures";
import { VitalsCharts } from "./VitalsCharts";

type Observer = {
	onData: (event: VmStatsLiveEvent) => void;
	onError: (error: unknown) => void;
};

const mocks = vi.hoisted(() => ({
	stats: vi.fn(),
	statsLive: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			stats: { query: mocks.stats },
			statsLive: { subscribe: mocks.statsLive },
		},
	},
}));

const T0 = Date.UTC(2026, 9, 30, 9, 0, 0);
const point = (over: Partial<VmStatsPoint> = {}): VmStatsPoint => ({
	at: T0,
	cpuPercent: 8,
	memoryUsedMiB: 3100,
	diskReadBps: 2048,
	diskWriteBps: 1024,
	netRxBps: 4096,
	netTxBps: 512,
	...over,
});

let observer: Observer | undefined;
const unsubscribe = vi.fn();

function renderCharts(machine = detailOf(DEBIAN)) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<VitalsCharts m={machine} timeZone="Europe/Berlin" />
		</QueryClientProvider>,
	);
}

const now = () =>
	screen.getAllByTestId("vital-now").map((el) => el.textContent);

beforeEach(() => {
	observer = undefined;
	unsubscribe.mockReset();
	mocks.stats.mockReset().mockResolvedValue([]);
	mocks.statsLive
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			observer = next;
			return { unsubscribe };
		});
});

describe("VitalsCharts live usage", () => {
	it("shows a current value that follows the live stream (I-2)", async () => {
		renderCharts();
		expect(mocks.statsLive).toHaveBeenCalledWith(
			{ name: "dev-debian-01" },
			expect.anything(),
		);
		act(() =>
			observer?.onData({
				kind: "snapshot",
				points: [point({ at: T0 - 5000, cpuPercent: 3 })],
			}),
		);
		expect(now()[0]).toContain("3 %");
		act(() =>
			observer?.onData({ kind: "point", point: point({ cpuPercent: 42 }) }),
		);
		expect(now()[0]).toContain("42 %");
		expect(now()[0]).toContain("of 4 vCPU");
		expect(now()[1]).toContain("3 GB");
		expect(now()[1]).toContain("of 8.6 GB");
		expect(now()[2]).toContain("2 kB/s");
		expect(now()[3]).toContain("4.1 kB/s");
	});

	it("a machine that just started shows a dash until the first reading arrives, then the value", async () => {
		renderCharts();
		act(() => observer?.onData({ kind: "snapshot", points: [] }));
		expect(now()[0]).toContain("—");
		expect(now()[0]).toContain("waiting for the first reading");
		act(() =>
			observer?.onData({ kind: "point", point: point({ cpuPercent: 17 }) }),
		);
		expect(now()[0]).toContain("17 %");
		expect(now()[0]).not.toContain("waiting");
	});

	it("falls back to the query when the stream is down", async () => {
		mocks.stats.mockResolvedValue([point({ cpuPercent: 66 })]);
		renderCharts();
		act(() => observer?.onError(new Error("closed")));
		await waitFor(() => expect(now()[0]).toContain("66 %"));
	});

	it("the one hour query stops polling once the stream feeds the charts, and the headline ignores its old points", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			mocks.stats.mockResolvedValue([point({ cpuPercent: 66 })]);
			renderCharts();
			await waitFor(() => expect(mocks.stats).toHaveBeenCalledTimes(1));
			act(() => observer?.onData({ kind: "snapshot", points: [] }));
			expect(now()[0]).toContain("—");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(60_000);
			});
			expect(mocks.stats).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops listening when the page goes away", () => {
		const view = renderCharts();
		view.unmount();
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("a stopped machine opens no stream and asks for no readings", () => {
		renderCharts(detailOf(HAOS));
		expect(mocks.statsLive).not.toHaveBeenCalled();
		expect(mocks.stats).not.toHaveBeenCalled();
		expect(screen.getByText(/The machine is off/)).toBeTruthy();
	});
});
