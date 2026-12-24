import { act, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { DesktopShell } from "./DesktopShell";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

afterEach(() => {
	vi.unstubAllGlobals();
	getSelection()?.removeAllRanges();
	Reflect.deleteProperty(document, "elementFromPoint");
});

/** A page with a dialog of its own window, as "New session" in the Terminal. */
function WithDialog() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				New session
			</button>
			<Dialog open={open} onOpenChange={setOpen} title="New session">
				<input aria-label="Session name" />
			</Dialog>
		</>
	);
}

/** Time passes: what a mouse action starts has happened by then. */
const wait = (ms = 5) =>
	act(() => new Promise<void>((done) => setTimeout(done, ms)));

function setup() {
	vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
		paint(0);
		return 0;
	});
	const controller = testController({ pins: ["notes", "counter", "list"] });
	renderDesktop(
		<DesktopShell
			apps={PLACEHOLDER_APPS}
			controller={controller}
			renderWindow={() => <WithDialog />}
		/>,
		controller,
	);
	const state = () => controller.store.getState();
	const dock = () => within(screen.getByRole("toolbar", { name: "Dock" }));
	fireEvent.click(dock().getByRole("button", { name: "Counter" }));
	fireEvent.click(dock().getByRole("button", { name: "Long list" }));
	act(() => controller.store.dispatch({ type: "addDesk", go: false }));

	const win = (app: string) => {
		const found = Object.values(state().windows).find((w) => w.app === app);
		if (!found) throw new Error(`no window of ${app}`);
		return found;
	};
	const frame = (app: string) => {
		const found = document.querySelector<HTMLElement>(
			`.wm-win[data-app="${app}"]`,
		);
		if (!found) throw new Error(`no frame of ${app}`);
		return found;
	};
	const terminals = new Map<string, HTMLTextAreaElement>();
	for (const app of ["counter", "list"]) {
		const terminal = document.createElement("textarea");
		terminal.className = "xterm-helper-textarea";
		frame(app).querySelector(".wm-body")?.append(terminal);
		terminals.set(app, terminal);
	}
	const terminal = (app: string) => terminals.get(app) as HTMLTextAreaElement;
	/** The user types in the window of `app`. */
	const typeIn = (app: string) => act(() => terminal(app).focus());
	/** A click as a browser makes it: press, (most) buttons take the keyboard, release, click. */
	const click = (element: HTMLElement, pointerType = "mouse") => {
		fireEvent.pointerDown(element, { button: 0, pointerId: 1, pointerType });
		act(() => element.focus());
		fireEvent.pointerUp(element, { pointerId: 1, pointerType });
		fireEvent.click(element, { detail: 1 });
	};
	const button = (app: string, name: string | RegExp) =>
		within(frame(app)).getByRole("button", { name });
	const bar = (app: string) =>
		within(frame(app)).getByRole("toolbar", { name: /window controls$/ });
	const desk = (n: number) =>
		dock().getByRole("button", { name: new RegExp(`^Desktop ${n}:`) });
	/** A press on the title bar: the browser takes the keyboard out of the window, onto the page. */
	const press = (app: string, move?: { x: number; y: number }) => {
		const title = bar(app);
		const at = { button: 0, pointerId: 1, pointerType: "mouse" };
		fireEvent.pointerDown(title, { ...at, clientX: 300, clientY: 100 });
		act(() => (document.activeElement as HTMLElement).blur());
		if (move)
			act(() => {
				fireEvent.pointerMove(title, {
					pointerId: 1,
					clientX: move.x,
					clientY: move.y,
				});
			});
		fireEvent.pointerUp(title, at);
	};
	const key = (code: string, init: KeyboardEventInit = {}) =>
		act(() => {
			(document.activeElement ?? document.body).dispatchEvent(
				new KeyboardEvent("keydown", {
					code,
					key: code,
					bubbles: true,
					cancelable: true,
					...init,
				}),
			);
		});
	/** The keyboard is inside the window that looks focused. */
	const expectHome = (app: string) => {
		expect(state().focused).toBe(win(app).id);
		expect(frame(app).classList).toContain("is-focus");
		expect(document.activeElement).toBe(terminal(app));
	};
	return {
		controller,
		state,
		dock,
		win,
		frame,
		terminal,
		typeIn,
		click,
		button,
		bar,
		desk,
		press,
		key,
		expectHome,
	};
}

