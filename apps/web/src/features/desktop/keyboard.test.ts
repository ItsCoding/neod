import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createGoChord,
	createReleaseTracker,
	GO_KEYS,
	inTerminal,
	isTyping,
	type KeyLike,
	keepsArrows,
	matchShortcut,
	useDesktopKeyboard,
} from "./keyboard";

describe("a held key", () => {
	const press = (code: string, repeat: boolean) => {
		const event = new KeyboardEvent("keydown", {
			key: "x",
			code,
			altKey: true,
			shiftKey: true,
			repeat,
			bubbles: true,
			cancelable: true,
		});
		document.body.dispatchEvent(event);
		return event;
	};

	it.each(["KeyT", "KeyP"])(
		"acts once for Alt+Shift+%s, and its repeats reach no shell",
		(code) => {
			const onAction = vi.fn();
			const hook = renderHook(() =>
				useDesktopKeyboard({
					platform: "other",
					capture: () => false,
					onAction,
					onRelease: () => {},
				}),
			);
			press(code, false);
			const held = press(code, true);
			press(code, true);
			expect(onAction).toHaveBeenCalledTimes(1);
			expect(held.defaultPrevented).toBe(true);
			hook.unmount();
		},
	);

	it("still moves a tab on and on", () => {
		const onAction = vi.fn();
		const hook = renderHook(() =>
			useDesktopKeyboard({
				platform: "other",
				capture: () => false,
				onAction,
				onRelease: () => {},
			}),
		);
		press("PageDown", false);
		press("PageDown", true);
		expect(onAction).toHaveBeenCalledTimes(2);
		hook.unmount();
	});
});

describe("isTyping and inTerminal", () => {
	it("a VM screen's canvas counts as typing, a plain canvas does not", () => {
		const screen = document.createElement("section");
		screen.setAttribute("data-wm-raw-keys", "");
		const canvas = document.createElement("canvas");
		screen.append(canvas);
		const plain = document.createElement("canvas");
		document.body.append(screen, plain);
		expect(isTyping(canvas)).toBe(true);
		expect(isTyping(plain)).toBe(false);
		screen.remove();
		plain.remove();
	});

	it("finds a terminal by its xterm ancestor", () => {
		const term = document.createElement("div");
		term.className = "xterm";
		const area = document.createElement("textarea");
		term.append(area);
		expect(inTerminal(area)).toBe(true);
		expect(inTerminal(document.body)).toBe(false);
	});
});

const key = (partial: Partial<KeyLike> & { code?: string }): KeyLike => ({
	key: "",
	code: "",
	altKey: false,
	shiftKey: false,
	ctrlKey: false,
	metaKey: false,
	...partial,
});

describe("matchShortcut: launcher", () => {
	it("Cmd+K on a Mac, Ctrl+K elsewhere", () => {
		expect(matchShortcut(key({ key: "k", metaKey: true }), "mac")).toEqual({
			type: "launcher",
		});
		expect(matchShortcut(key({ key: "k", ctrlKey: true }), "mac")).toBeNull();
		expect(matchShortcut(key({ key: "k", ctrlKey: true }), "other")).toEqual({
			type: "launcher",
		});
		expect(matchShortcut(key({ key: "k", metaKey: true }), "other")).toBeNull();
	});

	it("matches the capital K of Caps Lock", () => {
		expect(matchShortcut(key({ key: "K", ctrlKey: true }), "other")).toEqual({
			type: "launcher",
		});
	});

	it("slash opens it, but not while typing", () => {
		expect(matchShortcut(key({ key: "/" }), "mac")).toEqual({
			type: "launcher",
		});
		expect(matchShortcut(key({ key: "/", typing: true }), "mac")).toBeNull();
	});

	it("Ctrl+K stays with the shell in a terminal off the Mac; Cmd+K is still ours on a Mac", () => {
		expect(
			matchShortcut(key({ key: "k", ctrlKey: true, terminal: true }), "other"),
		).toBeNull();
		expect(
			matchShortcut(key({ key: "k", metaKey: true, terminal: true }), "mac"),
		).toEqual({ type: "launcher" });
	});

	it("ignores Cmd+K with extra modifiers", () => {
		expect(
			matchShortcut(key({ key: "k", metaKey: true, shiftKey: true }), "mac"),
		).toBeNull();
		expect(
			matchShortcut(key({ key: "k", metaKey: true, altKey: true }), "mac"),
		).toBeNull();
	});
});

