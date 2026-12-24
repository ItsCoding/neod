import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { XtermOptions } from "./xterm";

const fakes = vi.hoisted(() => {
	class FakeTerminal {
		static last: FakeTerminal;
		cols = 80;
		rows = 24;
		options: Record<string, unknown>;
		written: Uint8Array[] = [];
		resets = 0;
		disposed = false;
		data: (data: string) => void = () => {};
		binary: (data: string) => void = () => {};
		resize: (size: { cols: number; rows: number }) => void = () => {};
		constructor(options: Record<string, unknown>) {
			this.options = options;
			FakeTerminal.last = this;
		}
		onData(cb: (data: string) => void) {
			this.data = cb;
		}
		onBinary(cb: (data: string) => void) {
			this.binary = cb;
		}
		onResize(cb: (size: { cols: number; rows: number }) => void) {
			this.resize = cb;
		}
		unicode = { activeVersion: "6" };
		oscHandlers = new Map<number, () => boolean>();
		parser = {
			registerOscHandler: (ident: number, cb: () => boolean) => {
				this.oscHandlers.set(ident, cb);
			},
		};
		addons: unknown[] = [];
		atlasClears = 0;
		refreshes: [number, number][] = [];
		clearTextureAtlas() {
			this.atlasClears += 1;
		}
		refresh(start: number, end: number) {
			this.refreshes.push([start, end]);
		}
		loadAddon(addon: unknown) {
			this.addons.push(addon);
		}
		open() {}
		write(bytes: Uint8Array) {
			this.written.push(bytes);
		}
		reset() {
			this.resets += 1;
		}
		focus() {}
		pasted: string[] = [];
		paste(text: string) {
			this.pasted.push(text);
		}
		dispose() {
			this.disposed = true;
		}
	}
	class FakeWebgl {
		static fail = false;
		static last: FakeWebgl;
		static all: FakeWebgl[] = [];
		disposed = false;
		contextLoss: () => void = () => {};
		atlasAdded: () => void = () => {};
		constructor() {
			if (FakeWebgl.fail) throw new Error("WebGL2 not supported");
			FakeWebgl.last = this;
			FakeWebgl.all.push(this);
		}
		activate() {}
		onContextLoss(cb: () => void) {
			this.contextLoss = cb;
		}
		onAddTextureAtlasCanvas(cb: () => void) {
			this.atlasAdded = cb;
		}
		onRemoveTextureAtlasCanvas() {}
		onChangeTextureAtlas() {}
		dispose() {
			this.disposed = true;
		}
	}
	class FakeUnicode11 {}
	return { FakeTerminal, FakeWebgl, FakeUnicode11 };
});

vi.mock("@xterm/xterm", () => ({ Terminal: fakes.FakeTerminal }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: fakes.FakeWebgl }));
vi.mock("@xterm/addon-unicode11", () => ({
	Unicode11Addon: fakes.FakeUnicode11,
}));
vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class {
		fit() {}
	},
}));

import { forgetCopy, rememberCopy } from "@/lib/copied-pictures";
import type { RendererMode } from "./renderer";
import {
	createXterm,
	iconGlyphsIn,
	MONO,
	resolveScheme,
	SCHEME_OPTIONS,
	SCHEMES,
} from "./xterm";

