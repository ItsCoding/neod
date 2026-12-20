import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEBIAN, detailOf, HAOS } from "@/features/machines/test-fixtures";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { trpcError } from "@/test/errors";
import { ConsoleWindow } from "./ConsoleWindow";

const mocks = vi.hoisted(() => ({ get: vi.fn(), watch: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			get: { query: mocks.get },
			watch: { subscribe: mocks.watch },
		},
	},
}));

// The tab itself is tested in ConsoleTab.test.tsx; here it only has to be the full-window screen.
vi.mock("@/features/machines/detail/ConsoleTab", () => ({
	ConsoleTab: ({ layout }: { layout?: string }) => (
		<p>console tab, layout {layout}</p>
	),
}));

const host = (): AppHost => ({
	kind: "window",
	app: "machines",
	wide: true,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
});

function renderScreen(name: string, appHost: AppHost) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<main>
				<ConsoleWindow name={name} />
			</main>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({
			initialEntries: [`/machines/${name}/screen`],
		}),
	});
	return render(
		<AppHostContext.Provider value={appHost}>
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</AppHostContext.Provider>,
	);
}

beforeEach(() => {
	mocks.get.mockReset().mockResolvedValue(detailOf(DEBIAN));
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
});

describe("ConsoleWindow, the full-window screen of the console", () => {
	it("shows the console as a screen that fills its window and takes the title bar or navigation bar away", async () => {
		const appHost = host();
		const view = renderScreen("dev-debian-01", appHost);
		expect(await screen.findByText("console tab, layout window")).toBeTruthy();
		expect(appHost.setImmersive).toHaveBeenCalledWith(true);
		view.unmount();
		// Leaving gives the bars back.
		expect(appHost.setImmersive).toHaveBeenLastCalledWith(false);
	});

	it("keeps the bars while the machine is off, so there is a way back", async () => {
		mocks.get.mockResolvedValue(detailOf(HAOS));
		const appHost = host();
		renderScreen("haos", appHost);
		await screen.findByText("console tab, layout window");
		expect(appHost.setImmersive).not.toHaveBeenCalledWith(true);
	});

	it("says so when the machine is gone, with a link to the list, and keeps the bars", async () => {
		mocks.get.mockRejectedValue(trpcError("No such machine", "NOT_FOUND"));
		const appHost = host();
		renderScreen("ghost", appHost);
		expect(await screen.findByText("No machine called “ghost”")).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "All machines" }).getAttribute("href"),
		).toBe("/machines");
		expect(appHost.setImmersive).not.toHaveBeenCalledWith(true);
	});
});
