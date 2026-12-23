import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { requestShortcuts } from "@/lib/shell-events";
import { BUILTIN_APPS } from "./builtin-apps";
import { DesktopShell } from "./DesktopShell";
import { LAYOUT_KEY } from "./persistence";
import { PLACEHOLDER_APPS, PLACEHOLDER_PINS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

const connection = vi.hoisted(() => ({ unencrypted: false }));
vi.mock("@/lib/connection", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/connection")>()),
	isUnencryptedRemote: () => connection.unencrypted,
}));

// jsdom has no layout: the layer measures 0x0, so the shell keeps the area the controller was created with.
function renderShell(props: Partial<Parameters<typeof DesktopShell>[0]> = {}) {
	const controller = testController({ pins: ["notes", "counter", "list"] });
	const view = renderDesktop(
		<DesktopShell apps={PLACEHOLDER_APPS} {...props} controller={controller} />,
		controller,
	);
	return view;
}

const windows = (c: ReturnType<typeof testController>) =>
	Object.values(c.store.getState().windows);
const key = (code: string, init: KeyboardEventInit = {}) =>
	fireEvent.keyDown(document.body, { code, key: code, ...init });

describe("DesktopShell", () => {
	it("opens placeholder apps from the Dock and loads their content lazily", async () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		expect(windows(controller)).toHaveLength(1);
		const region = screen.getByRole("region", { name: "Counter" });
		expect(
			await within(region).findByRole("button", { name: "Add one" }),
		).toBeTruthy();
	});

	it("keeps the state of a minimized window", async () => {
		const user = userEvent.setup();
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		const add = await screen.findByRole("button", { name: "Add one" });
		await user.click(add);
		await user.click(add);
		fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
		fireEvent.click(screen.getByRole("button", { name: "Restore Counter" }));
		expect(screen.getByLabelText("Count").textContent).toBe("2");
	});

	it("window manager chords act on the focused window", async () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		fireEvent.click(screen.getByRole("button", { name: "Long list" }));
		const counter = () => windows(controller).find((w) => w.app === "counter");
		const list = () => windows(controller).find((w) => w.app === "list");
		const chord = { altKey: true, shiftKey: true };

		key("ArrowLeft", chord);
		expect(list()?.state).toBe("tiled");
		expect(list()?.tile).toEqual({ x: 0, y: 0, w: 0.5, h: 1 });
		key("ArrowUp", chord);
		expect(list()?.state).toBe("maximized");
		key("ArrowUp", chord);
		expect(list()?.state).toBe("normal");
		key("KeyM", chord);
		expect(list()?.state).toBe("minimized");
		expect(controller.store.getState().focused).toBe(counter()?.id);
		key("KeyW", chord);
		await waitFor(() => expect(counter()).toBeUndefined());
	});

	it("Alt+backquote cycles the windows and Alt+Shift+1 focuses the first Dock entry", () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		fireEvent.click(screen.getByRole("button", { name: "Long list" }));
		const focusedApp = () =>
			controller.store.getState().windows[
				controller.store.getState().focused ?? ""
			]?.app;
		expect(focusedApp()).toBe("list");
		key("Backquote", { altKey: true });
		expect(focusedApp()).toBe("counter");
		key("Backquote", { altKey: true });
		expect(focusedApp()).toBe("list");
		key("Digit2", { altKey: true, shiftKey: true });
		expect(focusedApp()).toBe("counter");
		// Entry 1 (Notes) has no window: the chord opens it.
		key("Digit1", { altKey: true, shiftKey: true });
		expect(focusedApp()).toBe("notes");
	});

	it("takes only its chords: other keys are not swallowed", () => {
		renderShell();
		const plain = new KeyboardEvent("keydown", {
			key: "a",
			code: "KeyA",
			cancelable: true,
			bubbles: true,
		});
		document.body.dispatchEvent(plain);
		expect(plain.defaultPrevented).toBe(false);
		const chord = new KeyboardEvent("keydown", {
			key: "W",
			code: "KeyW",
			altKey: true,
			shiftKey: true,
			cancelable: true,
			bubbles: true,
		});
		document.body.dispatchEvent(chord);
		expect(chord.defaultPrevented).toBe(true);
	});

	it("a chord reaches the listener before an element that would swallow it", () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		// Simulates a terminal or console canvas: it stops propagation in the bubble phase.
		const canvas = document.createElement("canvas");
		canvas.tabIndex = 0;
		canvas.addEventListener("keydown", (e) => e.stopPropagation());
		document.body.append(canvas);
		fireEvent.keyDown(canvas, {
			code: "KeyM",
			key: "m",
			altKey: true,
			shiftKey: true,
		});
		expect(windows(controller)[0]?.state).toBe("minimized");
		canvas.remove();
	});

	it("/ and ? typed on a focused VM screen reach the guest: no launcher, not prevented", () => {
		renderShell();
		const stage = document.createElement("section");
		stage.setAttribute("data-wm-raw-keys", "");
		const canvas = document.createElement("canvas");
		canvas.tabIndex = -1;
		stage.append(canvas);
		document.body.append(stage);
		for (const k of [
			{ key: "/", code: "Slash" },
			{ key: "?", code: "Slash", shiftKey: true },
		]) {
			const event = new KeyboardEvent("keydown", {
				...k,
				bubbles: true,
				cancelable: true,
			});
			canvas.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		}
		expect(screen.queryByRole("combobox", { name: /Search apps/ })).toBeNull();
		stage.remove();
	});

	it("the launcher opens with Ctrl+K and opens an app", async () => {
		const user = userEvent.setup();
		const { controller } = renderShell();
		fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
		const input = await screen.findByRole("combobox", { name: /Search apps/ });
		await user.type(input, "long");
		await user.keyboard("{Enter}");
		expect(windows(controller).map((w) => w.app)).toEqual(["list"]);
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it("the launcher lists an open window once, as its app, and focuses it (no second 'Open window' row, P-48)", async () => {
		const user = userEvent.setup();
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		fireEvent.click(screen.getByRole("button", { name: "Long list" }));
		const counter = windows(controller).find((w) => w.app === "counter");
		fireEvent.keyDown(document.body, { key: "/", code: "Slash" });
		await user.type(await screen.findByRole("combobox"), "counter");
		const options = await screen.findAllByRole("option", { name: /Counter/ });
		expect(options).toHaveLength(1);
		expect(screen.queryByRole("option", { name: /Open window/ })).toBeNull();
		await user.click(options[0] as HTMLElement);
		expect(controller.store.getState().focused).toBe(counter?.id);
	});

	it("the launcher lists a window that says more than its app, such as one of several windows of an app", async () => {
		const user = userEvent.setup();
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		const counter = windows(controller).find((w) => w.app === "counter");
		act(() => {
			controller.store.dispatch({
				type: "setTitle",
				id: counter?.id ?? "",
				title: "Counter for the lamp",
			});
		});
		fireEvent.keyDown(document.body, { key: "/", code: "Slash" });
		await user.type(await screen.findByRole("combobox"), "lamp");
		const option = await screen.findByRole("option", {
			name: /Counter for the lamp.*Open window/,
		});
		await user.click(option);
		expect(controller.store.getState().focused).toBe(counter?.id);
	});

	it("slash does not open the launcher while typing in a field", async () => {
		const user = userEvent.setup();
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Notes" }));
		const note = await screen.findByLabelText("Note");
		await user.type(note, "a/b");
		expect(screen.queryByRole("combobox")).toBeNull();
		expect((note as HTMLTextAreaElement).value).toBe("a/b");
	});

	it("keyboard capture hands every chord to the window until Ctrl+Alt is released", () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		const id = windows(controller)[0]?.id ?? "";
		act(() => controller.capture.set(id));
		const chord = new KeyboardEvent("keydown", {
			key: "m",
			code: "KeyM",
			altKey: true,
			shiftKey: true,
			cancelable: true,
			bubbles: true,
		});
		document.body.dispatchEvent(chord);
		expect(chord.defaultPrevented).toBe(false);
		expect(windows(controller)[0]?.state).toBe("normal");

		fireEvent.keyDown(document.body, {
			key: "Control",
			code: "ControlLeft",
			ctrlKey: true,
		});
		fireEvent.keyDown(document.body, {
			key: "Alt",
			code: "AltLeft",
			ctrlKey: true,
			altKey: true,
		});
		fireEvent.keyUp(document.body, {
			key: "Alt",
			code: "AltLeft",
			ctrlKey: true,
		});
		expect(controller.capture.get()).toBeNull();
		fireEvent.keyUp(document.body, { key: "Control", code: "ControlLeft" });

		key("KeyM", { altKey: true, shiftKey: true });
		expect(windows(controller)[0]?.state).toBe("minimized");
	});

	it("a pointer press outside the capturing window releases the keyboard", () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		const id = windows(controller)[0]?.id ?? "";
		act(() => controller.capture.set(id));
		fireEvent.pointerDown(
			within(screen.getByRole("region", { name: "Counter" })).getByRole(
				"toolbar",
			),
		);
		expect(controller.capture.get()).toBe(id);
		fireEvent.pointerDown(screen.getByRole("toolbar", { name: "Dock" }));
		expect(controller.capture.get()).toBeNull();
	});

	it("clicking the empty desktop drops the focus", () => {
		const { controller } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		expect(controller.store.getState().focused).not.toBeNull();
		fireEvent.pointerDown(screen.getByTestId("window-layer"));
		expect(controller.store.getState().focused).toBeNull();
	});

	it("announces windows opening, minimizing and closing in a polite live region", async () => {
		renderShell();
		const live = screen
			.getAllByRole("status")
			.find((el) => el.getAttribute("aria-live") === "polite");
		expect(live).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		expect(live?.textContent).toBe("Counter opened");
		fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
		expect(live?.textContent).toBe("Counter minimized");
		fireEvent.click(screen.getByRole("button", { name: "Restore Counter" }));
		expect(live?.textContent).toBe("Counter restored");
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		await waitFor(() => expect(live?.textContent).toBe("Counter closed"));
	});

	it("tells the user when the window limit stops an open", () => {
		const onLimit = vi.fn();
		const controller = testController({ pins: ["counter"], onLimit });
		renderDesktop(
			<DesktopShell apps={PLACEHOLDER_APPS} controller={controller} />,
			controller,
		);
		for (let i = 0; i < 24; i++) {
			controller.open({
				app: "notes",
				key: `notes:${i}`,
				title: `n${i}`,
				single: false,
			});
		}
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		expect(onLimit).toHaveBeenCalledTimes(1);
		expect(windows(controller)).toHaveLength(24);
	});

	it("shows the content of an app that is gone as a note", () => {
		const controller = testController();
		controller.open({ app: "ghost", key: "ghost", title: "Ghost" });
		renderDesktop(
			<DesktopShell apps={PLACEHOLDER_APPS} controller={controller} />,
			controller,
		);
		expect(screen.getByText("This app is not available.")).toBeTruthy();
	});

	it("log out asks for confirmation first", async () => {
		const user = userEvent.setup();
		const onLogout = vi.fn();
		renderShell({ onLogout });
		await user.click(screen.getByRole("button", { name: "Account menu" }));
		await user.click(await screen.findByRole("menuitem", { name: /Log out/ }));
		expect(onLogout).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog", {
			name: "Log out of neod?",
		});
		await user.click(within(dialog).getByRole("button", { name: "Log out" }));
		expect(onLogout).toHaveBeenCalledTimes(1);
	});

	it("opens the shortcut list from the Help menu", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.click(screen.getByRole("button", { name: "Help" }));
		await user.click(
			await screen.findByRole("menuitem", { name: /Keyboard shortcuts/ }),
		);
		expect(
			await screen.findByRole("dialog", { name: "Keyboard shortcuts" }),
		).toBeTruthy();
	});

	it("opens the shortcut list when a screen asks the shell for it (requestShortcuts)", async () => {
		renderShell();
		expect(
			screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
		).toBeNull();
		act(() => requestShortcuts());
		expect(
			await screen.findByRole("dialog", { name: "Keyboard shortcuts" }),
		).toBeTruthy();
	});

	it("the real load path drops saved windows of apps that are off or whose page belongs to another app, and re-derives keys", async () => {
		const stored = (over: Record<string, unknown>) => ({
			href: null,
			svc: null,
			bounds: { x: 100, y: 80, w: 420, h: 320 },
			state: "minimized",
			before: "normal",
			tile: null,
			restore: null,
			...over,
		});
		localStorage.setItem(
			LAYOUT_KEY,
			JSON.stringify({
				v: 1,
				windows: [
					// kept, with the key its page has now
					stored({
						app: "machines",
						key: "old-scheme",
						title: "web01",
						href: "/machines/web01",
					}),
					// the app is switched off on this host
					stored({ app: "docker", key: "docker", title: "Docker" }),
					// a page that is not this app's
					stored({
						app: "machines",
						key: "x",
						title: "Stack",
						href: "/docker/blog",
					}),
					// protocol-relative
					stored({
						app: "machines",
						key: "y",
						title: "Odd",
						href: "//machines/web02",
					}),
				],
			}),
		);
		const machines = BUILTIN_APPS.filter((a) => a.id === "machines");
		const { unmount } = renderDesktop(
			<DesktopShell apps={machines} pins={["machines"]} />,
		);
		expect(
			screen.getByRole("button", { name: "Restore Machines — web01" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: /Restore (Docker|Stack|Odd)/ }),
		).toBeNull();
		// A change makes the writer save what the shell holds (a layout it loaded unchanged is left as it is).
		fireEvent.click(
			screen.getByRole("button", { name: "Restore Machines — web01" }),
		);
		window.dispatchEvent(new Event("pagehide"));
		await waitFor(() => {
			const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as {
				windows: { key: string }[];
			};
			expect(saved.windows.map((w) => w.key)).toEqual(["machines"]);
		});
		unmount();
	});

	it("restores the saved layout and saves changes on pagehide", async () => {
		localStorage.setItem(
			LAYOUT_KEY,
			JSON.stringify({
				v: 1,
				windows: [
					{
						app: "counter",
						key: "counter",
						href: null,
						svc: null,
						title: "Counter",
						bounds: { x: 100, y: 80, w: 420, h: 320 },
						state: "normal",
						tile: null,
						restore: null,
					},
					{
						app: "list",
						key: "list",
						href: null,
						svc: null,
						title: "Long list",
						bounds: { x: 200, y: 120, w: 520, h: 460 },
						state: "minimized",
						tile: null,
						restore: null,
					},
				],
				pins: ["list"],
			}),
		);
		const { unmount } = renderDesktop(
			<DesktopShell apps={PLACEHOLDER_APPS} pins={PLACEHOLDER_PINS} />,
		);
		expect(screen.getByRole("region", { name: "Counter" })).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Restore Long list" }),
		).toBeTruthy();
		// Pins are the owner's synced arrangement (the prefs), not part of the per-browser layout.
		const names = within(screen.getByRole("toolbar", { name: "Dock" }))
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toContain("Long list");
		expect(names).toContain("Notes");
		// The minimized window is not mounted until it is shown.
		expect(screen.queryByText("Row 1")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Restore Long list" }));
		expect(await screen.findByText("Row 1")).toBeTruthy();

		fireEvent.click(
			within(screen.getByRole("region", { name: "Long list" })).getByRole(
				"button",
				{
					name: "Close",
				},
			),
		);
		window.dispatchEvent(new Event("pagehide"));
		await waitFor(() => {
			const stored = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as {
				windows: { app: string }[];
			};
			expect(stored.windows.map((w) => w.app)).toEqual(["counter"]);
		});
		unmount();
	});
});