describe("resolveScheme", () => {
	it("auto follows the app theme", () => {
		expect(resolveScheme("auto", "dark")).toBe(SCHEMES["neo-dark"]);
		expect(resolveScheme("auto", "light")).toBe(SCHEMES["neo-light"]);
	});

	it("a named scheme ignores the theme", () => {
		expect(resolveScheme("solarized", "light")).toBe(SCHEMES.solarized);
		expect(resolveScheme("neo-light", "dark")).toBe(SCHEMES["neo-light"]);
	});

	it("offers auto and every scheme of the settings", () => {
		expect(SCHEME_OPTIONS.map((o) => o.id)).toEqual([
			"auto",
			"neo-dark",
			"neo-light",
			"solarized",
			"one-dark-darker",
		]);
	});

	it("One Dark Darker is the One Dark Pro Darker palette: a dark scheme with all 16 colours", () => {
		const scheme = resolveScheme("one-dark-darker", "light");
		expect(scheme).toBe(SCHEMES["one-dark-darker"]);
		expect(scheme.label).toBe("One Dark Darker");
		expect(scheme.dark).toBe(true);
		expect(scheme.theme).toMatchObject({
			background: "#23272e",
			foreground: "#abb2bf",
			red: "#e05561",
			green: "#8cc265",
			blue: "#4aa5f0",
			brightWhite: "#e6e6e6",
		});
		const ansi = [
			"black",
			"red",
			"green",
			"yellow",
			"blue",
			"magenta",
			"cyan",
			"white",
		] as const;
		for (const name of ansi) {
			const bright =
				`bright${name[0]?.toUpperCase()}${name.slice(1)}` as keyof typeof scheme.theme;
			expect(scheme.theme[name]).toMatch(/^#[0-9a-f]{6}$/);
			expect(scheme.theme[bright]).toMatch(/^#[0-9a-f]{6}$/);
		}
	});

	it("every scheme sets the same keys", () => {
		const keys = Object.keys(SCHEMES["neo-dark"].theme).sort();
		for (const scheme of Object.values(SCHEMES)) {
			expect(Object.keys(scheme.theme).sort()).toEqual(keys);
		}
	});
});

describe("createXterm", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
	});
	// Terminals that are still open take part in every repaint (they share one glyph atlas), so each test closes its own.
	const open: Array<{ dispose: () => void }> = [];
	afterEach(() => {
		for (const handle of open.splice(0)) handle.dispose();
		vi.unstubAllGlobals();
	});

	function setup(renderer: RendererMode = "auto") {
		const input = vi.fn();
		const resize = vi.fn();
		const host = document.createElement("div");
		const handle = createXterm(host, {
			fontSize: 14,
			scrollback: 5000,
			scheme: SCHEMES["neo-dark"],
			renderer,
			onInput: input,
			onResize: resize,
		});
		open.push(handle);
		return { handle, host, input, resize, term: fakes.FakeTerminal.last };
	}

	it("reports typing as UTF-8 bytes and X10 mouse reports as raw bytes", () => {
		const { term, input } = setup();
		term.data("é");
		term.binary("\x1b[M\xff");
		expect(input.mock.calls.map(([bytes]) => [...bytes])).toEqual([
			[0xc3, 0xa9],
			[0x1b, 0x5b, 0x4d, 0xff],
		]);
	});

	it("forwards resizes, writes, resets and the read-only switch", () => {
		const { handle, term, resize } = setup();
		term.resize({ cols: 100, rows: 30 });
		expect(resize).toHaveBeenCalledWith({ cols: 100, rows: 30 });
		handle.write(new Uint8Array([65]));
		handle.reset();
		handle.setReadOnly(true);
		expect(term.written).toHaveLength(1);
		expect(term.resets).toBe(1);
		expect(term.options.disableStdin).toBe(true);
	});

	it("a write that throws does not reach the socket's message handler", () => {
		const { handle, term } = setup();
		term.write = () => {
			throw new Error("disposed");
		};
		expect(() => handle.write(new Uint8Array([65]))).not.toThrow();
	});

	it("applies the scheme to the terminal and to its host", () => {
		const { handle, host, term } = setup();
		expect(host.style.getPropertyValue("--t-bg")).toBe("#0a0a0a");
		handle.setScheme(SCHEMES["neo-light"]);
		expect(term.options.theme).toBe(SCHEMES["neo-light"].theme);
		expect(host.style.getPropertyValue("--t-bg")).toBe("#fbfbfc");
	});

	it("uses Unicode 11 widths so wide characters and emoji take two cells", () => {
		const { term } = setup();
		expect(term.addons.some((a) => a instanceof fakes.FakeUnicode11)).toBe(
			true,
		);
		expect(term.unicode.activeVersion).toBe("11");
		expect(term.options.allowProposedApi).toBe(true);
	});

	it("draws box lines and blocks itself, and falls back to icons from a bundled font", () => {
		const { term } = setup();
		expect(term.options.customGlyphs).toBe(true);
		const families = String(term.options.fontFamily);
		expect(families.indexOf("Geist Mono Variable")).toBeLessThan(
			families.indexOf("Symbols Nerd Font Mono"),
		);
		expect(families.indexOf("Symbols Nerd Font Mono")).toBeLessThan(
			families.indexOf("ui-monospace"),
		);
		expect(MONO).toBe(families);
	});

	it("takes OSC 52 itself: xterm.js neither copies nor answers it", () => {
		const { term } = setup();
		expect(term.oscHandlers.get(52)?.()).toBe(true);
	});

	it("uses the WebGL renderer, drops it on a lost context, and works without it", () => {
		fakes.FakeWebgl.fail = false;
		const { term } = setup();
		expect(term.addons.some((a) => a instanceof fakes.FakeWebgl)).toBe(true);
		expect(fakes.FakeWebgl.last.disposed).toBe(false);
		fakes.FakeWebgl.last.contextLoss();
		expect(fakes.FakeWebgl.last.disposed).toBe(true);

		fakes.FakeWebgl.fail = true;
		try {
			const { handle } = setup();
			handle.write(new Uint8Array([65]));
		} finally {
			fakes.FakeWebgl.fail = false;
		}
	});

	it("Standard never loads the GPU renderer, and the choice can be switched while the terminal is open", () => {
		fakes.FakeWebgl.all.length = 0;
		const { handle, term } = setup("standard");
		expect(fakes.FakeWebgl.all).toHaveLength(0);
		expect(term.addons.some((a) => a instanceof fakes.FakeWebgl)).toBe(false);
		handle.setRenderer("auto");
		expect(fakes.FakeWebgl.all).toHaveLength(1);
		expect(fakes.FakeWebgl.last.disposed).toBe(false);
		handle.setRenderer("standard");
		expect(fakes.FakeWebgl.last.disposed).toBe(true);
		handle.setRenderer("auto");
		expect(fakes.FakeWebgl.all).toHaveLength(2);
	});

	it("rebuilds the glyph cache and redraws when fonts load, the pixel ratio changes, the tab is shown again, and the size or scheme changes", () => {
		const fontListeners = new Map<string, () => void>();
		Object.defineProperty(document, "fonts", {
			value: {
				ready: new Promise(() => {}),
				load: () => Promise.resolve([]),
				addEventListener: (type: string, cb: () => void) =>
					fontListeners.set(type, cb),
				removeEventListener: (type: string) => fontListeners.delete(type),
			},
			configurable: true,
		});
		const ratio: { change?: () => void; query?: string }[] = [];
		vi.stubGlobal("matchMedia", (query: string) => {
			const entry: { change?: () => void; query?: string } = { query };
			ratio.push(entry);
			return {
				addEventListener: (_type: string, cb: () => void) => {
					entry.change = cb;
				},
				removeEventListener: () => {
					entry.change = undefined;
				},
			};
		});
		try {
			const { handle, term } = setup();
			const clears = () => term.atlasClears;
			const base = clears();

			fontListeners.get("loadingdone")?.();
			expect(clears()).toBe(base + 1);

			expect(ratio).toHaveLength(1);
			expect(ratio[0]?.query).toBe(
				`(resolution: ${window.devicePixelRatio}dppx)`,
			);
			ratio[0]?.change?.();
			expect(clears()).toBe(base + 2);
			// armed again for the next change
			expect(ratio).toHaveLength(2);

			document.dispatchEvent(new Event("visibilitychange"));
			expect(clears()).toBe(base + 3);
			Object.defineProperty(document, "visibilityState", {
				value: "hidden",
				configurable: true,
			});
			document.dispatchEvent(new Event("visibilitychange"));
			expect(clears()).toBe(base + 3);
			Reflect.deleteProperty(document, "visibilityState");

			handle.setFont(16);
			expect(clears()).toBe(base + 4);
			handle.setScheme(SCHEMES["neo-light"]);
			expect(clears()).toBe(base + 5);
			expect(term.refreshes.at(-1)).toEqual([0, term.rows - 1]);

			handle.dispose();
			expect(fontListeners.has("loadingdone")).toBe(false);
			document.dispatchEvent(new Event("visibilitychange"));
			expect(clears()).toBe(base + 5);
		} finally {
			Reflect.deleteProperty(document, "fonts");
			Reflect.deleteProperty(document, "visibilityState");
			vi.unstubAllGlobals();
		}
	});

	it("redraws the rows once after the glyph atlas grew, and brings the GPU renderer back after a lost context", () => {
		vi.useFakeTimers();
		try {
			fakes.FakeWebgl.all.length = 0;
			const { term } = setup();
			const first = fakes.FakeWebgl.last;
			first.atlasAdded();
			first.atlasAdded();
			expect(term.refreshes).toHaveLength(0);
			vi.advanceTimersByTime(250);
			expect(term.refreshes).toEqual([[0, term.rows - 1]]);

			first.contextLoss();
			expect(first.disposed).toBe(true);
			expect(fakes.FakeWebgl.all).toHaveLength(1);
			vi.advanceTimersByTime(1100);
			expect(fakes.FakeWebgl.all).toHaveLength(2);
			expect(fakes.FakeWebgl.last.disposed).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("downloads the icon font when the first icon is printed, once per file, and redraws", async () => {
		const load = vi.fn(() => Promise.resolve([]));
		Object.defineProperty(document, "fonts", {
			value: { load, ready: Promise.resolve() },
			configurable: true,
		});
		try {
			const { handle, term } = setup();
			const text = (value: string) => new TextEncoder().encode(value);
			handle.write(text("plain text only"));
			expect(load).not.toHaveBeenCalled();
			handle.write(text("branch \ue0a0 main"));
			handle.write(text("again \ue0b0"));
			expect(load).toHaveBeenCalledTimes(1);
			handle.write(text("md \u{f0001}"));
			expect(load).toHaveBeenCalledTimes(2);
			await vi.waitFor(() => expect(term.atlasClears).toBeGreaterThan(0));
		} finally {
			Reflect.deleteProperty(document, "fonts");
		}
	});

	it("opening a second terminal does not leave the first one with a stale glyph atlas (they share one)", () => {
		const first = setup();
		const before = first.term.atlasClears;
		// The second terminal's fonts-ready refit, a scheme or size change there, drops the shared atlas...
		const second = setup();
		second.handle.setScheme(SCHEMES["neo-light"]);
		// ...so the first one starts over as well, or its cells would point at slots that now hold other glyphs.
		expect(first.term.atlasClears).toBeGreaterThan(before);
		// A terminal on the DOM renderer has no atlas to keep in step.
		const dom = setup("standard");
		const domBefore = dom.term.atlasClears;
		first.handle.setScheme(SCHEMES["neo-dark"]);
		expect(dom.term.atlasClears).toBe(domBefore);
	});

	it("dispose releases the terminal", () => {
		const { handle, term } = setup();
		handle.dispose();
		expect(term.disposed).toBe(true);
	});

	it("paste goes through the terminal's own paste", () => {
		const { handle, term } = setup();
		handle.paste("/a/b ");
		expect(term.pasted).toEqual(["/a/b "]);
	});
});

describe("files pasted and dropped on the terminal", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
	});
	afterEach(() => vi.unstubAllGlobals());

	const png = () => new File([new Uint8Array([1, 2, 3])], "image.png");

	function setup(
		withFiles = true,
		onPictures?: XtermOptions["onPictures"],
		onPlainPictures?: () => void,
	) {
		const onFiles = vi.fn();
		const host = document.createElement("div");
		// xterm's own paste handler lives on a textarea inside the host.
		const textarea = document.createElement("textarea");
		host.append(textarea);
		const own = vi.fn();
		textarea.addEventListener("paste", own);
		document.body.append(host);
		const handle = createXterm(host, {
			fontSize: 14,
			scrollback: 5000,
			scheme: SCHEMES["neo-dark"],
			renderer: "standard",
			onInput: vi.fn(),
			onResize: vi.fn(),
			...(withFiles ? { onFiles } : {}),
			...(onPictures ? { onPictures } : {}),
			...(onPlainPictures ? { onPlainPictures } : {}),
		});
		return {
			handle,
			host,
			textarea,
			own,
			onFiles,
			term: fakes.FakeTerminal.last,
		};
	}

	/** A DOM event with the transfer object that jsdom does not have. */
	function transfer(
		type: "paste" | "drop" | "dragover",
		data: { files?: File[]; text?: string; html?: string; types?: string[] },
	) {
		const event = new Event(type, { bubbles: true, cancelable: true });
		const value = {
			files: data.files ?? [],
			items: [],
			types: data.types ?? (data.files?.length ? ["Files"] : ["text/plain"]),
			getData: (kind: string) =>
				kind === "text/plain"
					? (data.text ?? "")
					: kind === "text/html"
						? (data.html ?? "")
						: "",
			dropEffect: "none",
		};
		Object.defineProperty(
			event,
			type === "paste" ? "clipboardData" : "dataTransfer",
			{
				value,
			},
		);
		return { event, value };
	}

	it("a paste with a file is taken before xterm sees it and goes to onFiles", () => {
		const { textarea, own, onFiles, term } = setup();
		const file = png();
		const { event } = transfer("paste", { files: [file] });
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		expect(own).not.toHaveBeenCalled();
		expect(onFiles).toHaveBeenCalledTimes(1);
		expect(onFiles).toHaveBeenCalledWith([file]);
		expect(term.pasted).toEqual([]);
	});

	it("a paste of files and text uploads the files and also pastes the text", () => {
		const { textarea, onFiles, term } = setup();
		const { event } = transfer("paste", {
			files: [png()],
			text: "see attached",
		});
		textarea.dispatchEvent(event);
		expect(onFiles).toHaveBeenCalledTimes(1);
		expect(term.pasted).toEqual(["see attached"]);
	});

	it("text of a note with its pictures goes to onPictures, and xterm pastes none of it", () => {
		const onPictures = vi.fn();
		const { textarea, own, term } = setup(true, onPictures);
		const { event } = transfer("paste", {
			text: "a\n[Image: x]",
			html: '<img data-neo-image-line="1" src="data:image/png;base64,iVBORw0KGgo=">',
		});
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		expect(own).not.toHaveBeenCalled();
		expect(term.pasted).toEqual([]);
		expect(onPictures).toHaveBeenCalledTimes(1);
		expect(onPictures.mock.calls[0]?.[0].pictures).toHaveLength(1);
		expect(onPictures.mock.calls[0]?.[1]).toBe("a\n[Image: x]");
	});

	it("HTML without the mark is left to xterm, as before", () => {
		const onPictures = vi.fn();
		const { textarea, own } = setup(true, onPictures);
		const { event } = transfer("paste", { text: "a", html: "<p>a</p>" });
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(own).toHaveBeenCalledTimes(1);
		expect(onPictures).not.toHaveBeenCalled();
	});

	const MARKED =
		'<img data-neo-image-line="1" src="data:image/png;base64,iVBORw0KGgo=">';

	it("plain text that is the copy this tab remembers is pasted with its pictures", () => {
		const onPictures = vi.fn();
		const hint = vi.fn();
		const { textarea, own } = setup(true, onPictures, hint);
		rememberCopy("a\n[Image: x]", MARKED);
		// what Ctrl+Shift+V gives: the text alone, with the line endings of the system
		const { event } = transfer("paste", { text: "a\r\n[Image: x]" });
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		expect(own).not.toHaveBeenCalled();
		expect(onPictures.mock.calls[0]?.[0].pictures).toHaveLength(1);
		expect(hint).not.toHaveBeenCalled();
		forgetCopy();
	});

	it("picture lines without a remembered copy are pasted as ever, with a word about Shift+Insert", () => {
		const onPictures = vi.fn();
		const hint = vi.fn();
		const { textarea, own } = setup(true, onPictures, hint);
		rememberCopy("something else\n[Image: y]", MARKED);
		const { event } = transfer("paste", { text: "a\r\n[Image: x]\r\nb" });
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(own).toHaveBeenCalledTimes(1);
		expect(onPictures).not.toHaveBeenCalled();
		expect(hint).toHaveBeenCalledTimes(1);
		// no word for other text, nor for a paste that brought HTML (Shift+Insert would give the same)
		textarea.dispatchEvent(transfer("paste", { text: "[Image]: x" }).event);
		textarea.dispatchEvent(
			transfer("paste", { text: "[Image: x]", html: "<p>x</p>" }).event,
		);
		expect(hint).toHaveBeenCalledTimes(1);
		forgetCopy();
	});

	const picture = (name = "image.png") =>
		new File([new Uint8Array([1])], name, { type: "image/png" });

	it("text copied from a document or a web page, with its one picture, is a text paste", () => {
		const { textarea, own, onFiles, term } = setup();
		const { event } = transfer("paste", {
			files: [picture()],
			text: "A1\tB1",
			html: "<table><tr><td>A1</td><td>B1</td></tr></table>",
		});
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(own).toHaveBeenCalledTimes(1);
		expect(onFiles).not.toHaveBeenCalled();
		expect(term.pasted).toEqual([]);
	});

	it("an image file copied in a file manager (its name as the text) is uploaded and the name is not typed", () => {
		const { textarea, onFiles, term } = setup();
		const file = picture("Screenshot 2026-11-07.png");
		for (const text of [
			"Screenshot 2026-11-07.png",
			"Screenshot 2026-11-07",
			"/Users/user/Desktop/Screenshot 2026-11-07.png",
		]) {
			textarea.dispatchEvent(transfer("paste", { files: [file], text }).event);
		}
		// Also when the manager adds html.
		textarea.dispatchEvent(
			transfer("paste", {
				files: [file],
				text: "Screenshot 2026-11-07.png",
				html: "<span>Screenshot 2026-11-07.png</span>",
			}).event,
		);
		expect(onFiles).toHaveBeenCalledTimes(4);
		expect(term.pasted).toEqual([]);
	});

	it("a picture with unrelated text and no html is uploaded and the text pasted too (the safer default)", () => {
		const { textarea, onFiles, term } = setup();
		const { event } = transfer("paste", {
			files: [picture()],
			text: "some words",
		});
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		expect(onFiles).toHaveBeenCalledTimes(1);
		expect(term.pasted).toEqual(["some words"]);
	});

	it("text with a file that is not a picture, or with several files, still uploads", () => {
		const { textarea, onFiles } = setup();
		const pdf = new File([new Uint8Array([1])], "a.pdf", {
			type: "application/pdf",
		});
		textarea.dispatchEvent(
			transfer("paste", { files: [pdf], text: "a.pdf" }).event,
		);
		const image = (name: string) =>
			new File([new Uint8Array([1])], name, { type: "image/png" });
		textarea.dispatchEvent(
			transfer("paste", { files: [image("1.png"), image("2.png")], text: "x" })
				.event,
		);
		expect(onFiles).toHaveBeenCalledTimes(2);
	});

	it("a screenshot (a picture and no text) is uploaded", () => {
		const { textarea, onFiles } = setup();
		const picture = new File([new Uint8Array([1])], "image.png", {
			type: "image/png",
		});
		textarea.dispatchEvent(transfer("paste", { files: [picture] }).event);
		expect(onFiles).toHaveBeenCalledTimes(1);
	});

	it("a paste of text only is left exactly to xterm", () => {
		const { textarea, own, onFiles, term } = setup();
		const { event } = transfer("paste", { text: "echo hi" });
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(own).toHaveBeenCalledTimes(1);
		expect(onFiles).not.toHaveBeenCalled();
		expect(term.pasted).toEqual([]);
	});

	it("without an onFiles handler a paste with files is not touched either", () => {
		const { textarea, own } = setup(false);
		const { event } = transfer("paste", { files: [png()] });
		textarea.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(own).toHaveBeenCalledTimes(1);
	});

	it("a dragged file may be dropped; the drop goes to onFiles", () => {
		const { host, onFiles } = setup();
		const over = transfer("dragover", { types: ["Files"] });
		host.dispatchEvent(over.event);
		expect(over.event.defaultPrevented).toBe(true);
		expect(over.value.dropEffect).toBe("copy");
		const file = png();
		const drop = transfer("drop", { files: [file] });
		host.dispatchEvent(drop.event);
		expect(drop.event.defaultPrevented).toBe(true);
		expect(onFiles).toHaveBeenCalledWith([file]);
	});

	it("dragging or dropping text is not ours", () => {
		const { host, onFiles } = setup();
		const over = transfer("dragover", { types: ["text/plain"] });
		host.dispatchEvent(over.event);
		expect(over.event.defaultPrevented).toBe(false);
		const drop = transfer("drop", { text: "hello" });
		host.dispatchEvent(drop.event);
		expect(drop.event.defaultPrevented).toBe(false);
		expect(onFiles).not.toHaveBeenCalled();
	});

	it("after dispose nothing is taken any more", () => {
		const { handle, textarea, onFiles } = setup();
		handle.dispose();
		const { event } = transfer("paste", { files: [png()] });
		textarea.dispatchEvent(event);
		expect(onFiles).not.toHaveBeenCalled();
	});
});

describe("iconGlyphsIn", () => {
	const bytes = (text: string) => new TextEncoder().encode(text);
	it("sees Nerd Font and Powerline characters of both private-use areas", () => {
		expect(iconGlyphsIn(bytes("\ue0b0"))).toEqual({
			bmp: true,
			plane15: false,
		});
		expect(iconGlyphsIn(bytes("\uf120"))).toEqual({
			bmp: true,
			plane15: false,
		});
		expect(iconGlyphsIn(bytes("\u{f0001}"))).toEqual({
			bmp: false,
			plane15: true,
		});
	});
	it("ignores text, emoji, box drawing, CJK and the replacement character", () => {
		for (const text of [
			"plain",
			"\u2500\u2588",
			"日本語",
			"👩‍💻",
			"\ufffd",
			"\uff21",
			// plane 14: the England flag's tag characters and a variation selector share the 0xF3 lead byte
			"\u{1f3f4}\u{e0067}\u{e0062}\u{e007f}",
			"\u{e0100}",
		]) {
			expect(iconGlyphsIn(bytes(text))).toEqual({
				bmp: false,
				plane15: false,
			});
		}
	});
});