/** A text outside the windows, as a message of the panel. */
function message() {
	const text = document.createElement("p");
	text.textContent = "Moved to Desktop 2";
	document.querySelector(".wm-desktop")?.append(text);
	return text;
}

/** Drags over `text`: the press takes the keyboard off, the browser selects on the way. */
function selectByMouse(text: HTMLElement) {
	const at = { button: 0, pointerId: 1, pointerType: "mouse" };
	fireEvent.pointerDown(text, at);
	act(() => (document.activeElement as HTMLElement).blur());
	getSelection()?.selectAllChildren(text);
	fireEvent.pointerUp(text, at);
}

type Desktop = ReturnType<typeof setup>;

const pick = () =>
	within(screen.getByRole("dialog", { name: /^Layouts for/ })).getAllByRole(
		"button",
		{ name: "Left half" },
	)[0] as HTMLElement;

/** Every way the mouse can leave the keyboard somewhere else. The user was typing in "list", which is in front. */
const MOUSE: [string, (d: Desktop) => unknown, string][] = [
	["a press on the title bar", (d) => d.press("list"), "list"],
	[
		"a drag by the title bar",
		(d) => d.press("list", { x: 500, y: 300 }),
		"list",
	],
	[
		"a press on another window's title bar",
		(d) => d.press("counter"),
		"counter",
	],
	[
		"a click on the number of the shown desktop",
		(d) => d.click(d.desk(1)),
		"list",
	],
	[
		"a click on another number and back",
		(d) => {
			d.click(d.desk(2));
			d.click(d.desk(1));
		},
		"list",
	],
	[
		"another app's Dock icon dropped on a number",
		(d) => {
			const icon = d.dock().getByRole("button", { name: /^Counter/ });
			const at = { button: 0, pointerId: 1, pointerType: "mouse" };
			fireEvent.pointerDown(icon, { ...at, clientX: 500, clientY: 680 });
			act(() => icon.focus());
			document.elementFromPoint = () => d.desk(2);
			act(() => {
				fireEvent.pointerMove(icon, {
					pointerId: 1,
					clientX: 560,
					clientY: 680,
				});
			});
			act(() => {
				fireEvent.pointerUp(icon, at);
			});
		},
		"list",
	],
	[
		"Move to Desktop 2 from the window menu",
		async (d) => {
			const menu = d.button("list", "Window menu");
			fireEvent.pointerDown(menu, { button: 0, pointerType: "mouse" });
			fireEvent.pointerUp(menu, { pointerType: "mouse" });
			d.click(
				await screen.findByRole("menuitem", { name: "Move to Desktop 2" }),
			);
		},
		"counter",
	],
	[
		"Move to Desktop 2 from the Dock icon's menu",
		async (d) => {
			const icon = d.dock().getByRole("button", { name: "Long list" });
			fireEvent.pointerDown(icon, { button: 2, pointerType: "mouse" });
			fireEvent.contextMenu(icon);
			fireEvent.pointerUp(icon, { button: 2, pointerType: "mouse" });
			d.click(
				await screen.findByRole("menuitem", { name: "Move to Desktop 2" }),
			);
		},
		"counter",
	],
	[
		"a layout picked by pointing at another window's button",
		async (d) => {
			fireEvent.pointerEnter(d.button("counter", "Maximize"), {
				pointerType: "mouse",
			});
			await wait(400);
			d.click(pick());
		},
		"counter",
	],
	[
		"a layout picked by right click on the own button",
		(d) => {
			const green = d.button("list", "Maximize");
			fireEvent.pointerDown(green, { button: 2, pointerType: "mouse" });
			act(() => green.focus());
			fireEvent.contextMenu(green);
			fireEvent.pointerUp(green, { button: 2, pointerType: "mouse" });
			d.click(pick());
		},
		"list",
	],
	[
		"all desktops opened and left",
		(d) => {
			d.click(d.dock().getByRole("button", { name: "All desktops" }));
			d.click(screen.getByRole("button", { name: "Done" }));
		},
		"list",
	],
	[
		"a window picked in the offer",
		(d) => {
			d.key("ArrowLeft", { altKey: true, shiftKey: true });
			d.click(
				within(
					screen.getByRole("dialog", { name: /^Choose a window for:/ }),
				).getByRole("button", { name: /Counter/ }),
			);
		},
		"counter",
	],
	[
		"the focused window closed",
		(d) => d.click(d.button("list", "Close")),
		"counter",
	],
	[
		"the focused window minimised",
		(d) => d.click(d.button("list", "Minimize")),
		"counter",
	],
	[
		"a click on a Dock icon",
		(d) => d.click(d.dock().getByRole("button", { name: "Counter" })),
		"counter",
	],
];

