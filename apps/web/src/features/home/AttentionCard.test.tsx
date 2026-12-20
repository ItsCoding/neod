import type { AttentionItem } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionPills, useAttention } from "./AttentionCard";
import { AttentionList } from "./AttentionList";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	watch: vi.fn(),
	unsubscribe: vi.fn(),
	go: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		attention: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
		},
	},
}));

// Links are plain anchors here: the router is not part of this test.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, ...props }: { href: string }) => (
		<a href={href} {...props} />
	),
}));

const error: AttentionItem = {
	id: "pool-below-reserve",
	level: "error",
	title: "Pool below reserve",
	detail: "The pool has 4 GB free; 40 GB are kept free.",
	href: "/machines",
};
const warn: AttentionItem = {
	id: "crashed:web",
	level: "warn",
	title: "web crashed",
	detail: "The guest stopped by itself.",
	href: "/machines/web",
};

function Probe() {
	const items = useAttention();
	return (
		<>
			<AttentionPills items={items} />
			<AttentionList items={items} />
		</>
	);
}

function renderProbe() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<Probe />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.features.mockResolvedValue(["home", "machines"]);
	mocks.list.mockResolvedValue([error, warn]);
	mocks.watch.mockReturnValue({ unsubscribe: mocks.unsubscribe });
});

describe("AttentionPills", () => {
	it("counts errors and warnings apart", () => {
		render(<AttentionPills items={[error, warn, { ...warn, id: "x" }]} />);
		expect(screen.getByText("1 needs attention")).toBeTruthy();
		expect(screen.getByText("2 warnings")).toBeTruthy();
	});
});

describe("useAttention", () => {
	it("reads the list and follows the subscription", async () => {
		renderProbe();
		expect(await screen.findByText("Pool below reserve")).toBeTruthy();
		const handlers = mocks.watch.mock.calls[0]?.[1] as {
			onData: (items: AttentionItem[]) => void;
		};
		handlers.onData([warn]);
		await waitFor(() =>
			expect(screen.queryByText("Pool below reserve")).toBeNull(),
		);
		expect(screen.getByText("web crashed")).toBeTruthy();
	});

	it("asks nothing when neither the machines nor the assistant feature is on", async () => {
		mocks.features.mockResolvedValue(["home"]);
		renderProbe();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(mocks.list).not.toHaveBeenCalled();
		expect(mocks.watch).not.toHaveBeenCalled();
	});

	it("is on with the assistant feature alone (the Assistant's items show with machines off)", async () => {
		mocks.features.mockResolvedValue(["home", "assistant"]);
		mocks.list.mockResolvedValue([
			{
				id: "assistant-needs-you:c1",
				level: "warn",
				title: "The Assistant needs you",
				detail: "A run failed.",
				href: "/assistant/c1",
			},
		]);
		renderProbe();
		expect(await screen.findByText("The Assistant needs you")).toBeTruthy();
		expect(mocks.watch).toHaveBeenCalled();
	});

	it("stops the subscription on unmount", async () => {
		const view = renderProbe();
		await screen.findByText("Pool below reserve");
		view.unmount();
		// The shared subscription closes one microtask after the last consumer has left.
		await waitFor(() => expect(mocks.unsubscribe).toHaveBeenCalled());
	});
});
