import type { JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JobLog } from "./JobLog";

const mocks = vi.hoisted(() => ({ logTail: vi.fn(), watch: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		jobs: {
			logTail: { subscribe: mocks.logTail },
			watch: { subscribe: mocks.watch },
		},
	},
}));

const job = (over: Partial<JobView>): JobView => ({
	id: "abcdefghijkl",
	kind: "stack.deploy",
	state: "running",
	progress: null,
	message: "",
	steps: [],
	target: "jellyfin",
	createdAt: 1,
	updatedAt: 2,
	result: null,
	...over,
});

function renderLog(view: JobView) {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<JobLog jobId={view.id} job={view} title="Deploy log" />
		</QueryClientProvider>,
	);
}

/** The log answers with these lines and says whether the job is over. */
const answer = (lines: string[], final: boolean) =>
	mocks.logTail.mockImplementation(
		(_input: unknown, handlers: { onData: (tail: unknown) => void }) => {
			handlers.onData({ lines, nextLine: lines.length, final });
			return { unsubscribe: vi.fn() };
		},
	);

beforeEach(() => {
	mocks.logTail.mockReset();
	mocks.watch.mockReset().mockReturnValue({ unsubscribe: vi.fn() });
});

describe("JobLog", () => {
	it("a finished job with no output says (no output) and shows no spinner", () => {
		answer([], true);
		renderLog(job({ state: "succeeded" }));
		expect(screen.getByText("(no output)")).toBeTruthy();
		expect(screen.queryByText(/Waiting for output/)).toBeNull();
		expect(screen.queryByRole("progressbar")).toBeNull();
	});

	it("a failed job shows its error as a sentence with the raw text behind Details", () => {
		answer([], true);
		renderLog(
			job({
				state: "failed",
				message:
					"ENOENT: no such file or directory, mkdir '/srv/stacks/jellyfin'",
			}),
		);
		const alert = screen.getByRole("alert");
		expect(
			within(alert).getByText(/needs is missing on the host/),
		).toBeTruthy();
		expect(within(alert).getByText("Details")).toBeTruthy();
		expect(screen.queryByText(/Waiting for output/)).toBeNull();
	});

	it("a running job without output shows the waiting line and an indeterminate bar with its step", () => {
		answer([], false);
		renderLog(
			job({
				steps: [
					{ label: "Check the compose file", state: "done" },
					{ label: "Pull images", state: "running" },
				],
			}),
		);
		expect(screen.getByText(/Waiting for output/)).toBeTruthy();
		const bar = screen.getByRole("progressbar");
		expect(bar.getAttribute("aria-valuenow")).toBeNull();
		expect(screen.getByText("Pull images")).toBeTruthy();
	});

	it("a pull shows 'n of m layers' as a determinate bar", () => {
		answer(
			[
				"4f4fb700ef54: Pulling fs layer",
				"a1b2c3d4e5f6: Pulling fs layer",
				"4f4fb700ef54: Pull complete",
			],
			false,
		);
		renderLog(job({ kind: "image.pull" }));
		expect(screen.getByText(/^1 of 2 layers/)).toBeTruthy();
		expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
			"50",
		);
	});
});
