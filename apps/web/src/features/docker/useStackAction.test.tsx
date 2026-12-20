import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { useStackAction } from "./useStacks";

const mocks = vi.hoisted(() => ({ action: vi.fn(), watch: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: { action: { mutate: mocks.action } },
		jobs: { watch: { subscribe: mocks.watch } },
	},
}));

let run: ReturnType<typeof useStackAction> | undefined;
function Probe() {
	run = useStackAction();
	return null;
}

function renderProbe() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<Probe />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	run = undefined;
	mocks.action.mockReset().mockResolvedValue({ jobId: "job-1" });
	mocks.watch.mockReset();
});

describe("useStackAction", () => {
	it("says the stack stopped when its job succeeded", async () => {
		mocks.watch.mockImplementation(
			(_input: unknown, handlers: { onData: (view: unknown) => void }) => {
				handlers.onData({ id: "job-1", state: "succeeded" });
				return { unsubscribe: vi.fn() };
			},
		);
		renderProbe();
		await act(async () => {
			await run?.("jellyfin", "stop");
		});
		expect(await screen.findByText("jellyfin stopped")).toBeTruthy();
	});

	it("does not claim success when the link to the job breaks", async () => {
		mocks.watch.mockImplementation(
			(_input: unknown, handlers: { onError: (error: unknown) => void }) => {
				handlers.onError(new Error("socket closed"));
				return { unsubscribe: vi.fn() };
			},
		);
		renderProbe();
		await act(async () => {
			await run?.("jellyfin", "stop");
		});
		expect(await screen.findByText(/The link to it broke/)).toBeTruthy();
		expect(screen.getByText("jellyfin: stop was sent")).toBeTruthy();
		expect(screen.queryByText("jellyfin stopped")).toBeNull();
	});
});