describe("after a mouse action the keyboard is in the window that looks focused", () => {
	it.each(MOUSE)("%s", async (_name, action, home) => {
		const d = setup();
		// Where the other window was typed in is remembered too.
		d.typeIn("counter");
		d.typeIn("list");
		await action(d);
		await wait(50);
		d.expectHome(home);
	});

	it("goes back to the field of an open dialog", async () => {
		const d = setup();
		d.click(d.button("list", "New session"));
		const field = screen.getByRole("textbox", { name: "Session name" });
		act(() => field.focus());
		d.press("list");
		await wait();
		expect(document.activeElement).toBe(field);
	});

	it("leaves the keyboard where a finger or a key put it", async () => {
		const d = setup();
		d.typeIn("list");
		const number = () => d.desk(1);
		act(() => number().focus());
		d.key("Enter");
		fireEvent.click(number(), { detail: 0 });
		await wait();
		expect(document.activeElement).toBe(number());
		const icon = d.frame("list").querySelector<HTMLElement>(".wm-bar");
		fireEvent.pointerDown(icon as HTMLElement, {
			button: 0,
			pointerId: 2,
			pointerType: "touch",
		});
		act(() => (document.activeElement as HTMLElement).blur());
		fireEvent.pointerUp(icon as HTMLElement, {
			pointerId: 2,
			pointerType: "touch",
		});
		await wait();
		expect(document.activeElement).toBe(document.body);
	});

	it("moves nothing while the button is down, and goes home on the release", async () => {
		const d = setup();
		d.typeIn("list");
		const text = message();
		const at = { button: 0, pointerId: 1, pointerType: "mouse" };
		fireEvent.pointerDown(text, at);
		act(() => d.terminal("list").blur());
		await wait();
		expect(document.activeElement).toBe(document.body);
		fireEvent.pointerUp(text, at);
		await wait();
		d.expectHome("list");
	});

	/** The keys that copy, by system and layout; the browser says "copy" for each, and only it knows them all. */
	const COPY_KEYS: [string, string, KeyboardEventInit][] = [
		["Cmd+C", "c", { code: "KeyC", metaKey: true }],
		["Ctrl+C", "c", { code: "KeyC", ctrlKey: true }],
		["Ctrl+C on a Cyrillic layout", "с", { code: "KeyC", ctrlKey: true }],
		["Ctrl+Insert", "Insert", { ctrlKey: true }],
	];
	it.each(COPY_KEYS)(
		"leaves selected text to be copied with %s, then goes to the window",
		async (_name, key, init) => {
			const d = setup();
			d.typeIn("list");
			const got: string[] = [];
			d.terminal("list").addEventListener("keydown", (e) => got.push(e.key));
			const text = message();
			selectByMouse(text);
			await wait();
			d.key("Control", { ctrlKey: true });
			d.key(key, init);
			await wait();
			expect(document.activeElement).toBe(document.body);
			expect(String(getSelection())).toBe("Moved to Desktop 2");
			fireEvent.copy(text);
			// The browser takes the text after the event.
			expect(document.activeElement).toBe(document.body);
			await wait();
			d.expectHome("list");
			expect(got).toEqual([]);
		},
	);

	it("takes the end of a press from the context menu, where no release follows", async () => {
		const d = setup();
		d.typeIn("list");
		const press = (el: Element) => {
			const at = { button: 2, pointerId: 1, pointerType: "mouse" };
			fireEvent.pointerDown(el, at);
			act(() => (document.activeElement as HTMLElement).blur());
			fireEvent.contextMenu(el);
		};
		press(d.bar("list"));
		await wait();
		d.expectHome("list");
		// On a message its text stays selected for the menu's Copy.
		const text = message();
		selectByMouse(text);
		press(text);
		await wait();
		expect(document.activeElement).toBe(document.body);
		expect(String(getSelection())).toBe("Moved to Desktop 2");
		fireEvent.copy(text);
		await wait();
		d.expectHome("list");
	});

	it("goes to the window on the release when old text is still selected elsewhere", async () => {
		const d = setup();
		d.typeIn("list");
		selectByMouse(message());
		d.click(d.desk(1));
		await wait();
		d.expectHome("list");
	});

	it("goes to the window on a press on its title bar when the whole page is selected", async () => {
		const d = setup();
		d.typeIn("list");
		getSelection()?.selectAllChildren(document.body);
		d.press("list");
		await wait();
		d.expectHome("list");
	});

	it("does not follow a copy made with a finger", async () => {
		const d = setup();
		d.typeIn("list");
		const text = message();
		const at = { pointerId: 2, pointerType: "touch" };
		fireEvent.pointerDown(text, at);
		act(() => d.terminal("list").blur());
		getSelection()?.selectAllChildren(text);
		fireEvent.pointerUp(text, at);
		fireEvent.copy(text);
		await wait();
		expect(document.activeElement).toBe(document.body);
	});

	describe("after typing in an embedded page", () => {
		/** The keyboard is in an embedded page of `app`, by a click in it: this page hears no event, no window comes forward. */
		function embedded(app: string) {
			const d = setup();
			const tile = (name: string, zone: "left" | "right") =>
				d.controller.store.dispatch({ type: "tile", id: d.win(name).id, zone });
			act(() => {
				tile("counter", "left");
				tile("list", "right");
			});
			d.typeIn("list");
			const page = document.createElement("iframe");
			d.frame(app).querySelector(".wm-body")?.append(page);
			const quiet = (event: Event) => event.stopImmediatePropagation();
			window.addEventListener("focusin", quiet, true);
			page.focus();
			window.removeEventListener("focusin", quiet, true);
			expect(document.activeElement).toBe(page);
			expect(d.state().focused).toBe(d.win("list").id);
			return { d, page };
		}
		const at = { button: 0, pointerId: 1, pointerType: "mouse" };

		// The browser's own handling of these presses is refused, so nothing but neod moves the keyboard.
		it.each<[string, (d: Desktop) => Element | null]>([
			["title bar", (d) => d.bar("list")],
			["resize edge", (d) => d.frame("list").querySelector(".wm-rz-nw")],
			[
				"shared border",
				() => screen.getByRole("separator", { name: /^Border between/ }),
			],
		])(
			"a press on the %s gives the window in front the keyboard",
			async (_name, target) => {
				const { d } = embedded("counter");
				const el = target(d) as Element;
				fireEvent.pointerDown(el, at);
				fireEvent.pointerUp(el, at);
				await wait();
				d.expectHome("list");
			},
		);

		it.each(["list", "counter"])(
			"a press on the title bar of its own window leaves it in the page (%s)",
			async (app) => {
				// "list" is in front; "counter" is behind it and comes forward with this press.
				const { d, page } = embedded(app);
				const leave = vi.spyOn(window, "focus").mockImplementation(() => {});
				fireEvent.pointerDown(d.bar(app), at);
				fireEvent.pointerUp(d.bar(app), at);
				await wait();
				expect(leave).not.toHaveBeenCalled();
				expect(document.activeElement).toBe(page);
				expect(d.state().focused).toBe(d.win(app).id);
				leave.mockRestore();
			},
		);

		it("takes the keyboard out of the page when its own window is dragged, for the Escape of the drag", () => {
			const { d } = embedded("list");
			// jsdom moves no keyboard between pages: what matters is that this page asks for it.
			const leave = vi.spyOn(window, "focus").mockImplementation(() => {});
			const bar = d.bar("list");
			fireEvent.pointerDown(bar, { ...at, clientX: 300, clientY: 100 });
			expect(leave).not.toHaveBeenCalled();
			act(() => {
				fireEvent.pointerMove(bar, {
					pointerId: 1,
					clientX: 500,
					clientY: 300,
				});
			});
			expect(d.controller.drag.get().dragging).toBe(true);
			expect(leave).toHaveBeenCalledTimes(1);
			fireEvent.pointerUp(bar, at);
			leave.mockRestore();
		});

		// The other two drags that Escape gives up.
		it.each<[string, (d: Desktop) => Element]>([
			[
				"a shared border",
				() => screen.getByRole("separator", { name: /^Border between/ }),
			],
			[
				"a Dock icon",
				(d) => d.dock().getByRole("button", { name: "Long list" }),
			],
		])(
			"takes the keyboard out of the page when %s is dragged, once",
			(_name, target) => {
				const { d } = embedded("list");
				const leave = vi.spyOn(window, "focus").mockImplementation(() => {});
				const held = target(d);
				const move = (clientX: number) =>
					act(() => {
						fireEvent.pointerMove(held, {
							pointerId: 1,
							clientX,
							clientY: 300,
						});
					});
				fireEvent.pointerDown(held, { ...at, clientX: 300, clientY: 100 });
				expect(leave).not.toHaveBeenCalled();
				move(400);
				move(450);
				expect(leave).toHaveBeenCalledTimes(1);
				fireEvent.keyDown(document.body, { key: "Escape" });
				expect(d.controller.drag.get().dragging).toBe(false);
				leave.mockRestore();
			},
		);
	});

	it("keeps a selection that was dragged from a message's icon into its text", async () => {
		const d = setup();
		d.typeIn("list");
		const toast = document.createElement("div");
		toast.className = "toast";
		const icon = document.createElement("span");
		const text = document.createElement("p");
		text.textContent = "The session is still open";
		toast.append(icon, text);
		document.querySelector(".wm-desktop")?.append(toast);
		const at = { button: 0, pointerId: 1, pointerType: "mouse" };
		fireEvent.pointerDown(icon, at);
		act(() => (document.activeElement as HTMLElement).blur());
		getSelection()?.selectAllChildren(text);
		fireEvent.pointerUp(text, at);
		await wait();
		expect(document.activeElement).toBe(document.body);
		expect(String(getSelection())).toBe("The session is still open");
	});

	it("takes no key from the search palette, while text is selected behind it", async () => {
		const d = setup();
		d.typeIn("list");
		selectByMouse(message());
		d.click(d.dock().getByRole("button", { name: "Search" }));
		const search = await screen.findByRole("combobox");
		act(() => search.focus());
		d.key("a");
		await wait();
		expect(document.activeElement).toBe(search);
	});

	it("is not lost by a press on the title bar or an edge, which selects nothing either", () => {
		const d = setup();
		// What a browser does with a press, taking the keyboard and selecting, is refused; a button's press is not.
		const refused = (el: Element) => {
			const at = { button: 0, pointerId: 1, pointerType: "mouse" };
			fireEvent.pointerDown(el, at);
			const went = fireEvent.mouseDown(el);
			fireEvent.pointerUp(el, at);
			return !went;
		};
		expect(refused(d.bar("list"))).toBe(true);
		expect(refused(d.frame("list").querySelector(".wm-rz-nw") as Element)).toBe(
			true,
		);
		expect(refused(d.button("list", "Maximize"))).toBe(false);
	});

	it("keeps the Escape that gives up a title drag from the terminal", () => {
		const d = setup();
		d.typeIn("list");
		const got: string[] = [];
		d.terminal("list").addEventListener("keydown", (e) => got.push(e.key));
		const at = { button: 0, pointerId: 1, pointerType: "mouse" };
		fireEvent.pointerDown(d.bar("list"), { ...at, clientX: 300, clientY: 100 });
		d.key("Escape");
		fireEvent.pointerUp(d.bar("list"), at);
		expect(got).toEqual([]);
		d.expectHome("list");
	});

	it("stays on a desktop icon that was clicked", async () => {
		const d = setup();
		d.typeIn("list");
		const icon = document.createElement("button");
		document.querySelector(".wm-icons")?.append(icon);
		d.click(icon);
		await wait();
		expect(document.activeElement).toBe(icon);
	});
});