describe("matchShortcut: window chords", () => {
	const chord = (code: string) =>
		key({ code, key: "x", altKey: true, shiftKey: true });

	it.each([
		["KeyW", { type: "close" }],
		["KeyM", { type: "minimize" }],
		["ArrowUp", { type: "zoom" }],
		["ArrowLeft", { type: "tile", zone: "left" }],
		["ArrowRight", { type: "tile", zone: "right" }],
		["KeyA", { type: "drawer" }],
		["KeyF", { type: "fullscreen" }],
		["Backquote", { type: "cycle", dir: -1 }],
		["Digit1", { type: "dock", index: 0 }],
		["Digit9", { type: "dock", index: 8 }],
	])("Alt+Shift %s", (code, expected) => {
		expect(matchShortcut(chord(code), "other")).toEqual(expected);
		expect(matchShortcut(chord(code), "mac")).toEqual(expected);
	});

	it("matches on code, so Option+Shift+W on a Mac (a different character) works", () => {
		expect(
			matchShortcut(
				key({ key: "Ʌ", code: "KeyW", altKey: true, shiftKey: true }),
				"mac",
			),
		).toEqual({ type: "close" });
	});

	it("Alt+backquote cycles forward", () => {
		expect(
			matchShortcut(key({ code: "Backquote", altKey: true }), "other"),
		).toEqual({ type: "cycle", dir: 1 });
	});

	it.each([
		["KeyT", "new"],
		["KeyP", "picker"],
		["BracketRight", "next"],
		["BracketLeft", "previous"],
		["PageDown", "move-right"],
		["PageUp", "move-left"],
		["KeyU", "undock"],
		["KeyX", "close"],
	])(
		"Alt+Shift+%s is the Terminal's %s, also in a terminal",
		(code, command) => {
			for (const platform of ["mac", "other"] as const) {
				expect(matchShortcut(chord(code), platform)).toEqual({
					type: "terminal",
					command,
				});
				expect(
					matchShortcut({ ...chord(code), terminal: true }, platform),
				).toEqual({ type: "terminal", command });
				// with Ctrl or Cmd it is the browser's or the shell's
				expect(
					matchShortcut({ ...chord(code), ctrlKey: true }, platform),
				).toBeNull();
			}
		},
	);

	it("does not take Digit0 or other Alt+Shift keys", () => {
		expect(matchShortcut(chord("Digit0"), "other")).toBeNull();
		expect(matchShortcut(chord("KeyZ"), "other")).toBeNull();
	});

	it("leaves browser-reserved and plain keys alone", () => {
		expect(
			matchShortcut(key({ key: "w", code: "KeyW", ctrlKey: true }), "other"),
		).toBeNull();
		expect(
			matchShortcut(key({ key: "t", code: "KeyT", metaKey: true }), "mac"),
		).toBeNull();
		expect(matchShortcut(key({ key: "a", code: "KeyA" }), "other")).toBeNull();
		expect(
			matchShortcut(key({ key: "Tab", code: "Tab", ctrlKey: true }), "other"),
		).toBeNull();
		expect(
			matchShortcut(key({ key: "Escape", code: "Escape" }), "other"),
		).toBeNull();
	});

	it("does not take a chord with Ctrl or Meta added", () => {
		expect(
			matchShortcut(
				key({ code: "KeyW", altKey: true, shiftKey: true, ctrlKey: true }),
				"other",
			),
		).toBeNull();
	});

	it("the shortcut list opens with ? outside of text fields", () => {
		expect(matchShortcut(key({ key: "?", shiftKey: true }), "other")).toEqual({
			type: "shortcuts",
		});
		expect(
			matchShortcut(key({ key: "?", shiftKey: true, typing: true }), "other"),
		).toBeNull();
	});
});

