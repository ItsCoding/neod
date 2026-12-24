import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { DesktopProvider } from "@/features/desktop/context";
import { ZONES } from "@/features/desktop/layouts";
import type { DesktopController } from "@/features/desktop/store";
import { openWindow, testController } from "@/features/desktop/test-utils";
import { WindowContext } from "@/lib/window";
import { TabStrip } from "./TabStrip";
import { useTabMoves } from "./tab-moves";
import { DEVICE, session } from "./test-socket";
import { useTerminalLists } from "./useTerminalWindow";
import { addTab, readTerminalWindows, updateTerminalWindows } from "./windows";

// Dragging a tab out of its window and onto another one (spec 14, 3.3), with the desktop's geometry stubbed: two Terminal
// windows side by side in a window layer of 1200 x 700, each with a title bar of 38 px.

const mocks = vi.hoisted(() => ({
	kill: vi.fn(),
	remove: vi.fn(),
	detach: vi.fn(),
	clearEnded: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			sessions: {
				kill: { mutate: mocks.kill },
				remove: { mutate: mocks.remove },
				detach: { mutate: mocks.detach },
				clearEnded: { mutate: mocks.clearEnded },
			},
		},
	},
}));

const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";
const C = "cccccccccc";
const SESSIONS = [
	session({ id: A, name: "alpha" }),
	session({ id: B, name: "beta" }),
	session({ id: C, name: "gamma" }),
];

/** The strip of the main window, as a page of it renders it. */
function Strip() {
	const moves = useTabMoves(SESSIONS);
	const tabs = useTerminalLists().main ?? [];
	return (
		<TabStrip
			currentId={tabs[0] ?? ""}
			tabs={tabs}
			sessions={SESSIONS}
			device={DEVICE}
			onOpen={vi.fn()}
			onClose={vi.fn()}
			onKill={vi.fn()}
			onReorder={vi.fn()}
			onNavigate={vi.fn()}
			moves={moves}
		/>
	);
}

/** The window that was there already: its token is older than any the test makes. */
const OLDER = "w000000001";

