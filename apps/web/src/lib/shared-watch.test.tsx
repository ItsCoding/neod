/**
 * The five realtime hooks of the Desktop spec (section 2.5): however many pages and windows use one of them, there is
 * one tRPC subscription and one snapshot. Each hook is mounted twice here, as two windows would.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWatchStacks } from "@/features/docker/useStacks";
import { useAttention } from "@/features/home/AttentionCard";
import { useHostMetrics } from "@/features/home/useHostMetrics";
import { useWatchMachines } from "@/features/machines/useMachines";
import { useSessionList } from "@/features/terminal/queries";

type Handlers = Record<string, (...args: never[]) => void>;

const mocks = vi.hoisted(() => {
	const handlers: Record<string, Handlers> = {};
	const unsubscribe = vi.fn();
	const watch = (name: string) =>
		vi.fn((_input: unknown, h: Handlers) => {
			handlers[name] = h;
			return { unsubscribe };
		});
	return {
		handlers,
		unsubscribe,
		machines: watch("machines"),
		stacks: watch("stacks"),
		sessions: watch("sessions"),
		attention: watch("attention"),
		metrics: watch("metrics"),
	};
});

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: vi.fn().mockResolvedValue(["machines"]) } },
		machines: {
			watch: { subscribe: mocks.machines },
			list: { query: vi.fn().mockResolvedValue([]) },
		},
		stacks: {
			watch: { subscribe: mocks.stacks },
			list: { query: vi.fn().mockResolvedValue([]) },
		},
		terminal: {
			sessions: {
				watch: { subscribe: mocks.sessions },
				list: { query: vi.fn().mockResolvedValue([]) },
			},
		},
		attention: {
			watch: { subscribe: mocks.attention },
			list: { query: vi.fn().mockResolvedValue([]) },
		},
		metrics: {
			live: { subscribe: mocks.metrics },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
	},
}));

function Wrapper({
	client,
	children,
}: {
	client: QueryClient;
	children: ReactNode;
}) {
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function twoWindows(Hook: () => unknown) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	function Window() {
		Hook();
		return null;
	}
	const a = render(<Window />, {
		wrapper: ({ children }) => <Wrapper client={client}>{children}</Wrapper>,
	});
	const b = render(<Window />, {
		wrapper: ({ children }) => <Wrapper client={client}>{children}</Wrapper>,
	});
	return { a, b, client };
}

const seen: string[] = [];
function Probe({ id }: { id: string }) {
	const link = useWatchMachines();
	seen.push(`${id}:${link}`);
	return null;
}

const flush = () => act(async () => void (await Promise.resolve()));

beforeEach(() => {
	for (const mock of [
		mocks.machines,
		mocks.stacks,
		mocks.sessions,
		mocks.attention,
		mocks.metrics,
		mocks.unsubscribe,
	])
		mock.mockClear();
});

const cases: Array<[string, () => unknown, typeof mocks.machines]> = [
	["machines.watch", useWatchMachines, mocks.machines],
	["stacks.watch", useWatchStacks, mocks.stacks],
	["terminal.sessions.watch", useSessionList, mocks.sessions],
	["metrics.live", () => useHostMetrics("1h" as never), mocks.metrics],
];

describe("shared realtime subscriptions", () => {
	it.each(cases)(
		"%s: two windows, one subscription",
		async (_name, hook, subscribe) => {
			const { a, b } = twoWindows(hook);
			await flush();
			expect(subscribe).toHaveBeenCalledTimes(1);

			a.unmount();
			await flush();
			expect(mocks.unsubscribe).not.toHaveBeenCalled();

			b.unmount();
			await flush();
			expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
		},
	);

	it("attention.watch: two windows, one subscription, only while the machines feature is on", async () => {
		const { a, b } = twoWindows(useAttention);
		await waitFor(() => expect(mocks.attention).toHaveBeenCalledTimes(1));
		await flush();
		expect(mocks.attention).toHaveBeenCalledTimes(1);
		a.unmount();
		b.unmount();
		await flush();
		expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("a window opened later sees the live state of the first one (machines link)", async () => {
		seen.length = 0;
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<Wrapper client={client}>{children}</Wrapper>
		);
		const first = render(<Probe id="one" />, { wrapper });
		await flush();
		const onData = mocks.handlers.machines?.onData as
			| ((e: unknown) => void)
			| undefined;
		if (!onData) throw new Error("machines.watch was not subscribed");
		act(() => onData({ kind: "snapshot", machines: [] }));
		render(<Probe id="two" />, { wrapper });
		expect(seen).toContain("one:live");
		expect(seen[seen.length - 1]).toBe("two:live");
		expect(mocks.machines).toHaveBeenCalledTimes(1);
		first.unmount();
	});
});