describe("release tracker (Ctrl+Alt)", () => {
	it("fires when Ctrl and Alt go down and up together", () => {
		const t = createReleaseTracker();
		t.keyDown({ key: "Control" });
		t.keyDown({ key: "Alt" });
		expect(t.keyUp({ key: "Alt" })).toBe(true);
		expect(t.keyUp({ key: "Control" })).toBe(false);
	});

	it("fires for either release order", () => {
		const t = createReleaseTracker();
		t.keyDown({ key: "Alt" });
		t.keyDown({ key: "Control" });
		expect(t.keyUp({ key: "Control" })).toBe(true);
	});

	it("does not fire when another key was pressed in between", () => {
		const t = createReleaseTracker();
		t.keyDown({ key: "Control" });
		t.keyDown({ key: "Alt" });
		t.keyDown({ key: "Delete" });
		expect(t.keyUp({ key: "Delete" })).toBe(false);
		expect(t.keyUp({ key: "Alt" })).toBe(false);
		expect(t.keyUp({ key: "Control" })).toBe(false);
	});

	it("does not fire for Ctrl or Alt alone", () => {
		const t = createReleaseTracker();
		t.keyDown({ key: "Control" });
		expect(t.keyUp({ key: "Control" })).toBe(false);
		t.keyDown({ key: "Alt" });
		expect(t.keyUp({ key: "Alt" })).toBe(false);
	});

	it("works again for the next gesture", () => {
		const t = createReleaseTracker();
		for (let i = 0; i < 2; i++) {
			t.keyDown({ key: "Control" });
			t.keyDown({ key: "Alt" });
			expect(t.keyUp({ key: "Alt" })).toBe(true);
			t.keyUp({ key: "Control" });
		}
	});

	it("a key typed with no modifier down does not poison the next gesture", () => {
		const t = createReleaseTracker();
		t.keyDown({ key: "a" });
		t.keyUp({ key: "a" });
		t.keyDown({ key: "Control" });
		t.keyDown({ key: "Alt" });
		expect(t.keyUp({ key: "Control" })).toBe(true);
	});
});

describe("the G chords (go to an app)", () => {
	const plain = (k: string): KeyLike => ({
		key: k,
		code: `Key${k.toUpperCase()}`,
		altKey: false,
		shiftKey: false,
		ctrlKey: false,
		metaKey: false,
	});

	it("G, then a letter within a second, names the app of that letter", () => {
		const chord = createGoChord();
		expect(chord.feed(plain("g"), 1000)).toBeNull();
		expect(chord.feed(plain("m"), 1500)).toBe("machines");
	});

	it("every letter of the registry's chords: the classic h m d t n a u i s b, then w f k p o y (Network, Files, Disk, Drop, App Store, Memory)", () => {
		const apps = Object.fromEntries(
			[..."hmdtnauisbwfkpoy"].map((letter) => {
				const chord = createGoChord();
				chord.feed(plain("g"), 0);
				return [letter, chord.feed(plain(letter), 10)];
			}),
		);
		expect(apps).toEqual({
			h: "home",
			m: "machines",
			d: "docker",
			t: "terminal",
			n: "notes",
			a: "activity",
			u: "maintenance",
			i: "assistant",
			s: "settings",
			b: "backups",
			w: "network",
			f: "files",
			k: "disk",
			p: "drop",
			o: "store",
			y: "memory",
		});
		expect(Object.keys(GO_KEYS).sort()).toEqual([..."hmdtnauisbwfkpoy"].sort());
	});

	it("is case-insensitive", () => {
		const chord = createGoChord();
		chord.feed(plain("G"), 0);
		expect(chord.feed(plain("D"), 10)).toBe("docker");
	});

	it("forgets the G after a second", () => {
		const chord = createGoChord();
		chord.feed(plain("g"), 0);
		expect(chord.feed(plain("m"), 1001)).toBeNull();
	});

	it("a letter with no app clears the chord, and the next letter alone is nothing", () => {
		const chord = createGoChord();
		chord.feed(plain("g"), 0);
		expect(chord.feed(plain("z"), 10)).toBeNull();
		expect(chord.feed(plain("m"), 20)).toBeNull();
	});

	it("is used up by one answer: a second letter needs a new G", () => {
		const chord = createGoChord();
		chord.feed(plain("g"), 0);
		expect(chord.feed(plain("m"), 10)).toBe("machines");
		expect(chord.feed(plain("d"), 20)).toBeNull();
	});

	it("takes nothing with a modifier, and nothing while typing", () => {
		const chord = createGoChord();
		chord.feed(plain("g"), 0);
		expect(chord.feed({ ...plain("m"), ctrlKey: true }, 10)).toBeNull();
		chord.feed(plain("g"), 20);
		expect(chord.feed({ ...plain("m"), typing: true }, 30)).toBeNull();
		chord.feed({ ...plain("g"), typing: true }, 40);
		expect(chord.feed(plain("m"), 50)).toBeNull();
	});
});

