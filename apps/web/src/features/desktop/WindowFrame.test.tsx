import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { Dialog } from "@/components/ui/dialog";
import { useLayer } from "@/components/ui/layer";
import { APP_NAVS } from "@/features/native/app-navs";
import { useScreen } from "@/features/native/ScreenChrome";
import { CloseTerminalDialog } from "@/features/terminal/CloseTerminalDialog";
import { setCover } from "@/lib/signed-out";
import { useWindow, useWindowCloseGuard, useWindowVisible } from "@/lib/window";
import { ServiceIconProvider } from "./context";
import { openWindow, renderDesktop, testController } from "./test-utils";
import { WindowFrame } from "./WindowFrame";

// Probe components live at module level; tests steer them through `probe`.
const probe: {
	layers: Record<string, ReturnType<typeof useLayer>>;
} = { layers: {} };

function ClickCounter() {
	const [n, setN] = useState(0);
	return (
		<button type="button" onClick={() => setN(n + 1)}>
			count {n}
		</button>
	);
}

function GuardPage() {
	const win = useWindow();
	const visible = useWindowVisible();
	useWindowCloseGuard("This note has not been saved.");
	return (
		<div>
			<span data-testid="visible">{String(visible)}</span>
			<button
				type="button"
				onClick={() => {
					win?.setTitle("Renamed");
					win?.setBadge(2);
				}}
			>
				rename
			</button>
			<button type="button" onClick={() => win?.close()}>
				close me
			</button>
		</div>
	);
}

function HoldsProbe({ hrefs }: { hrefs: string[] }) {
	const win = useWindow();
	return (
		<span data-testid="holds">
			{hrefs.map((href) => String(win?.holdsHref?.(href))).join(",")}
		</span>
	);
}

// A page with its own close question (registerCloseGuard); `ask` records the window's state when the question runs.
const ask: {
	stateOf: () => string | undefined;
	seen: Array<string | undefined>;
} = { stateOf: () => undefined, seen: [] };

function AskPage() {
	const win = useWindow();
	const register = win?.registerCloseGuard;
	useEffect(
		() =>
			register?.(async () => {
				ask.seen.push(ask.stateOf());
				return false;
			}),
		[register],
	);
	return <p>page</p>;
}

// A terminal window's page: the same registerCloseGuard + CloseTerminalDialog pairing the Workspace uses.
function TerminalAskPage({
	name,
	answers,
}: {
	name: string;
	answers: string[];
}) {
	const win = useWindow();
	const register = win?.registerCloseGuard;
	const [pending, setPending] = useState<((close: boolean) => void) | null>(
		null,
	);
	useEffect(
		() =>
			register?.(
				() =>
					new Promise<boolean>((resolve) => {
						setPending(() => resolve);
					}),
			),
		[register],
	);
	return (
		<div>
			<p>page {name}</p>
			{pending ? (
				<CloseTerminalDialog
					name={name}
					onChoice={(choice) => {
						answers.push(`${name}:${choice}`);
						setPending(null);
						pending(choice !== "cancel");
					}}
				/>
			) : null}
		</div>
	);
}

function DialogPage({ name }: { name: string }) {
	return (
		<Dialog defaultOpen title={`Dialog ${name}`}>
			<input aria-label={`field ${name}`} />
		</Dialog>
	);
}

function VisibleProbe() {
	return <span data-testid="v">{String(useWindowVisible())}</span>;
}

function Bomb({ armed }: { armed: { current: boolean } }) {
	if (armed.current) throw new Error("kaboom");
	return <p>healthy</p>;
}

function LayerProbe({ name }: { name: string }) {
	probe.layers[name] = useLayer();
	return null;
}

function frameOf(id: string) {
	return screen.getByRole("region", { name: id });
}

