import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { type RenderResult, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";

/** A guest screen with what it needs around it: queries, toasts, the password step and a router. */
export function renderAt(
	path: string,
	page: (path: string) => ReactNode,
): RenderResult & {
	client: QueryClient;
	history: ReturnType<typeof createMemoryHistory>;
	user: ReturnType<typeof userEvent.setup>;
} {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute();
	const history = createMemoryHistory({ initialEntries: [path] });
	const screens = [
		"/settings",
		"/settings/guests",
		"/settings/guests/$id",
		"/settings/sign-in-outside",
	].map((route) =>
		createRoute({
			getParentRoute: () => root,
			path: route,
			component: () => <>{page(history.location.pathname)}</>,
		}),
	);
	const router = createRouter({
		routeTree: root.addChildren(screens),
		history,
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
	return { ...view, client, history, user: userEvent.setup() };
}
