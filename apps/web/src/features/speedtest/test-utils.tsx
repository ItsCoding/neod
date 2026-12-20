import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { type Mock, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";

// biome-ignore lint/suspicious/noExplicitAny: a test double takes whatever the component sends
type Fn = Mock<(...args: any[]) => any>;

export type Api = {
	features: { list: { query: Fn } };
	speedtest: {
		state: { query: Fn };
		latest: { query: Fn };
		history: { query: Fn };
		get: { query: Fn };
		run: { mutate: Fn };
		settings: { get: { query: Fn }; set: { mutate: Fn } };
	};
};

/** The parts of `trpcClient` the speed test components call; each test file mocks `@/lib/trpc` with this. */
export const makeApi = (): Api => ({
	features: { list: { query: vi.fn() } },
	speedtest: {
		state: { query: vi.fn() },
		latest: { query: vi.fn() },
		history: { query: vi.fn() },
		get: { query: vi.fn() },
		run: { mutate: vi.fn() },
		settings: { get: { query: vi.fn() }, set: { mutate: vi.fn() } },
	},
});

/** Renders `ui` under a query client and the toast provider. */
export function renderSpeed(
	ui: ReactNode,
): RenderResult & { client: QueryClient } {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const result = render(
		<QueryClientProvider client={client}>
			<ToastProvider>{ui}</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...result, client };
}