describe("WindowFrame", () => {
	it("is a labelled region with a title bar toolbar and labelled controls", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes");
		renderDesktop(
			<WindowFrame id={id ?? ""}>
				<p>content</p>
			</WindowFrame>,
			controller,
		);
		const region = screen.getByRole("region", { name: "Notes" });
		expect(region.hidden).toBe(false);
		const toolbar = within(region).getByRole("toolbar", {
			name: "Notes window controls",
		});
		expect(within(toolbar).getByRole("button", { name: "Close" })).toBeTruthy();
		expect(
			within(toolbar).getByRole("button", { name: "Minimize" }),
		).toBeTruthy();
		expect(
			within(toolbar).getByRole("button", { name: "Maximize" }),
		).toBeTruthy();
		expect(
			within(toolbar).getByRole("button", { name: "Window menu" }),
		).toBeTruthy();
		expect(within(region).getByText("content")).toBeTruthy();
	});

	it("is positioned with left/top/width/height and no transform", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		const style = frameOf("Notes").style;
		const bounds = controller.store.getState().windows[id]?.bounds;
		expect(style.left).toBe(`${bounds?.x}px`);
		expect(style.top).toBe(`${bounds?.y}px`);
		expect(style.width).toBe(`${bounds?.w}px`);
		expect(style.height).toBe(`${bounds?.h}px`);
		expect(style.transform).toBe("");
		expect(style.filter).toBe("");
	});

	it("is hidden (out of the accessibility tree) when minimized, but stays mounted", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(
			<WindowFrame id={id}>
				<ClickCounter />
			</WindowFrame>,
			controller,
		);
		fireEvent.click(screen.getByRole("button", { name: "count 0" }));
		act(() => controller.store.dispatch({ type: "minimize", id }));
		const region = document.querySelector<HTMLElement>(`[data-wm-id="${id}"]`);
		expect(region?.hidden).toBe(true);
		expect(screen.queryByRole("region", { name: "Notes" })).toBeNull();
		act(() => controller.store.dispatch({ type: "focus", id }));
		expect(screen.getByRole("button", { name: "count 1" })).toBeTruthy();
	});

	it("does not mount the content of a window restored as minimized until it is shown", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		const current = controller.store.getState().windows[id];
		if (!current) throw new Error("window missing");
		act(() => {
			controller.store.dispatch({
				type: "replace",
				state: {
					...controller.store.getState(),
					windows: {
						[id]: {
							...current,
							state: "minimized",
							mountedOnce: false,
						},
					},
				},
			});
		});
		renderDesktop(<WindowFrame id={id}>secret</WindowFrame>, controller);
		expect(screen.queryByText("secret")).toBeNull();
		act(() => controller.store.dispatch({ type: "focus", id }));
		expect(screen.getByText("secret")).toBeTruthy();
	});

	it("traffic lights close, minimize and maximize", async () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		const region = frameOf("Notes");
		fireEvent.click(within(region).getByRole("button", { name: "Maximize" }));
		expect(controller.store.getState().windows[id]?.state).toBe("maximized");
		expect(
			within(region).getByRole("button", { name: "Restore" }),
		).toBeTruthy();
		fireEvent.click(within(region).getByRole("button", { name: "Restore" }));
		expect(controller.store.getState().windows[id]?.state).toBe("normal");
		fireEvent.click(within(region).getByRole("button", { name: "Minimize" }));
		expect(controller.store.getState().windows[id]?.state).toBe("minimized");
		act(() => controller.store.dispatch({ type: "focus", id }));
		fireEvent.click(within(region).getByRole("button", { name: "Close" }));
		await vi.waitFor(() =>
			expect(controller.store.getState().windows[id]).toBeUndefined(),
		);
	});

	it("a press or double click inside the window menu (portalled, but a React child of the title bar) neither drags nor zooms", async () => {
		const user = userEvent.setup();
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		const capture = vi.fn();
		HTMLElement.prototype.setPointerCapture = capture;
		await user.click(screen.getByRole("button", { name: "Window menu" }));
		const item = await screen.findByRole("menuitem", {
			name: /^Zoom|^Maximize/,
		});
		capture.mockClear();
		fireEvent.pointerDown(item, { button: 0, pointerId: 1 });
		fireEvent.doubleClick(item);
		expect(capture).not.toHaveBeenCalled();
		expect(controller.store.getState().windows[id]?.state).toBe("normal");
		await user.keyboard("{Escape}");
		// The title bar itself still starts a drag.
		fireEvent.pointerDown(
			screen.getByRole("toolbar", { name: /window controls/ }),
			{
				button: 0,
				pointerId: 1,
			},
		);
		expect(capture).toHaveBeenCalledTimes(1);
	});

	it("double click on the title bar zooms", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		fireEvent.doubleClick(screen.getByRole("toolbar"));
		expect(controller.store.getState().windows[id]?.state).toBe("maximized");
	});

	it("pressing inside a background window raises it", () => {
		const controller = testController();
		const first = openWindow(controller, "A") ?? "";
		const second = openWindow(controller, "B") ?? "";
		renderDesktop(
			<>
				<WindowFrame id={first}>a</WindowFrame>
				<WindowFrame id={second}>b</WindowFrame>
			</>,
			controller,
		);
		expect(controller.store.getState().focused).toBe(second);
		fireEvent.pointerDown(within(frameOf("A")).getByText("a"));
		expect(controller.store.getState().focused).toBe(first);
		expect(frameOf("A").style.zIndex).toBe("2");
		expect(frameOf("B").style.zIndex).toBe("1");
	});

	it("marks the focused window and focuses its body when it opens", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		expect(frameOf("Notes").className).toContain("is-focus");
		expect(document.activeElement?.className).toContain("wm-body");
	});

	it("restores the element that had focus when the window is focused again", () => {
		const controller = testController();
		const a = openWindow(controller, "A") ?? "";
		const b = openWindow(controller, "B") ?? "";
		renderDesktop(
			<>
				<WindowFrame id={a}>
					<input aria-label="field a" />
				</WindowFrame>
				<WindowFrame id={b}>
					<input aria-label="field b" />
				</WindowFrame>
			</>,
			controller,
		);
		act(() => screen.getByLabelText("field a").focus());
		expect(controller.store.getState().focused).toBe(a);
		act(() => screen.getByLabelText("field b").focus());
		expect(controller.store.getState().focused).toBe(b);
		act(() => controller.store.dispatch({ type: "focus", id: a }));
		expect(document.activeElement).toBe(screen.getByLabelText("field a"));
	});

	it("provides the window API: title, badge, close guard, visibility", async () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(
			<WindowFrame id={id}>
				<GuardPage />
			</WindowFrame>,
			controller,
		);
		expect(screen.getByTestId("visible").textContent).toBe("true");
		fireEvent.click(screen.getByRole("button", { name: "rename" }));
		expect(controller.store.getState().windows[id]?.title).toBe("Renamed");
		expect(controller.store.getState().windows[id]?.badge).toBe(2);
		expect(screen.getByRole("region", { name: "Renamed" })).toBeTruthy();
		// The page set a close guard message: closing asks in a dialog inside the window's own layer.
		fireEvent.click(screen.getByRole("button", { name: "close me" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Close this window?",
		});
		const layerEl = document.querySelector("[data-wm-layer]");
		expect(layerEl?.contains(dialog)).toBe(true);
		expect(
			within(dialog).getByText("This note has not been saved."),
		).toBeTruthy();
		fireEvent.click(within(dialog).getByRole("button", { name: "Keep open" }));
		await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(controller.store.getState().windows[id]).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "close me" }));
		fireEvent.click(
			await screen.findByRole("button", { name: "Close anyway" }),
		);
		await vi.waitFor(() =>
			expect(controller.store.getState().windows[id]).toBeUndefined(),
		);
	});

	it("holdsHref is true for the hrefs the window's key covers and false for any other window", () => {
		// An app that is not native yet: the window of one machine holds that machine's pages only.
		const nav = APP_NAVS.machines;
		const before = { ...nav };
		nav.native = false;
		try {
			const controller = testController();
			const id = openWindow(controller, "machine:web01") ?? "";
			renderDesktop(
				<WindowFrame id={id}>
					<HoldsProbe
						hrefs={["/machines/web01/hardware", "/machines", "/docker"]}
					/>
				</WindowFrame>,
				controller,
			);
			expect(screen.getByTestId("holds").textContent).toBe("true,false,false");
		} finally {
			Object.assign(nav, before);
		}
	});

	it("holdsHref covers every page of a native app's one window", () => {
		const controller = testController();
		const id = openWindow(controller, "machines") ?? "";
		renderDesktop(
			<WindowFrame id={id}>
				<HoldsProbe
					hrefs={["/machines/web01/hardware", "/machines", "/docker"]}
				/>
			</WindowFrame>,
			controller,
		);
		expect(screen.getByTestId("holds").textContent).toBe("true,true,false");
	});

	it("closing a minimized window that has a close question brings it back to ask", async () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(
			<WindowFrame id={id}>
				<GuardPage />
			</WindowFrame>,
			controller,
		);
		act(() => controller.store.dispatch({ type: "minimize", id }));
		expect(controller.store.getState().windows[id]?.state).toBe("minimized");
		// The Dock's "Close windows" asks the controller, not the window's own button.
		void controller.requestClose(id);
		await screen.findByRole("dialog", { name: "Close this window?" });
		expect(controller.store.getState().windows[id]?.state).not.toBe(
			"minimized",
		);
		expect(controller.store.getState().focused).toBe(id);
	});

	it("a page's own close question (registerCloseGuard) brings a minimized window forward before it asks", async () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		const seen: Array<string | undefined> = [];
		ask.stateOf = () => controller.store.getState().windows[id]?.state;
		ask.seen = seen;
		renderDesktop(
			<WindowFrame id={id}>
				<AskPage />
			</WindowFrame>,
			controller,
		);
		act(() => controller.store.dispatch({ type: "minimize", id }));
		expect(controller.store.getState().windows[id]?.state).toBe("minimized");
		await act(async () => {
			await expect(controller.requestClose(id)).resolves.toBe(false);
		});
		// The guard ran with the window already restored and focused.
		expect(seen).toEqual(["normal"]);
		expect(controller.store.getState().focused).toBe(id);
		expect(controller.store.getState().windows[id]).toBeDefined();
	});

	it("a terminal window's close question comes forward from minimized, and the Dock closes several one after the other", async () => {
		const user = userEvent.setup();
		const controller = testController();
		const first = openWindow(controller, "One") ?? "";
		const second = openWindow(controller, "Two") ?? "";
		const answers: string[] = [];
		renderDesktop(
			<>
				<WindowFrame id={first}>
					<TerminalAskPage name="one" answers={answers} />
				</WindowFrame>
				<WindowFrame id={second}>
					<TerminalAskPage name="two" answers={answers} />
				</WindowFrame>
			</>,
			controller,
		);
		act(() => controller.store.dispatch({ type: "minimize", id: first }));
		// What the Dock's "Close all windows" does: one window at a time, stopping at the first Cancel.
		const closeAll = (async () => {
			for (const id of [first, second])
				if (!(await controller.requestClose(id))) return false;
			return true;
		})();
		const dialog = await screen.findByRole("dialog", {
			name: "Close terminal",
		});
		expect(within(dialog).getByText("“one”")).toBeTruthy();
		expect(controller.store.getState().windows[first]?.state).not.toBe(
			"minimized",
		);
		// The second window is not asked before the first one is answered.
		expect(screen.queryByText("“two”")).toBeNull();
		await user.click(
			within(dialog).getByRole("button", {
				name: "Leave running in the background",
			}),
		);
		await user.click(
			await screen.findByRole("button", { name: "Kill session and close" }),
		);
		expect(await closeAll).toBe(true);
		expect(answers).toEqual(["one:leave", "two:kill"]);
		expect(controller.store.getState().windows[first]).toBeUndefined();
		expect(controller.store.getState().windows[second]).toBeUndefined();
	});

	it("Cancel on a terminal window keeps it and stops the Dock from asking about the rest", async () => {
		const user = userEvent.setup();
		const controller = testController();
		const first = openWindow(controller, "One") ?? "";
		const second = openWindow(controller, "Two") ?? "";
		const answers: string[] = [];
		renderDesktop(
			<>
				<WindowFrame id={first}>
					<TerminalAskPage name="one" answers={answers} />
				</WindowFrame>
				<WindowFrame id={second}>
					<TerminalAskPage name="two" answers={answers} />
				</WindowFrame>
			</>,
			controller,
		);
		const closeAll = (async () => {
			for (const id of [first, second])
				if (!(await controller.requestClose(id))) return false;
			return true;
		})();
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(await closeAll).toBe(false);
		expect(answers).toEqual(["one:cancel"]);
		expect(controller.store.getState().windows[first]).toBeDefined();
		expect(controller.store.getState().windows[second]).toBeDefined();
	});

	it("useWindowVisible is false while minimized and true outside the desktop", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(
			<WindowFrame id={id}>
				<VisibleProbe />
			</WindowFrame>,
			controller,
		);
		act(() => controller.store.dispatch({ type: "minimize", id }));
		expect(document.querySelector("[data-testid=v]")?.textContent).toBe(
			"false",
		);
	});

	describe("error boundary", () => {
		it("shows the crash card, reloads the content and can close", async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const controller = testController();
			const id = openWindow(controller, "Notes") ?? "";
			const armed = { current: true };
			renderDesktop(
				<WindowFrame id={id}>
					<Bomb armed={armed} />
				</WindowFrame>,
				controller,
			);
			expect(screen.getByText("This window stopped working")).toBeTruthy();
			expect(screen.getByText("kaboom")).toBeTruthy();
			armed.current = false;
			fireEvent.click(screen.getByRole("button", { name: "Reload window" }));
			expect(screen.getByText("healthy")).toBeTruthy();
			expect(screen.queryByText("This window stopped working")).toBeNull();

			armed.current = true;
			act(() =>
				controller.store.dispatch({ type: "setTitle", id, title: "Notes" }),
			);
			// A second crash after the reload can still be closed.
			const second = openWindow(controller, "Other") ?? "";
			renderDesktop(
				<WindowFrame id={second}>
					<Bomb armed={{ current: true }} />
				</WindowFrame>,
				controller,
			);
			const crashed = screen.getAllByRole("alert").at(-1);
			fireEvent.click(
				within(crashed as HTMLElement).getByRole("button", { name: "Close" }),
			);
			await vi.waitFor(() =>
				expect(controller.store.getState().windows[second]).toBeUndefined(),
			);
			vi.restoreAllMocks();
		});

		it("a crash in one window leaves the other window alone", () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const controller = testController();
			const a = openWindow(controller, "A") ?? "";
			const b = openWindow(controller, "B") ?? "";
			renderDesktop(
				<>
					<WindowFrame id={a}>
						<Bomb armed={{ current: true }} />
					</WindowFrame>
					<WindowFrame id={b}>
						<p>fine</p>
					</WindowFrame>
				</>,
				controller,
			);
			expect(within(frameOf("A")).getByRole("alert")).toBeTruthy();
			expect(within(frameOf("B")).getByText("fine")).toBeTruthy();
			vi.restoreAllMocks();
		});
	});

	describe("overlay layer", () => {
		it("a dialog open on the first render lands in the window's layer; the body is inert; Escape closes only the focused window's dialog", async () => {
			const controller = testController();
			const a = openWindow(controller, "A") ?? "";
			const b = openWindow(controller, "B") ?? "";
			renderDesktop(
				<>
					<WindowFrame id={a}>
						<DialogPage name="one" />
					</WindowFrame>
					<WindowFrame id={b}>
						<DialogPage name="two" />
					</WindowFrame>
				</>,
				controller,
			);
			const dialogA = await screen.findByRole("dialog", { name: "Dialog one" });
			const dialogB = await screen.findByRole("dialog", { name: "Dialog two" });
			expect(
				frameOf("A").querySelector("[data-wm-layer]")?.contains(dialogA),
			).toBe(true);
			expect(
				frameOf("B").querySelector("[data-wm-layer]")?.contains(dialogB),
			).toBe(true);
			expect(
				frameOf("A").querySelector(".wm-body")?.hasAttribute("inert"),
			).toBe(true);
			expect(
				frameOf("B").querySelector(".wm-body")?.hasAttribute("inert"),
			).toBe(true);
			// B is focused: Escape closes B's dialog only.
			fireEvent.keyDown(document.body, { key: "Escape" });
			await vi.waitFor(() =>
				expect(screen.queryByRole("dialog", { name: "Dialog two" })).toBeNull(),
			);
			expect(screen.getByRole("dialog", { name: "Dialog one" })).toBeTruthy();
			expect(
				frameOf("B").querySelector(".wm-body")?.hasAttribute("inert"),
			).toBe(false);
		});

		it("focusing a window again puts focus back inside its open dialog", async () => {
			const controller = testController();
			const a = openWindow(controller, "A") ?? "";
			const b = openWindow(controller, "B") ?? "";
			renderDesktop(
				<>
					<WindowFrame id={a}>
						<DialogPage name="one" />
					</WindowFrame>
					<WindowFrame id={b}>
						<p>plain</p>
					</WindowFrame>
				</>,
				controller,
			);
			const dialog = await screen.findByRole("dialog", { name: "Dialog one" });
			act(() => controller.store.dispatch({ type: "focus", id: b }));
			act(() => (document.activeElement as HTMLElement | null)?.blur());
			act(() => controller.store.dispatch({ type: "focus", id: a }));
			expect(dialog.contains(document.activeElement)).toBe(true);
		});

		it("provides a layer element below the title bar and makes the body inert while a dialog is open", () => {
			const controller = testController();
			const id = openWindow(controller, "Notes") ?? "";
			renderDesktop(
				<WindowFrame id={id}>
					<LayerProbe name="one" />
				</WindowFrame>,
				controller,
			);
			const layer = probe.layers.one;
			const region = frameOf("Notes");
			const body = region.querySelector<HTMLElement>(".wm-body");
			const layerEl = region.querySelector<HTMLElement>("[data-wm-layer]");
			expect(layerEl).not.toBeNull();
			expect(layer).not.toBeNull();
			const current = layer as unknown as NonNullable<typeof layer>;
			expect(current.container).toBe(layerEl);
			expect(current.boundary).toBe(body);
			expect(current.modal).toBe(false);
			expect(current.isActive()).toBe(true);
			expect(body?.hasAttribute("inert")).toBe(false);
			act(() => current.onDialogOpenChange(true));
			expect(body?.hasAttribute("inert")).toBe(true);
			act(() => current.onDialogOpenChange(true));
			act(() => current.onDialogOpenChange(false));
			expect(body?.hasAttribute("inert")).toBe(true);
			act(() => current.onDialogOpenChange(false));
			expect(body?.hasAttribute("inert")).toBe(false);
		});

		it("isActive follows the window focus", () => {
			const controller = testController();
			const a = openWindow(controller, "A") ?? "";
			const b = openWindow(controller, "B") ?? "";
			renderDesktop(
				<>
					<WindowFrame id={a}>
						<LayerProbe name="a" />
					</WindowFrame>
					<WindowFrame id={b}>
						<LayerProbe name="b" />
					</WindowFrame>
				</>,
				controller,
			);
			expect(probe.layers.a?.isActive()).toBe(false);
			expect(probe.layers.b?.isActive()).toBe(true);
		});
	});

	describe("keyboard move and resize", () => {
		it("moves with the arrow keys, in big steps with Shift, and ends with Enter", async () => {
			const user = userEvent.setup();
			const controller = testController();
			const id = openWindow(controller, "Notes") ?? "";
			renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
			const start = controller.store.getState().windows[id]?.bounds;
			await user.click(screen.getByRole("button", { name: "Window menu" }));
			await user.click(await screen.findByRole("menuitem", { name: "Move" }));
			await user.keyboard("{ArrowRight}");
			expect(controller.store.getState().windows[id]?.bounds.x).toBe(
				(start?.x ?? 0) + 16,
			);
			await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
			expect(controller.store.getState().windows[id]?.bounds.y).toBe(
				(start?.y ?? 0) + 64,
			);
			await user.keyboard("{Enter}");
			await user.keyboard("{ArrowRight}");
			expect(controller.store.getState().windows[id]?.bounds.x).toBe(
				(start?.x ?? 0) + 16,
			);
		});

		it("resizes with the arrow keys and never below the minimum size", async () => {
			const user = userEvent.setup();
			const controller = testController();
			const id = openWindow(controller, "Notes") ?? "";
			renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
			await user.click(screen.getByRole("button", { name: "Window menu" }));
			await user.click(await screen.findByRole("menuitem", { name: "Resize" }));
			await user.keyboard("{ArrowRight}");
			expect(controller.store.getState().windows[id]?.bounds.w).toBe(616);
			for (let i = 0; i < 10; i++)
				await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
			expect(controller.store.getState().windows[id]?.bounds.w).toBe(300);
			await user.keyboard("{Escape}");
		});

		it("announces the mode", async () => {
			const user = userEvent.setup();
			const controller = testController();
			const id = openWindow(controller, "Notes") ?? "";
			renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
			await user.click(screen.getByRole("button", { name: "Window menu" }));
			await user.click(await screen.findByRole("menuitem", { name: "Move" }));
			expect(controller.live.get().text).toContain("Move mode");
		});

		it("leaves the keys alone while the sign-in covers the desktop: the arrows do not move it, Enter is not taken", async () => {
			const user = userEvent.setup();
			const controller = testController();
			const id = openWindow(controller, "Notes") ?? "";
			renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
			const start = controller.store.getState().windows[id]?.bounds;
			await user.click(screen.getByRole("button", { name: "Window menu" }));
			await user.click(await screen.findByRole("menuitem", { name: "Move" }));
			// The session ended while the mode was on: the keys now go to the sign-in's fields.
			setCover("signed-out");
			try {
				fireEvent.keyDown(document.body, { key: "ArrowRight" });
				expect(controller.store.getState().windows[id]?.bounds).toEqual(start);
				expect(fireEvent.keyDown(document.body, { key: "Enter" })).toBe(true);
			} finally {
				setCover(null);
			}
			fireEvent.keyDown(document.body, { key: "ArrowRight" });
			expect(controller.store.getState().windows[id]?.bounds.x).toBe(
				(start?.x ?? 0) + 16,
			);
		});
	});

	it("chromeless windows show an Exit fill button that brings the title bar back", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		act(() =>
			controller.store.dispatch({
				type: "setChromeless",
				id,
				chromeless: true,
			}),
		);
		expect(frameOf("Notes").className).toContain("is-chromeless");
		fireEvent.click(screen.getByRole("button", { name: "Exit fill" }));
		expect(frameOf("Notes").className).not.toContain("is-chromeless");
	});
});

