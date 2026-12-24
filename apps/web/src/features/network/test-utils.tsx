import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	type RouterHistory,
	RouterProvider,
} from "@tanstack/react-router";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { type Mock, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";

// biome-ignore lint/suspicious/noExplicitAny: a test double takes whatever the component sends
type Fn = Mock<(...args: any[]) => any>;

type Q = { query: Fn };
type M = { mutate: Fn };

const query = (): Q => ({ query: vi.fn() });
const mutate = (): M => ({ mutate: vi.fn() });

export type Api = {
	lan: Record<
		| "devices"
		| "device"
		| "topology"
		| "settings"
		| "presence"
		| "wakeState"
		| "graph",
		Q
	> &
		Record<
			| "add"
			| "update"
			| "remove"
			| "setSettings"
			| "wake"
			| "setPosition"
			| "resetLayout",
			M
		>;
	netflows: Record<"status" | "query" | "series", Q>;
	connectivity: { targets: { list: Q; create: M } };
	machines: { power: M };
	access: { mine: Q };
};

/** The parts of `trpcClient` the Devices components call; each test file mocks `@/lib/trpc` with this. */
export const makeApi = (): Api => ({
	lan: {
		devices: query(),
		device: query(),
		topology: query(),
		settings: query(),
		presence: query(),
		wakeState: query(),
		graph: query(),
		add: mutate(),
		update: mutate(),
		remove: mutate(),
		setSettings: mutate(),
		wake: mutate(),
		setPosition: mutate(),
		resetLayout: mutate(),
	},
	netflows: { status: query(), query: query(), series: query() },
	connectivity: { targets: { list: query(), create: mutate() } },
	machines: { power: mutate() },
	access: { mine: query() },
});

/** Renders `ui` under a router (the tables navigate), a query client and the toast provider. */
export function renderNet(
	ui: ReactNode,
	path = "/",
	/** Puts data into the cache before the first render (what an earlier screen has already read). */
	seed?: (client: QueryClient) => void,
): RenderResult & { client: QueryClient; router: { history: RouterHistory } } {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: path.split("?")[0] ?? "/",
				component: () => ui,
			}),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	seed?.(client);
	const result = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<RouterProvider router={router} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...result, client, router };
}

export type { Fn };
