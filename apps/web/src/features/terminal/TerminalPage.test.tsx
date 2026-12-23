import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopProvider } from "@/features/desktop/context";
import { openWindow, testController } from "@/features/desktop/test-utils";
import { WindowContext } from "@/lib/window";
import { TerminalPage } from "./TerminalPage";
import { session } from "./test-socket";
import { addTab, updateTerminalWindows } from "./windows";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			sessions: {
				list: { query: mocks.list },
				watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			},
		},
	},
}));

const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";

/** The landing page (`/terminal`) of the main window while window `w1` is open too. */
function land() {
	const controller = testController();
	openWindow(controller, "terminal", { app: "terminal" });
	openWindow(controller, "terminal:w1", { app: "terminal" });
	const root = createRootRoute({ component: () => <TerminalPage /> });
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/terminal"] }),
	});
	const win = {
		id: "w1",
		key: "terminal",
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
	};
	render(
		<QueryClientProvider client={new QueryClient()}>
			<DesktopProvider controller={controller}>
				<WindowContext.Provider value={{ window: win, visible: true }}>
					<RouterProvider router={router} />
				</WindowContext.Provider>
			</DesktopProvider>
		</QueryClientProvider>,
	);
	return router;
}

describe("the landing page with several windows", () => {
	beforeEach(() => {
		localStorage.clear();
		mocks.list
			.mockReset()
			.mockResolvedValue([session({ id: A }), session({ id: B })]);
	});

	it("opens a session no other window holds", async () => {
		updateTerminalWindows((lists) => addTab(lists, "w1", A));
		const router = land();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/terminal/${B}`),
		);
	});

	it("shows the sessions, not “No sessions yet”, when all are open in other windows", async () => {
		updateTerminalWindows((lists) => addTab(lists, "w1", A));
		updateTerminalWindows((lists) => addTab(lists, "w1", B));
		const router = land();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/sessions"),
		);
	});
});