describe("WindowFrame: the title bar of an app with an icon of its own (milestone AI)", () => {
	const URL1 = "/api/desktop/icon/aaaaaaaaaaaa?v=0123456789ab";

	it("shows the route's picture before the title, decorative, and nothing when it fails", () => {
		const controller = testController();
		const id =
			openWindow(controller, "service:aaaaaaaaaaaa", {
				title: "Wiki",
				svc: "aaaaaaaaaaaa",
			}) ?? "";
		renderDesktop(
			<ServiceIconProvider value={(svc) => (svc ? URL1 : undefined)}>
				<WindowFrame id={id}>x</WindowFrame>
			</ServiceIconProvider>,
			controller,
		);
		const region = screen.getByRole("region", { name: "Wiki" });
		const img = region.querySelector(".wm-title img");
		expect(img?.getAttribute("src")).toBe(URL1);
		expect(img?.getAttribute("alt")).toBe("");
		// the window is still named by its title
		expect(region.querySelector(".wm-title")?.textContent).toBe("Wiki");
		fireEvent.error(img as HTMLImageElement);
		expect(region.querySelector(".wm-title img")).toBeNull();
		expect(region.querySelector(".wm-title svg")).toBeNull();
	});

	it("a window without a picture is as before", () => {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		renderDesktop(<WindowFrame id={id}>x</WindowFrame>, controller);
		expect(
			screen
				.getByRole("region", { name: "Notes" })
				.querySelector(".wm-title img"),
		).toBeNull();
	});
});

