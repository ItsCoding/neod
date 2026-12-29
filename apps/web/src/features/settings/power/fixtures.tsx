import type {
	BoxView,
	OpsServiceView,
	PowerImpact,
	PowerRun,
} from "@neo/shared";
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
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";

// What the tests of Power & services and Logs feed the pages, and a small router with the address they read their box from.

export const HOUR = 3_600_000;

export const local: BoxView = {
	id: "local",
	name: "neo-host",
	color: "blue",
	address: "192.168.1.10",
	link: "online",
	since: Date.now() - 5 * HOUR,
	reason: null,
	release: "0.9.4",
	memoryBytes: 32_000_000_000,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: 8,
	terminalEnabled: true,
	canWake: false,
};
export const second: BoxView = {
	...local,
	id: "box-00000b02",
	name: "box-2",
	color: "green",
	address: "192.168.1.11",
	canWake: true,
};

export const impact = (more: Partial<PowerImpact> = {}): PowerImpact => ({
	box: "local",
	name: "neo-host",
	action: "reboot",
	network: "lan",
	remote: false,
	assumed: null,
	notes: [
		{
			tone: "info",
			text: "neod is back in about 2 minutes. This page reconnects by itself.",
		},
	],
	needs: [],
	blockers: [],
	machines: { count: 0, names: [] },
	containers: 0,
	terminals: 0,
	stopFirst: [],
	cut: [],
	unlock: null,
	...more,
});

export const RUN_ID = "00000000-0000-4000-8000-000000000001";
export const run = (more: Partial<PowerRun> = {}): PowerRun => ({
	id: RUN_ID,
	box: "local",
	name: "neo-host",
	action: "reboot",
	phase: "machines",
	state: "running",
	startedAt: Date.now() - 20_000,
	endedAt: null,
	text: "Shutting down the machines: 1 of 2 are off so far.",
	stopped: { count: 2, names: ["demo", "web"] },
	canCancel: true,
	canForce: true,
	canStartAgain: false,
	...more,
});

export const service = (
	more: Partial<OpsServiceView> & Pick<OpsServiceView, "id">,
): OpsServiceView => ({
	label: more.id,
	hint: "What it does",
	state: "healthy",
	detail: null,
	since: Date.now() - 3 * HOUR,
	memoryBytes: 41_000_000,
	restart: { effect: "It is gone for a few seconds.", blocked: null },
	last: null,
	...more,
});

/** Draws `page` at `address`; `page` gets the query of the address, as the page table gives it. */
export function draw(
	path: string,
	page: (search: { box?: string; source?: string }) => ReactNode,
	address = path,
): RenderResult & {
	client: QueryClient;
	router: { state: { location: { href: string } } };
} {
	const root = createRootRoute();
	const route = createRoute({
		getParentRoute: () => root,
		path,
		validateSearch: (raw: Record<string, unknown>) =>
			raw as { box?: string; source?: string },
		component: () => page(route.useSearch()),
	});
	const router = createRouter({
		routeTree: root.addChildren([route]),
		history: createMemoryHistory({ initialEntries: [address] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router as never} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, router, client };
}