describe("someone who uses the keys", () => {
	/** On "Maximize" of "list" by keys, with "counter" on desktop 2. */
	function onTitleBar() {
		const d = setup();
		// Alt with the arrows is the shell's own in a terminal.
		d.terminal("counter").remove();
		d.typeIn("list");
		act(() =>
			d.controller.store.dispatch({
				type: "moveToDesk",
				ids: [d.win("counter").id],
				desk: d.state().desks[1] as number,
			}),
		);
		d.key("Tab", { shiftKey: true });
		const green = d.button("list", "Maximize");
		act(() => green.focus());
		return { d, green };
	}

	it("is back on the title-bar button after another desktop", async () => {
		const { d, green } = onTitleBar();
		d.key("ArrowRight", { altKey: true });
		expect(d.frame("counter").contains(document.activeElement)).toBe(true);
		d.key("ArrowLeft", { altKey: true });
		await wait();
		expect(document.activeElement).toBe(green);
	});

	it.each(["Escape", "the shown desktop"])(
		"is back on the title-bar button after all desktops, left by %s",
		async (way) => {
			const { d, green } = onTitleBar();
			d.key("ArrowUp", { altKey: true });
			await wait();
			expect(document.activeElement).not.toBe(green);
			if (way === "Escape") d.key("Escape");
			else {
				const shown = screen.getByRole("button", { name: "Desktop 1" });
				act(() => shown.focus());
				d.key("Enter");
				fireEvent.click(shown, { detail: 0 });
			}
			await wait();
			expect(document.activeElement).toBe(green);
		},
	);

	it("but a mouse action after that goes to where they typed", async () => {
		const { d } = onTitleBar();
		d.press("list");
		await wait();
		d.expectHome("list");
	});
});

