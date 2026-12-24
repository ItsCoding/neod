import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { DesktopProvider } from "@/features/desktop/context";
import { ZONES } from "@/features/desktop/layouts";
import { MAX_WINDOWS } from "@/features/desktop/limits";
import type { DesktopController } from "@/features/desktop/store";
import { openWindow, testController } from "@/features/desktop/test-utils";
import { WindowContext } from "@/lib/window";
import type { TabMoves } from "./TabStrip";
import { TerminalWindowsKeeper } from "./TerminalWindowsKeeper";
import { useTabMoves } from "./tab-moves";
import { session } from "./test-socket";
import {
	addTab,
	MAX_TABS,
	readTerminalWindows,
	updateTerminalWindows,
} from "./windows";

const untouched = () => {
	for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
};

const mocks = vi.hoisted(() => ({
	kill: vi.fn(),
	remove: vi.fn(),
	detach: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			sessions: {
				kill: { mutate: mocks.kill },
				remove: { mutate: mocks.remove },
				detach: { mutate: mocks.detach },
			},
		},
	},
}));

const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";
const SESSIONS = [
	session({ id: A, name: "alpha" }),
	session({ id: B, name: "beta" }),
];

/** What the page's `useTabMoves` returned last. */
let moves: TabMoves | undefined;
function Page() {
	moves = useTabMoves(SESSIONS);
	return null;
}

/** The hook as a page of the main Terminal window uses it. */
async function renderMoves(controller: DesktopController) {
	moves = undefined;
	const root = createRootRoute({ component: Page });
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const win = controller.store.getState().windows.w1;
	if (!win) throw new Error("no window");
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<DesktopProvider controller={controller}>
					<TerminalWindowsKeeper />
					<WindowContext.Provider
						value={{
							window: {
								id: win.id,
								key: win.key,
								focused: true,
								close: vi.fn(),
								setTitle: vi.fn(),
								setBadge: vi.fn(),
								setChromeless: vi.fn(),
								setKeyboardCapture: vi.fn(),
								setCloseGuard: vi.fn(),
								toggleFullscreen: vi.fn(),
							},
							visible: true,
						}}
					>
						<RouterProvider router={router} />
					</WindowContext.Provider>
				</DesktopProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	await waitFor(() => expect(moves).toBeDefined());
	return () => moves as TabMoves;
}

const keys = (controller: DesktopController) =>
	controller.store
		.getState()
		.order.map((id) => controller.store.getState().windows[id]?.key);

function desktop(...tabs: string[]) {
	const onLimit = vi.fn();
	const controller = testController({ onLimit });
	openWindow(controller, "terminal", { app: "terminal" });
	for (const id of tabs)
		updateTerminalWindows((lists) => addTab(lists, "main", id));
	return { controller, onLimit };
}

describe("moving a tab to another window", () => {
	beforeEach(() => {
		localStorage.clear();
		for (const mock of Object.values(mocks)) mock.mockReset();
	});

	it("opens a new window with that tab, and ends nothing", async () => {
		const { controller } = desktop(A, B);
		const moves = await renderMoves(controller);
		act(() => moves().toNewWindow(B, undefined));
		const opened = controller.store.getState().windows.w2;
		const instance = opened?.key.slice("terminal:".length) ?? "";
		expect(opened?.href).toBe(`/terminal/${B}?instance=${instance}`);
		expect(readTerminalWindows()).toEqual({ main: [A], [instance]: [B] });
		expect(await screen.findByText("“beta” opened in Window 2")).toBeTruthy();
		expect(screen.getByText("The session kept running")).toBeTruthy();
		untouched();
	});

	it("tiles the new window right and this one left", async () => {
		const { controller } = desktop(A, B);
		const moves = await renderMoves(controller);
		act(() => moves().toNewWindow(B, "right"));
		const { windows, focused } = controller.store.getState();
		expect([windows.w1?.tile, windows.w2?.tile]).toEqual([
			ZONES.left,
			ZONES.right,
		]);
		expect(focused).toBe("w2");
	});

	it("has nothing to move out of a window with one tab", async () => {
		const { controller } = desktop(A);
		const moves = await renderMoves(controller);
		act(() => moves().toNewWindow(A, undefined));
		expect(keys(controller)).toEqual(["terminal"]);
		expect(await screen.findByText("Nothing to undock")).toBeTruthy();
	});

	it("puts the lists back when the desktop takes no more windows", async () => {
		const { controller, onLimit } = desktop(A, B);
		for (let i = 1; i < 24; i += 1) openWindow(controller, `files:${i}`);
		const moves = await renderMoves(controller);
		act(() => moves().toNewWindow(A, undefined));
		expect(onLimit).toHaveBeenCalled();
		expect(readTerminalWindows()).toEqual({ main: [A, B] });
		untouched();
	});

	it("docks into another window, brings it forward, and closes this one when it is left empty", async () => {
		const { controller } = desktop(A);
		openWindow(controller, "terminal:w1", {
			app: "terminal",
			href: "/terminal/sessions?instance=w1",
		});
		const moves = await renderMoves(controller);
		expect(moves().targets).toEqual([{ name: "w1", number: 2 }]);
		const [target] = moves().targets;
		act(() => moves().toWindow(A, target as TabMoves["targets"][number]));
		expect(keys(controller)).toEqual(["terminal:w1"]);
		expect(controller.store.getState().windows.w2?.href).toBe(
			`/terminal/${A}?instance=w1`,
		);
		expect(readTerminalWindows()).toEqual({ main: [], w1: [A] });
		expect(await screen.findByText("“alpha” is now in Window 1")).toBeTruthy();
		untouched();
	});

	it("moves nothing into a full window", async () => {
		const { controller } = desktop(A, B);
		openWindow(controller, "terminal:w1", { app: "terminal" });
		const full = Array.from({ length: MAX_TABS }, (_, i) =>
			session({ id: `s${String(i).padStart(9, "0")}` }),
		);
		for (const s of full) SESSIONS.push(s);
		for (const s of full)
			updateTerminalWindows((lists) => addTab(lists, "w1", s.id));
		const moves = await renderMoves(controller);
		act(() => moves().toWindow(A, { name: "w1", number: 2 }));
		expect(readTerminalWindows().main).toEqual([A, B]);
		expect(await screen.findByText("Window 2 is full")).toBeTruthy();
		SESSIONS.splice(2);
	});
});