describe("an unencrypted connection", () => {
	const WARNING =
		"This connection is not encrypted. Use the HTTPS address or Tailscale.";

	it("is warned about right under the menu bar", () => {
		connection.unencrypted = true;
		renderShell();
		const note = screen.getByText(WARNING);
		const bar = screen.getByRole("toolbar", { name: "Menu bar" });
		expect(
			bar.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("shows nothing on HTTPS or loopback", () => {
		connection.unencrypted = false;
		renderShell();
		expect(screen.queryByText(WARNING)).toBeNull();
	});
});

describe("the apps this device used last", () => {
	const closeCounter = async () => {
		fireEvent.click(
			within(screen.getByRole("region", { name: "Counter" })).getByRole(
				"button",
				{ name: "Close" },
			),
		);
		await waitFor(() =>
			expect(screen.queryByRole("region", { name: "Counter" })).toBeNull(),
		);
	};
	const openDrawer = async () => {
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		return screen.findByRole("dialog", { name: "App Drawer" });
	};

	it("the Drawer lists an app after its window closed", async () => {
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		await closeCounter();
		const drawer = await openDrawer();
		const recent = within(drawer).getByRole("region", { name: "Recent" });
		expect(
			within(recent).getAllByRole("button", { name: /^Counter, / }),
		).toHaveLength(1);
		expect(
			within(recent).getByRole("button", { name: /^Counter/ }),
		).toBeTruthy();
	});

	it("an app that is open is not in the Recent row", async () => {
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		await closeCounter();
		fireEvent.click(
			within(
				within(await openDrawer()).getByRole("region", { name: "Recent" }),
			).getByRole("button", { name: /^Counter, / }),
		);
		await screen.findByRole("region", { name: "Counter" });
		const drawer = await openDrawer();
		expect(within(drawer).queryByRole("region", { name: "Recent" })).toBeNull();
	});
});
