import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { type Mock, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";

// biome-ignore lint/suspicious/noExplicitAny: a test double takes whatever the component sends
type Fn = Mock<(...args: any[]) => any>;

export type Api = {
	features: { list: { query: Fn } };
	connectivity: {
		status: { query: Fn };
		watch: { subscribe: Fn };
		history: { query: Fn };
		outages: { query: Fn };
		settings: { get: { query: Fn }; set: { mutate: Fn } };
		targets: {
			list: { query: Fn };
			create: { mutate: Fn };
			update: { mutate: Fn };
			remove: { mutate: Fn };
			resetDefaults: { mutate: Fn };
			test: { mutate: Fn };
		};
	};
	/** The "Speed test" section of Settings > Connectivity. */
	speedtest: {
		latest: { query: Fn };
		settings: { get: { query: Fn }; set: { mutate: Fn } };
	};
};

/** The parts of `trpcClient` the connectivity components call; each test file mocks `@/lib/trpc` with this. */
export const makeApi = (): Api => ({
	features: { list: { query: vi.fn() } },
	connectivity: {
		status: { query: vi.fn() },
		watch: { subscribe: vi.fn() },
		history: { query: vi.fn() },
		outages: { query: vi.fn() },
		settings: { get: { query: vi.fn() }, set: { mutate: vi.fn() } },
		targets: {
			list: { query: vi.fn() },
			create: { mutate: vi.fn() },
			update: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
			resetDefaults: { mutate: vi.fn() },
			test: { mutate: vi.fn() },
		},
	},
	speedtest: {
		latest: { query: vi.fn().mockResolvedValue(null) },
		settings: {
			get: { query: vi.fn().mockResolvedValue({ intervalMinutes: 360 }) },
			set: { mutate: vi.fn() },
		},
	},
});

/** Renders `ui` under a router (the tables navigate), a query client and the toast provider. */
export function renderConnectivity(
	ui: ReactNode,
	path = "/",
): RenderResult & { client: QueryClient } {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({ getParentRoute: () => root, path, component: () => ui }),
			createRoute({
				getParentRoute: () => root,
				path: "/settings",
				component: () => <p>settings</p>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const result = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<RouterProvider router={router} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...result, client };
}