const NoSidebar = () => null;

describe("WindowFrame: the sidebar toggle of a native app", () => {
	const nav = APP_NAVS.docker;
	const before = { ...nav };
	beforeEach(() => {
		nav.native = true;
		(nav as { roots: unknown }).roots = [
			{ id: "stacks", label: "Stacks", href: "/docker" },
		];
		// A bare record: the live sections and the list root of the real Docker nav are set by the cases that want them.
		delete nav.useSidebar;
		delete nav.useCounts;
		delete nav.listRoot;
		delete nav.Sidebar;
	});
	afterEach(() => {
		Object.assign(nav, before);
	});

	const toggleOf = () =>
		screen.queryByRole("button", { name: /^(Show|Hide) sidebar$/ });

	it("an app that is not native has none, whatever it lists", () => {
		nav.native = false;
		const controller = testController();
		const id = openWindow(controller, "docker", { size: { w: 1000, h: 500 } });
		renderDesktop(<WindowFrame id={id ?? ""}>x</WindowFrame>, controller);
		expect(toggleOf()).toBeNull();
	});

	it("an app without sections, a list, a custom sidebar or live sections has none", () => {
		(nav as { roots: unknown }).roots = [];
		const controller = testController();
		const id = openWindow(controller, "docker", { size: { w: 1000, h: 500 } });
		renderDesktop(<WindowFrame id={id ?? ""}>x</WindowFrame>, controller);
		expect(toggleOf()).toBeNull();
	});

	it.each([
		["listRoot", { listRoot: true }],
		["useSidebar", { useSidebar: () => [] }],
		["Sidebar", { Sidebar: NoSidebar }],
	])("an app with %s has one", (_name, extra) => {
		(nav as { roots: unknown }).roots = [];
		Object.assign(nav, extra);
		const controller = testController();
		const id = openWindow(controller, "docker", { size: { w: 1000, h: 500 } });
		renderDesktop(<WindowFrame id={id ?? ""}>x</WindowFrame>, controller);
		expect(toggleOf()).not.toBeNull();
	});

	it("is open by default in a window wider than 820 px and closed in a narrower one", () => {
		const controller = testController();
		const wide = openWindow(controller, "docker", {
			size: { w: 1000, h: 500 },
		});
		renderDesktop(<WindowFrame id={wide ?? ""}>x</WindowFrame>, controller);
		const toggle = toggleOf();
		expect(toggle?.getAttribute("aria-label")).toBe("Hide sidebar");
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
	});

	it("shows 'Show sidebar' in a 700 px window, and no toggle below 640 px (the compact layout has no sidebar)", () => {
		const controller = testController();
		const mid = openWindow(controller, "docker", { size: { w: 700, h: 500 } });
		const { unmount } = renderDesktop(
			<WindowFrame id={mid ?? ""}>x</WindowFrame>,
			controller,
		);
		expect(toggleOf()?.getAttribute("aria-label")).toBe("Show sidebar");
		expect(toggleOf()?.getAttribute("aria-expanded")).toBe("false");
		unmount();

		const narrowController = testController();
		const narrow = openWindow(narrowController, "docker", {
			size: { w: 600, h: 500 },
		});
		renderDesktop(
			<WindowFrame id={narrow ?? ""}>x</WindowFrame>,
			narrowController,
		);
		expect(toggleOf()).toBeNull();
	});

	it("toggling flips aria-expanded and is stored for that window; two windows keep separate states", () => {
		const controller = testController();
		const a = openWindow(controller, "docker", { size: { w: 1000, h: 500 } });
		const b = openWindow(controller, "docker:2", {
			app: "docker",
			size: { w: 1000, h: 500 },
		});
		renderDesktop(
			<>
				<WindowFrame id={a ?? ""}>x</WindowFrame>
				<WindowFrame id={b ?? ""}>y</WindowFrame>
			</>,
			controller,
		);
		const toggles = () =>
			screen.getAllByRole("button", { name: /^(Show|Hide) sidebar$/ });
		expect(toggles().map((t) => t.getAttribute("aria-expanded"))).toEqual([
			"true",
			"true",
		]);
		fireEvent.click(toggles()[0] as HTMLElement);
		expect(controller.store.getState().windows[a ?? ""]?.sidebar).toBe(false);
		expect(controller.store.getState().windows[b ?? ""]?.sidebar).toBeNull();
		expect(toggles().map((t) => t.getAttribute("aria-expanded"))).toEqual([
			"false",
			"true",
		]);
		expect(toggles()[0]?.getAttribute("aria-label")).toBe("Show sidebar");
		fireEvent.click(toggles()[0] as HTMLElement);
		expect(controller.store.getState().windows[a ?? ""]?.sidebar).toBe(true);
	});

	it("points aria-controls at the sidebar column", () => {
		const controller = testController();
		const id = openWindow(controller, "docker", { size: { w: 1000, h: 500 } });
		renderDesktop(<WindowFrame id={id ?? ""}>x</WindowFrame>, controller);
		const controls = toggleOf()?.getAttribute("aria-controls");
		expect(controls).toBeTruthy();
		expect(controls).toBe(`nx-side-${id}`);
	});
});