describe("TerminalWindowsKeeper", () => {
	beforeEach(() => localStorage.clear());

	// A second browser tab of neod starts from the same saved layout and the same lists: what it reloads or closes must not
	// empty a window the first tab still shows.
	it("keeps the list of a window that did not come back here, or that is closed here", async () => {
		const { controller } = desktop(A);
		openWindow(controller, "terminal:w1", { app: "terminal" });
		updateTerminalWindows((lists) => addTab(lists, "w1", B));
		updateTerminalWindows((lists) => addTab(lists, "w9", "cccccccccc"));
		await renderMoves(controller);
		const all = { main: [A], w1: [B], w9: ["cccccccccc"] };
		expect(readTerminalWindows()).toEqual(all);
		act(() => controller.store.dispatch({ type: "close", id: "w2" }));
		act(() => controller.store.dispatch({ type: "close", id: "w1" }));
		expect(readTerminalWindows()).toEqual(all);
		untouched();
	});

	it("lets the oldest lists go once there are more than the window limit, never an open window's", async () => {
		const { controller } = desktop(A);
		openWindow(controller, "terminal:w00", { app: "terminal" });
		const spare = Array.from(
			{ length: 30 },
			(_, i) => `w${String(i).padStart(2, "0")}`,
		);
		for (const [i, name] of spare.entries())
			updateTerminalWindows((lists) =>
				addTab(lists, name, `s${String(i).padStart(9, "0")}`),
			);
		await renderMoves(controller);
		const names = Object.keys(readTerminalWindows());
		expect(names).toHaveLength(MAX_WINDOWS);
		expect(names).toContain("main");
		expect(names).toContain("w00");
		expect(names).toContain("w29");
		expect(names).not.toContain("w01");
	});

	/** More lists than the window limit: only then is anything pruned at all. */
	const spareLists = (count: number) => {
		for (let i = 0; i < count; i += 1)
			updateTerminalWindows((lists) =>
				addTab(
					lists,
					`w${String(i).padStart(2, "0")}`,
					`s${String(i).padStart(9, "0")}`,
				),
			);
	};

	it("does nothing on the phone, which has no window manager and prunes no list", () => {
		spareLists(30);
		render(<TerminalWindowsKeeper />);
		expect(Object.keys(readTerminalWindows())).toHaveLength(30);
	});

	it("keeps the newest list another browser tab of neod made while this one runs", async () => {
		const { controller } = desktop(A);
		await renderMoves(controller);
		spareLists(30);
		updateTerminalWindows((lists) => addTab(lists, "wz", B));
		act(() => void openWindow(controller, "files:1"));
		const lists = readTerminalWindows();
		expect(Object.keys(lists)).toHaveLength(MAX_WINDOWS);
		expect(lists.wz).toEqual([B]);
		expect(lists.main).toEqual([A]);
	});
});
