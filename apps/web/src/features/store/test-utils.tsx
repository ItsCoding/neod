import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	type RenderOptions,
	type RenderResult,
	render,
} from "@testing-library/react";
import { type Mock, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { buildPageRoutes } from "@/page-routes";
import { storePages } from "./pages";

// biome-ignore lint/suspicious/noExplicitAny: a test double takes whatever the component sends
type Fn = Mock<(...args: any[]) => any>;
const query = () => ({ query: vi.fn() as Fn });
const mutate = () => ({ mutate: vi.fn() as Fn });

/** The parts of `trpcClient` the App Store calls; each test file mocks `@/lib/trpc` with this. */
export const makeApi = () => ({
	catalog: {
		list: query(),
		get: query(),
		readme: query(),
		context: query(),
		refresh: mutate(),
		preview: mutate(),
		install: mutate(),
		makeFolder: mutate(),
	},
	stacks: {
		list: query(),
		get: query(),
		paths: { browse: query() },
	},
	jobs: { get: query(), log: query() },
});

export type Api = ReturnType<typeof makeApi>;

/** The store's own pages under a memory router, as a window holds them. */
export function renderStore(
	path: string,
	options?: RenderOptions,
): RenderResult & { router: ReturnType<typeof createRouter> } {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren(buildPageRoutes(root, { pages: storePages })),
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
		options,
	);
	return { ...result, router: router as ReturnType<typeof createRouter> };
}