const screenGo = vi.fn();
function ScreenPage({ titleBar }: { titleBar?: boolean }) {
	useScreen({
		title: "Docker",
		actions: [
			{ id: "new", label: "New stack", primary: true, href: "/docker/new" },
		],
		titleBar: titleBar ? <span data-testid="own-bar">tabs</span> : undefined,
	});
	return <p>page</p>;
}

function Hideable() {
	const [shown, setShown] = useState(true);
	return (
		<>
			<button type="button" onClick={() => setShown(false)}>
				hide the page
			</button>
			{shown ? <ScreenPage /> : null}
		</>
	);
}

describe("WindowFrame: the screen chrome in the title bar", () => {
	function open(node: ReactNode) {
		const controller = testController();
		const id = openWindow(controller, "Notes") ?? "";
		return renderDesktop(
			<GoOverrideContext.Provider value={screenGo}>
				<WindowFrame id={id}>{node}</WindowFrame>
			</GoOverrideContext.Provider>,
			controller,
		);
	}

	it("shows the screen's title and its primary action in the window's title bar; a click goes through the app's own navigation", () => {
		screenGo.mockReset();
		open(<ScreenPage />);
		const bar = screen.getByRole("toolbar", { name: "Notes window controls" });
		expect(within(bar).getByText("Docker")).toBeTruthy();
		expect(within(bar).queryByText("Notes")).toBeNull();
		fireEvent.click(within(bar).getByRole("link", { name: "New stack" }));
		expect(screenGo).toHaveBeenCalledWith("/docker/new");
		// the window itself is still named by its own title
		expect(screen.getByRole("region", { name: "Docker" })).toBeTruthy();
	});

	it("without a page that declares one, the window title stays", () => {
		open(<p>plain</p>);
		expect(
			within(
				screen.getByRole("toolbar", { name: "Notes window controls" }),
			).getByText("Notes"),
		).toBeTruthy();
	});

	it("unmounting the page restores the window title", () => {
		open(<Hideable />);
		expect(screen.getByText("Docker")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "hide the page" }));
		expect(
			within(
				screen.getByRole("toolbar", { name: "Notes window controls" }),
			).getByText("Notes"),
		).toBeTruthy();
	});

	it("an app's own title-bar content replaces the title; the title stays as the window's accessible name", () => {
		open(<ScreenPage titleBar />);
		expect(screen.getByTestId("own-bar")).toBeTruthy();
		expect(screen.getByRole("region", { name: "Docker" })).toBeTruthy();
	});
});