describe("matchShortcut: desktops", () => {
	const alt = (code: string, extra: Partial<KeyLike> = {}) =>
		matchShortcut(key({ code, altKey: true, ...extra }), "other");

	it("Alt and the arrows step between desktops, open and close the overview", () => {
		expect(alt("ArrowLeft")).toEqual({ type: "desk", dir: -1 });
		expect(alt("ArrowRight")).toEqual({ type: "desk", dir: 1 });
		expect(alt("ArrowUp")).toEqual({ type: "overview", open: true });
		expect(alt("ArrowDown")).toEqual({ type: "overview", open: false });
		// With Shift they stay the window's halves.
		expect(alt("ArrowLeft", { shiftKey: true })).toEqual({
			type: "tile",
			zone: "left",
		});
	});

	it("leaves them where they mean something else, and alone with Ctrl or the system key", () => {
		expect(alt("ArrowLeft", { keepArrows: true })).toBeNull();
		expect(alt("ArrowLeft", { terminal: true })).toBeNull();
		expect(alt("ArrowLeft", { ctrlKey: true })).toBeNull();
		expect(alt("ArrowLeft", { metaKey: true })).toBeNull();
		expect(matchShortcut(key({ code: "ArrowLeft" }), "other")).toBeNull();
	});

	it("opens the layouts with Alt Shift S", () => {
		expect(alt("KeyS", { shiftKey: true })).toEqual({ type: "layouts" });
	});
});

describe("keepsArrows", () => {
	const inside = (html: string) => {
		document.body.innerHTML = html;
		return keepsArrows(document.querySelector("[data-at]"));
	};
	afterEach(() => {
		document.body.innerHTML = "";
	});

	it("is true in a text field, an editable area, a list that reorders, a menu and a dialog", () => {
		for (const html of [
			"<input data-at>",
			"<textarea data-at></textarea>",
			"<div data-wm-raw-keys><canvas data-at></canvas></div>",
			"<div data-wm-alt-keys><button data-at></button></div>",
			"<div role='menu'><button data-at></button></div>",
			"<div role='dialog'><button data-at></button></div>",
			// Open over the whole desktop while the focus is elsewhere.
			"<div role='dialog'></div><button data-at></button>",
		])
			expect(inside(html), html).toBe(true);
	});

	it("is false on a button, in the overview, and beside a window's own dialog or the offer", () => {
		for (const html of [
			"<button data-at></button>",
			"<div class='wm-ov' role='dialog'><button data-at></button></div>",
			"<div class='wm-win'><div role='dialog'></div></div><button data-at></button>",
			"<div class='wm-assist' role='dialog'></div><button data-at></button>",
		])
			expect(inside(html), html).toBe(false);
	});
});