describe("the layout picker opened by right click or by holding", () => {
	it.each(["mouse", "touch"])(
		"gives the window the keyboard back on Escape (%s)",
		async (pointerType) => {
			const d = setup();
			d.typeIn("list");
			const green = d.button("list", "Maximize");
			const at = { button: pointerType === "mouse" ? 2 : 0, pointerType };
			fireEvent.pointerDown(green, at);
			act(() => green.focus());
			if (pointerType === "mouse") fireEvent.contextMenu(green);
			else await wait(500);
			fireEvent.pointerUp(green, at);
			await wait();
			const picker = screen.getByRole("dialog", { name: /^Layouts for/ });
			expect(picker.contains(document.activeElement)).toBe(true);
			d.key("Escape");
			await wait();
			expect(screen.queryByRole("dialog")).toBeNull();
			d.expectHome("list");
		},
	);
});

describe("the layout picker opened by key from a terminal", () => {
	it("gives the terminal the keyboard back on Escape", async () => {
		const d = setup();
		d.typeIn("list");
		d.key("KeyS", { altKey: true, shiftKey: true });
		const picker = screen.getByRole("dialog", { name: /^Layouts for/ });
		expect(picker.contains(document.activeElement)).toBe(true);
		d.key("Escape");
		await wait();
		d.expectHome("list");
	});

	it("leaves the keyboard in the window after a pick by key from its button", async () => {
		const d = setup();
		const green = d.button("list", "Maximize");
		act(() => green.focus());
		fireEvent.keyDown(green, { key: "ArrowDown" });
		// One window only: no offer takes the keyboard.
		act(() =>
			d.controller.store.dispatch({ type: "close", id: d.win("counter").id }),
		);
		const left = pick();
		act(() => left.focus());
		fireEvent.keyDown(left, { key: "Enter" });
		fireEvent.click(left, { detail: 0 });
		await wait();
		expect(d.frame("list").contains(document.activeElement)).toBe(true);
	});
});