/** Two windows 600 px wide; `OLDER` holds gamma. The strip under test is the left one's. */
async function desktop(tabs: string[], extraWindows = 0) {
	const onLimit = vi.fn();
	const controller = testController({ onLimit });
	controller.store.dispatch({
		type: "viewport",
		area: { x: 0, y: 0, w: 1200, h: 700 },
	});
	openWindow(controller, "terminal", { app: "terminal" });
	openWindow(controller, `terminal:${OLDER}`, {
		app: "terminal",
		href: `/terminal/${C}?instance=${OLDER}`,
	});
	for (let i = 0; i < extraWindows; i += 1)
		openWindow(controller, `files:${i}`, { app: "files" });
	// the pressed window is in front
	controller.store.dispatch({ type: "focus", id: "w1" });
	for (const id of tabs)
		updateTerminalWindows((lists) => addTab(lists, "main", id));
	updateTerminalWindows((lists) => addTab(lists, OLDER, C));
	const win = controller.store.getState().windows.w1;
	if (!win) throw new Error("no window");
	const root = createRootRoute({
		component: () => (
			<div className="wm-desktop">
				<main className="wm-windows">
					<section className="wm-win" data-wm-id="w1">
						<div className="wm-bar">
							<Strip />
						</div>
					</section>
					<section className="wm-win" data-wm-id="w2">
						<div className="wm-bar">
							<div className="trm-tabs-s">
								<div className="trm-tab" data-tab={C} />
							</div>
						</div>
					</section>
				</main>
			</div>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<DesktopProvider controller={controller}>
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
	await waitFor(() => expect(screen.getByRole("tablist")).toBeTruthy());
	return { controller, onLimit };
}

function layOut() {
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
		function (this: Element) {
			const win = this.closest("[data-wm-id]");
			if (!win) return new DOMRect(0, 0, 1200, 700);
			const left = win.getAttribute("data-wm-id") === "w2" ? 600 : 0;
			const chip = this.closest(".trm-tab");
			if (chip) {
				const i = [...win.querySelectorAll(".trm-tab")].indexOf(chip);
				return new DOMRect(left + 80 + i * 144, 6, 140, 26);
			}
			if (this.closest(".wm-bar")) return new DOMRect(left, 0, 600, 38);
			return new DOMRect(left, 0, 600, 700);
		},
	);
}

const tab = (name: string) =>
	screen.getByRole("tab", { name: new RegExp(name) });
/** Presses a tab in the middle of its chip and moves to (x, y). */
function drag(name: string, x: number, y: number) {
	const button = tab(name);
	const rect = button.getBoundingClientRect();
	fireEvent.pointerDown(button, {
		button: 0,
		pointerId: 1,
		pointerType: "mouse",
		clientX: rect.x + 70,
		clientY: 19,
	});
	fireEvent.pointerMove(button, { pointerId: 1, clientX: x, clientY: y });
	return () => {
		fireEvent.pointerUp(button, { pointerId: 1 });
		fireEvent.click(button, { detail: 1 });
	};
}

const windows = (controller: DesktopController) =>
	controller.store.getState().windows;
const keys = (controller: DesktopController) =>
	Object.values(windows(controller)).map((w) => w.key);
const untouched = () => {
	for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
};

beforeEach(() => {
	localStorage.clear();
	for (const mock of Object.values(mocks)) mock.mockReset();
	layOut();
});
afterEach(() => vi.restoreAllMocks());

describe("dragging a tab out of its title bar", () => {
	it("over the desktop or a window body it shows the new window and opens it there", async () => {
		const { controller } = await desktop([A, B]);
		const release = drag("beta", 900, 400);
		expect(screen.getByText("Release to open in a new window")).toBeTruthy();
		const outline = document.querySelector<HTMLElement>(".trm-drop-outline");
		// the preview is 560 x 380, held inside the layer, its title bar under the pointer
		expect(outline?.style.left).toBe("640px");
		expect(outline?.style.top).toBe("320px");
		expect(controller.drag.get().dragging).toBe(true);
		release();
		const opened = windows(controller).w3;
		const instance = opened?.key.slice("terminal:".length) ?? "";
		expect(opened?.href).toBe(`/terminal/${B}?instance=${instance}`);
		expect(opened?.bounds).toMatchObject({ w: 860, h: 560, y: 320 });
		expect(readTerminalWindows()).toEqual({
			main: [A],
			[OLDER]: [C],
			[instance]: [B],
		});
		expect(screen.queryByText("Release to open in a new window")).toBeNull();
		expect(document.querySelector(".trm-drop-outline")).toBeNull();
		expect(controller.drag.get().dragging).toBe(false);
		expect(await screen.findByText("“beta” opened in Window 3")).toBeTruthy();
		expect(screen.getByText("The session kept running")).toBeTruthy();
		untouched();
	});

	it("onto another Terminal title bar it shows where it lands, and docks there", async () => {
		const { controller } = await desktop([A, B]);
		// left of the middle of gamma's chip (680..820)
		const release = drag("beta", 700, 19);
		expect(screen.getByText("Add to Window 2")).toBeTruthy();
		expect(document.querySelector<HTMLElement>(".trm-caret")?.style.left).toBe(
			"677px",
		);
		const target = document.querySelector('[data-wm-id="w2"]');
		expect(target?.classList.contains("is-dockhint")).toBe(true);
		release();
		expect(target?.classList.contains("is-dockhint")).toBe(false);
		expect(readTerminalWindows()).toEqual({ main: [A], [OLDER]: [B, C] });
		expect(windows(controller).w2?.href).toBe(
			`/terminal/${B}?instance=${OLDER}`,
		);
		expect(controller.store.getState().focused).toBe("w2");
		expect(await screen.findByText("“beta” is now in Window 2")).toBeTruthy();
		untouched();
	});

	it("docks at the end when let go past the last tab there", async () => {
		await desktop([A, B]);
		drag("beta", 1100, 19)();
		expect(readTerminalWindows()[OLDER]).toEqual([C, B]);
	});

	it("closes a window whose only tab docks elsewhere, without any question", async () => {
		const { controller } = await desktop([A]);
		const guard = vi.fn(() => false);
		controller.registerCloseGuard("w1", guard);
		drag("alpha", 700, 19)();
		expect(keys(controller)).toEqual(["terminal:w000000001"]);
		expect(guard).not.toHaveBeenCalled();
		expect(readTerminalWindows()).toEqual({ main: [], [OLDER]: [A, C] });
		untouched();
	});

	it("at the left or right edge it tiles the new window there", async () => {
		const { controller } = await desktop([A, B]);
		const release = drag("beta", 1195, 400);
		// the words stay on screen, though the pointer is at the edge
		expect(screen.getByText("Release to tile on the right").style.left).toBe(
			"1070px",
		);
		release();
		expect(windows(controller).w3?.tile).toEqual(ZONES.right);
		expect(windows(controller).w1?.tile).toBeNull();
		untouched();
	});

	it("moves the whole window when it has one tab", async () => {
		const { controller } = await desktop([A]);
		const before = windows(controller).w1?.bounds ?? { x: 0, y: 0 };
		// pressed at x = 150 (the middle of the chip), let go 100 right and 200 down
		const release = drag("alpha", 250, 219);
		expect(screen.getByText("Release to move the window")).toBeTruthy();
		expect(document.querySelector(".trm-drop-outline")).toBeNull();
		release();
		expect(keys(controller)).toEqual(["terminal", "terminal:w000000001"]);
		expect(windows(controller).w1?.bounds).toMatchObject({
			x: before.x + 100,
			y: before.y + 200,
		});
		expect(readTerminalWindows()).toEqual({ main: [A], [OLDER]: [C] });
		untouched();
	});

	it("changes nothing on Escape, and says so", async () => {
		const { controller } = await desktop([A, B]);
		const release = drag("beta", 900, 400);
		fireEvent.keyDown(window, { key: "Escape" });
		expect(screen.queryByText("Release to open in a new window")).toBeNull();
		expect(controller.drag.get().dragging).toBe(false);
		release();
		expect(keys(controller)).toEqual(["terminal", "terminal:w000000001"]);
		expect(readTerminalWindows()).toEqual({ main: [A, B], [OLDER]: [C] });
		expect(await screen.findByText("Drag cancelled")).toBeTruthy();
		untouched();
	});

	it("puts the lists back when the desktop takes no more windows", async () => {
		const { controller, onLimit } = await desktop([A, B], 22);
		drag("beta", 900, 400)();
		expect(onLimit).toHaveBeenCalled();
		expect(Object.keys(windows(controller))).toHaveLength(24);
		expect(readTerminalWindows()).toEqual({ main: [A, B], [OLDER]: [C] });
		expect(screen.queryByText(/opened in Window/)).toBeNull();
		untouched();
	});

	it("goes back to reordering when the pointer returns to the title bar", async () => {
		await desktop([A, B]);
		const button = tab("beta");
		drag("beta", 900, 400);
		fireEvent.pointerMove(button, { pointerId: 1, clientX: 100, clientY: 19 });
		expect(screen.queryByText("Release to open in a new window")).toBeNull();
		expect(document.querySelector(".trm-drop-outline")).toBeNull();
	});
});
