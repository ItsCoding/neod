import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunLog } from "./run-log";

const mocks = vi.hoisted(() => ({ logTail: vi.fn(), watch: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		jobs: {
			logTail: { subscribe: mocks.logTail },
			watch: { subscribe: mocks.watch },
		},
	},
}));

const view = (state: string) => ({
	id: "abcdefghijkl",
	kind: "server.backup",
	state,
	progress: null,
	message: "",
	steps: [],
	target: "srv-1",
	createdAt: 1,
	updatedAt: 2,
	result: null,
});

function show() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<RunLog jobId="abcdefghijkl" label="Dec 16, 10:00" />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.logTail.mockReset();
	mocks.watch.mockReset();
});

describe("Show log of a run", () => {
	it("a run without a job has no log to show", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<RunLog jobId={null} label="x" />
			</QueryClientProvider>,
		);
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("nothing is fetched until the log is asked for; a finished run shows the kept log", async () => {
		mocks.watch.mockImplementation(
			(_i: unknown, h: { onData: (v: unknown) => void }) => {
				h.onData(view("succeeded"));
				return { unsubscribe: vi.fn() };
			},
		);
		mocks.logTail.mockImplementation(
			(_i: unknown, h: { onData: (v: unknown) => void }) => {
				h.onData({
					lines: ["Connect: started", "Connect: done in 0.4 s"],
					nextLine: 2,
					final: true,
				});
				return { unsubscribe: vi.fn() };
			},
		);
		show();
		expect(mocks.logTail).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: /Show log/ }));
		expect(await screen.findByText("Connect: done in 0.4 s")).toBeTruthy();
		expect(mocks.logTail.mock.calls[0]?.[0]).toEqual({
			id: "abcdefghijkl",
			fromLine: 0,
		});
		// and it can be hidden again
		await userEvent.click(screen.getByRole("button", { name: /Hide log/ }));
		expect(screen.queryByText("Connect: done in 0.4 s")).toBeNull();
	});

	it("a running run follows its log: lines that come later are added", async () => {
		let push: (tail: unknown) => void = () => {};
		mocks.watch.mockImplementation(
			(_i: unknown, h: { onData: (v: unknown) => void }) => {
				h.onData(view("running"));
				return { unsubscribe: vi.fn() };
			},
		);
		mocks.logTail.mockImplementation(
			(_i: unknown, h: { onData: (v: unknown) => void }) => {
				push = h.onData;
				h.onData({ lines: ["Copy files: started"], nextLine: 1, final: false });
				return { unsubscribe: vi.fn() };
			},
		);
		show();
		await userEvent.click(screen.getByRole("button", { name: /Show log/ }));
		expect(await screen.findByText("Copy files: started")).toBeTruthy();
		push({
			lines: ["copied 3.8 MB (40%), 10.00MB/s"],
			nextLine: 2,
			final: false,
		});
		await waitFor(() =>
			expect(screen.getByText("copied 3.8 MB (40%), 10.00MB/s")).toBeTruthy(),
		);
		expect(screen.getByText("Copy files: started")).toBeTruthy();
	});

	it("the log of a pruned run is said to be no longer kept", async () => {
		const gone = new TRPCClientError("No such job", {
			result: {
				error: {
					message: "No such job",
					code: -32004,
					data: { neoCode: "NOT_FOUND" },
				},
			},
		} as never);
		mocks.watch.mockImplementation(
			(_i: unknown, h: { onError: (e: unknown) => void }) => {
				h.onError(gone);
				return { unsubscribe: vi.fn() };
			},
		);
		mocks.logTail.mockImplementation(
			(_i: unknown, h: { onError: (e: unknown) => void }) => {
				h.onError(gone);
				return { unsubscribe: vi.fn() };
			},
		);
		show();
		await userEvent.click(screen.getByRole("button", { name: /Show log/ }));
		expect(
			await screen.findByText("The log of this run is no longer kept"),
		).toBeTruthy();
		expect(screen.queryByText(/Waiting for output/)).toBeNull();
	});
});