describe("Escape on the offer while the window has a dialog open", () => {
	it("closes the offer only: the dialog and what was typed stay", async () => {
		const d = setup();
		d.click(d.button("list", "New session"));
		const field = screen.getByRole("textbox", {
			name: "Session name",
		}) as HTMLInputElement;
		act(() => field.focus());
		fireEvent.change(field, { target: { value: "build" } });
		d.key("ArrowLeft", { altKey: true, shiftKey: true });
		const offer = () =>
			screen.queryByRole("dialog", { name: /^Choose a window for:/ });
		expect(offer()).not.toBeNull();
		d.key("Escape");
		await wait();
		expect(offer()).toBeNull();
		expect(screen.getByRole("textbox", { name: "Session name" })).toBe(field);
		expect(field.value).toBe("build");
		expect(document.activeElement).toBe(field);
		// The next Escape is the dialog's again.
		d.key("Escape");
		await wait();
		expect(screen.queryByRole("textbox", { name: "Session name" })).toBeNull();
	});
});

describe("a drag of a miniature, or of a Dock icon", () => {
	it("holds the desktop keys while a miniature is carried in all desktops", () => {
		const d = setup();
		d.key("ArrowUp", { altKey: true });
		const mini = screen.getByRole("button", { name: /^Long list, Desktop 1/ });
		fireEvent.pointerDown(mini, {
			button: 0,
			pointerId: 1,
			clientX: 10,
			clientY: 10,
		});
		act(() => {
			fireEvent.pointerMove(mini, {
				pointerId: 1,
				clientX: 300,
				clientY: 200,
			});
		});
		d.key("ArrowRight", { altKey: true });
		expect(d.state().desk).toBe(1);
		expect(
			screen.queryByRole("dialog", { name: "All desktops" }),
		).not.toBeNull();
		// Escape takes the miniature back; the next one closes the overview.
		d.key("Escape");
		expect(d.controller.drag.get().dragging).toBe(false);
		d.key("Escape");
		expect(screen.queryByRole("dialog", { name: "All desktops" })).toBeNull();
	});

	it("ends the drag of a miniature whose window closes under the pointer", () => {
		const d = setup();
		d.key("ArrowUp", { altKey: true });
		const mini = screen.getByRole("button", { name: /^Long list, Desktop 1/ });
		fireEvent.pointerDown(mini, {
			button: 0,
			pointerId: 1,
			clientX: 10,
			clientY: 10,
		});
		act(() => {
			fireEvent.pointerMove(mini, {
				pointerId: 1,
				clientX: 300,
				clientY: 200,
			});
		});
		expect(d.controller.drag.get().dragging).toBe(true);
		act(() =>
			d.controller.store.dispatch({ type: "close", id: d.win("list").id }),
		);
		act(() => {
			fireEvent.pointerUp(document.body, { pointerId: 1 });
		});
		expect(d.controller.drag.get().dragging).toBe(false);
	});

	it("ends the drag of a Dock icon that goes away under the pointer", () => {
		const d = setup();
		const icon = d.dock().getByRole("button", { name: "Long list" });
		// Not pinned, so its last window takes the icon with it.
		act(() => d.controller.pins.set(["counter"]));
		const running = d.dock().getByRole("button", { name: "Long list" });
		expect(icon).toBeDefined();
		fireEvent.pointerDown(running, {
			button: 0,
			pointerId: 1,
			clientX: 500,
			clientY: 680,
		});
		document.elementFromPoint = () => document.body;
		act(() => {
			fireEvent.pointerMove(running, {
				pointerId: 1,
				clientX: 560,
				clientY: 600,
			});
		});
		expect(d.controller.drag.get().dragging).toBe(true);
		act(() =>
			d.controller.store.dispatch({ type: "close", id: d.win("list").id }),
		);
		expect(running.isConnected).toBe(false);
		act(() => {
			fireEvent.pointerUp(document.body, { pointerId: 1 });
		});
		expect(d.controller.drag.get().dragging).toBe(false);
	});
});
