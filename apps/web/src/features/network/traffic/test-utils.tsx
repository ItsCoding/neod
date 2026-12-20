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
import {
	DIAGRAM_NODES,
	live,
	NEW_DESTINATIONS,
	result,
	status,
} from "./fixtures";

/** What `netflows.owners` answers: the owners of the fixture diagram. */
const OWNER_LIST = DIAGRAM_NODES.filter(
	(n) => n.column === "owner" && n.owner,
).map((n) => ({ owner: n.owner, label: n.label, bytes: n.bytes }));

// biome-ignore lint/suspicious/noExplicitAny: a test double takes whatever the component sends
type Fn = Mock<(...args: any[]) => any>;

export type Api = {
	jobs: { watch: { subscribe: Fn } };
	netflows: {
		status: { query: Fn };
		query: { query: Fn };
		owners: { query: Fn };
		newDestinations: { query: Fn };
		alerts: { query: Fn };
		series: { query: Fn };
		live: { subscribe: Fn };
		setEnabled: { mutate: Fn };
		setAlert: { mutate: Fn };
		dismissNew: { mutate: Fn };
		deleteHistory: { mutate: Fn };
		geoipUpdate: { mutate: Fn };
	};
};

/** The parts of `trpcClient` the Network tab calls; each test file mocks `@/lib/trpc` with this. */
export const makeApi = (): Api => ({
	jobs: { watch: { subscribe: vi.fn() } },
	netflows: {
		status: { query: vi.fn() },
		query: { query: vi.fn() },
		owners: { query: vi.fn() },
		newDestinations: { query: vi.fn() },
		alerts: { query: vi.fn() },
		series: { query: vi.fn() },
		live: { subscribe: vi.fn() },
		setEnabled: { mutate: vi.fn() },
		setAlert: { mutate: vi.fn() },
		dismissNew: { mutate: vi.fn() },
		deleteHistory: { mutate: vi.fn() },
		geoipUpdate: { mutate: vi.fn() },
	},
});

/** What the server answers when the feature is on and has data; a test overrides what it needs. */
export function answerWithData(api: Api) {
	api.netflows.status.query.mockResolvedValue(status());
	api.netflows.query.query.mockResolvedValue(result());
	api.netflows.owners.query.mockResolvedValue(OWNER_LIST);
	api.netflows.newDestinations.query.mockResolvedValue(NEW_DESTINATIONS);
	api.netflows.alerts.query.mockResolvedValue([]);
	api.netflows.series.query.mockResolvedValue({
		bucketMs: 300_000,
		points: [],
	});
	api.netflows.live.subscribe.mockImplementation(
		(_: unknown, handlers: { onData: (l: unknown) => void }) => {
			queueMicrotask(() => handlers.onData(live()));
			return { unsubscribe: vi.fn() };
		},
	);
	api.netflows.setEnabled.mutate.mockResolvedValue(status());
	api.netflows.setAlert.mutate.mockResolvedValue({ ok: true });
	api.netflows.dismissNew.mutate.mockResolvedValue({ ok: true });
	api.netflows.deleteHistory.mutate.mockResolvedValue({ ok: true });
	api.netflows.geoipUpdate.mutate.mockResolvedValue({ jobId: "job1" });
	api.jobs.watch.subscribe.mockImplementation(() => ({ unsubscribe: vi.fn() }));
}

/** Renders `ui` under a router (the filters live in the URL), a query client and the toast provider. */
export function renderNetwork(
	ui: ReactNode,
	path = "/network/traffic",
): RenderResult & {
	client: QueryClient;
	history: ReturnType<typeof createMemoryHistory>;
} {
	const root = createRootRoute();
	const history = createMemoryHistory({ initialEntries: [path] });
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/network/traffic",
				component: () => ui,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/docker/$name",
				component: () => <p>stack page</p>,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/machines/$name",
				component: () => <p>machine page</p>,
			}),
		]),
		history,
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
	return { ...result, client, history };
}

/** A 2D context that accepts every call; the tests look at the model, not at pixels. */
export function fakeContext() {
	const store: Record<string | symbol, unknown> = {};
	return new Proxy(store, {
		get(t, p) {
			if (p in t) return t[p];
			if (p === "createRadialGradient") return () => ({ addColorStop() {} });
			if (p === "measureText") return (s: string) => ({ width: s.length * 6 });
			return () => {};
		},
		set(t, p, v) {
			t[p] = v;
			return true;
		},
	}) as unknown as CanvasRenderingContext2D;
}
