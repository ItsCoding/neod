import type { TerminalSettings } from "@neo/shared";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import "./fonts.css";
import { recallCopy } from "@/lib/copied-pictures";
import type { Theme } from "@/lib/theme";
import { dragHasFiles, filesOf, namesFile } from "./paste-files";
import { notePaste } from "./paste-note";
import { createGpuRenderer, type RendererMode } from "./renderer";

export type SchemeId = TerminalSettings["scheme"];
export type Scheme = { label: string; dark: boolean; theme: ITheme };

/** Colour schemes of the click dummy (`terminal-data.js`). */
export const SCHEMES: Record<Exclude<SchemeId, "auto">, Scheme> = {
	"neo-dark": {
		label: "neod dark",
		dark: true,
		theme: {
			background: "#0a0a0a",
			foreground: "#e6e6e6",
			cursor: "#ededed",
			cursorAccent: "#0a0a0a",
			selectionBackground: "rgba(79,149,255,.38)",
			black: "#2a2a2a",
			red: "#ff6369",
			green: "#3fc57a",
			yellow: "#f5a524",
			blue: "#5aa0ff",
			magenta: "#c792ea",
			cyan: "#4dd0e1",
			white: "#d4d4d4",
			brightBlack: "#6b6b6b",
			brightRed: "#ff8a8e",
			brightGreen: "#6fe3a0",
			brightYellow: "#ffc861",
			brightBlue: "#8ab9ff",
			brightMagenta: "#dcb3f5",
			brightCyan: "#86e4ef",
			brightWhite: "#ffffff",
		},
	},
	"neo-light": {
		label: "neod light",
		dark: false,
		theme: {
			background: "#fbfbfc",
			foreground: "#1b1b1d",
			cursor: "#1b1b1d",
			cursorAccent: "#fbfbfc",
			selectionBackground: "rgba(11,99,229,.22)",
			black: "#1b1b1d",
			red: "#c62a30",
			green: "#12853f",
			yellow: "#9a5b00",
			blue: "#0b57cf",
			magenta: "#7b34d8",
			cyan: "#0b7285",
			white: "#8a8a90",
			brightBlack: "#6e6e75",
			brightRed: "#e0393f",
			brightGreen: "#16a05a",
			brightYellow: "#b86e00",
			brightBlue: "#2a74ee",
			brightMagenta: "#9150f0",
			brightCyan: "#0e8aa0",
			brightWhite: "#3a3a3f",
		},
	},
	solarized: {
		label: "Solarized dark",
		dark: true,
		theme: {
			background: "#002b36",
			foreground: "#93a1a1",
			cursor: "#93a1a1",
			cursorAccent: "#002b36",
			selectionBackground: "rgba(38,139,210,.4)",
			black: "#073642",
			red: "#dc322f",
			green: "#859900",
			yellow: "#b58900",
			blue: "#268bd2",
			magenta: "#d33682",
			cyan: "#2aa198",
			white: "#eee8d5",
			brightBlack: "#586e75",
			brightRed: "#cb4b16",
			brightGreen: "#a2b800",
			brightYellow: "#d3a000",
			brightBlue: "#4ba3e6",
			brightMagenta: "#6c71c4",
			brightCyan: "#43b8ae",
			brightWhite: "#fdf6e3",
		},
	},
	/**
	 * "One Dark Pro Darker" of the VS Code extension One Dark Pro (Binaryify/OneDark-Pro, themes/OneDark-Pro-darker.json,
	 * MIT): the `terminal.*` colours of that file; the cursor is its `editorCursor.foreground`. The selection is the file's
	 * `terminal.selectionBackground` (#abb2bf at 19% opacity).
	 */
	"one-dark-darker": {
		label: "One Dark Darker",
		dark: true,
		theme: {
			background: "#23272e",
			foreground: "#abb2bf",
			cursor: "#528bff",
			cursorAccent: "#23272e",
			selectionBackground: "#abb2bf30",
			black: "#3f4451",
			red: "#e05561",
			green: "#8cc265",
			yellow: "#d18f52",
			blue: "#4aa5f0",
			magenta: "#c162de",
			cyan: "#42b3c2",
			white: "#d7dae0",
			brightBlack: "#4f5666",
			brightRed: "#ff616e",
			brightGreen: "#a5e075",
			brightYellow: "#f0a45d",
			brightBlue: "#4dc4ff",
			brightMagenta: "#de73ff",
			brightCyan: "#4cd1e0",
			brightWhite: "#e6e6e6",
		},
	},
};

export const SCHEME_OPTIONS: { id: SchemeId; label: string }[] = [
	{ id: "auto", label: "neod (follows theme)" },
	{ id: "neo-dark", label: SCHEMES["neo-dark"].label },
	{ id: "neo-light", label: SCHEMES["neo-light"].label },
	{ id: "solarized", label: SCHEMES.solarized.label },
	{ id: "one-dark-darker", label: SCHEMES["one-dark-darker"].label },
];

/** `auto` follows the app theme. */
export const resolveScheme = (id: SchemeId, theme: Theme): Scheme =>
	SCHEMES[id === "auto" ? (theme === "light" ? "neo-light" : "neo-dark") : id];

export const FONT_MIN = 11;
export const FONT_MAX = 20;

/** A line that stands for a picture in text copied from a note. */
const PICTURE_LINE = /^\[Image: [^[\]\r\n]*\]\r?$/m;

export type XtermOptions = {
	fontSize: number;
	scrollback: number;
	scheme: Scheme;
	/** This browser's renderer choice. */
	renderer: RendererMode;
	/** Bytes the owner typed or pasted. */
	onInput: (bytes: Uint8Array) => void;
	onResize: (size: { cols: number; rows: number }) => void;
	/**
	 * Files pasted (a clipboard with files, such as a screenshot) or dropped on the terminal. The terminal does nothing
	 * with them itself (it can only paste text); the owner uploads them. A paste without files is xterm's, as before.
	 */
	onFiles?: (files: File[]) => void;
	/** Pasted text of a note that brings its pictures (paste-note.ts): the owner uploads them and types the text. */
	onPictures?: (
		note: NonNullable<ReturnType<typeof notePaste>>,
		text: string,
	) => void;
	/** Plain text with `[Image: ...]` lines was pasted, and this tab has no pictures for it. The paste goes on as ever. */
	onPlainPictures?: () => void;
};

export type XtermHandle = {
	write: (bytes: Uint8Array) => void;
	/** Pastes text as the terminal's own paste does: bracketed when the program asked for it. Nothing on a read-only terminal. */
	paste: (text: string) => void;
	reset: () => void;
	size: () => { cols: number; rows: number };
	focus: () => void;
	setFont: (px: number) => void;
	setScheme: (scheme: Scheme) => void;
	setRenderer: (mode: RendererMode) => void;
	/** A mirror cannot type. */
	setReadOnly: (readOnly: boolean) => void;
	dispose: () => void;
};

/**
 * The main mono font, then the icon font (Nerd Font and Powerline private-use glyphs, loaded from the panel's own origin
 * only when such a glyph is first used; see fonts.css), then the system's.
 */
export const MONO =
	'"Geist Mono Variable", "Symbols Nerd Font Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';

/** The family the icon font files are declared under (fonts.css). */
const ICON_FONT = '"Symbols Nerd Font Mono"';

/**
 * Whether the bytes (UTF-8) hold a character from the private-use areas that the icon font covers: U+E000..U+F8FF (lead
 * byte 0xEE, or 0xEF followed by 0x80..0xA3) and U+F0000.. (0xF3 followed by 0xB0..0xBF). Cheap; a false positive only
 * downloads the font early, and an icon cut in two by a chunk boundary is seen the next time one is printed.
 */
export function iconGlyphsIn(bytes: Uint8Array): {
	bmp: boolean;
	plane15: boolean;
} {
	let bmp = bytes.includes(0xee);
	if (!bmp && bytes.includes(0xef)) {
		for (let i = 0; i < bytes.length - 1; i++) {
			const next = bytes[i + 1] as number;
			if (bytes[i] === 0xef && next >= 0x80 && next <= 0xa3) {
				bmp = true;
				break;
			}
		}
	}
	let plane15 = false;
	if (bytes.includes(0xf3)) {
		// U+F0000..U+FFFFF is F3 B0..BF; F3 80..AF is plane 14 (tag characters, variation selectors), not ours.
		for (let i = 0; i < bytes.length - 1; i++) {
			const next = bytes[i + 1] as number;
			if (bytes[i] === 0xf3 && next >= 0xb0 && next <= 0xbf) {
				plane15 = true;
				break;
			}
		}
	}
	return { bmp, plane15 };
}

/** The only place that talks to xterm.js: a terminal in `host` that fits it and reports what the owner types. */
export function createXterm(
	host: HTMLElement,
	options: XtermOptions,
): XtermHandle {
	const term = new Terminal({
		fontFamily: MONO,
		fontSize: options.fontSize,
		lineHeight: 1.28,
		scrollback: options.scrollback,
		cursorBlink: true,
		theme: options.scheme.theme,
		drawBoldTextInBrightColors: false,
		macOptionIsMeta: true,
		// Box drawing, block elements, braille and Powerline arrows are drawn by xterm itself (GPU renderer).
		customGlyphs: true,
		// Needed for `term.unicode` (the Unicode 11 widths below).
		allowProposedApi: true,
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	// Wide characters and emoji take two cells, like in the programs that print them (Unicode 11 widths).
	term.loadAddon(new Unicode11Addon());
	term.unicode.activeVersion = "11";
	// xterm.js does nothing with OSC 52 on its own (no clipboard addon is loaded); say so explicitly. The server leaves the
	// sequence in the stream (it only reads a copy of it for the clipboard history), so this handler is what makes sure the
	// terminal neither writes the clipboard itself nor ever answers a read request.
	term.parser.registerOscHandler(52, () => true);
	term.open(host);
	// The GPU renderer draws the custom glyphs and keeps wide cells exact. A browser or machine without WebGL2, a lost
	// context, or the owner's "Standard" choice means the DOM renderer (the addon puts it back when it is disposed).
	const gpu = createGpuRenderer(term, () => new WebglAddon());
	if (options.renderer === "auto") gpu.enable();
	host.style.setProperty("--t-bg", options.scheme.theme.background ?? "");

	const encoder = new TextEncoder();
	term.onData((data) => options.onInput(encoder.encode(data)));
	// Binary-mode input (X10 mouse reports) carries raw bytes in a string.
	term.onBinary((data) =>
		options.onInput(Uint8Array.from(data, (char) => char.charCodeAt(0))),
	);
	term.onResize(({ cols, rows }) => options.onResize({ cols, rows }));

	// Capture phase on the host, so this runs before xterm's own paste handler on its textarea. A paste with files
	// uploads them; its text (if any) is pasted as it would have been. A paste without files is left alone entirely.
	const onPaste = (event: ClipboardEvent) => {
		if (options.onPictures) {
			const html = event.clipboardData?.getData("text/html") ?? "";
			const pasted = event.clipboardData?.getData("text/plain") ?? "";
			// Ctrl+Shift+V brings the text alone: the pictures of a copy made in this tab are remembered.
			const kept = recallCopy(pasted);
			const note = notePaste(html) ?? notePaste(kept ?? "");
			if (note) {
				event.preventDefault();
				event.stopPropagation();
				options.onPictures(note, pasted);
				return;
			}
			if (html === "" && kept === null && PICTURE_LINE.test(pasted))
				options.onPlainPictures?.();
		}
		const files = filesOf(event.clipboardData);
		if (files.length === 0 || !options.onFiles) return;
		const data = event.clipboardData;
		const text = data?.getData("text/plain") ?? "";
		const first = files[0];
		// A copied file (Finder, Explorer) comes with its own name as the text: the name is not pasted, the file is uploaded.
		const isName =
			first !== undefined && text !== "" && namesFile(text, first.name);
		// Text copied from a spreadsheet, a document or a web page comes with one picture of itself next to the text, and
		// as text/html: that is a text paste. Text without html next to a picture is not recognisable as such, so the file
		// is uploaded (and the text pasted too); a screenshot has no text and is uploaded.
		const html = data?.getData("text/html") ?? "";
		if (
			text !== "" &&
			html !== "" &&
			!isName &&
			files.length === 1 &&
			first !== undefined &&
			first.type.startsWith("image/")
		) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		if (text !== "" && !isName) term.paste(text);
		options.onFiles(files);
	};
	const onDragOver = (event: DragEvent) => {
		if (!options.onFiles || !dragHasFiles(event.dataTransfer)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
	};
	const onDrop = (event: DragEvent) => {
		const files = filesOf(event.dataTransfer);
		if (files.length === 0 || !options.onFiles) return;
		event.preventDefault();
		event.stopPropagation();
		options.onFiles(files);
	};
	host.addEventListener("paste", onPaste, true);
	host.addEventListener("dragover", onDragOver);
	host.addEventListener("drop", onDrop);

	let disposed = false;
	const doFit = () => {
		if (disposed || !host.clientWidth || !host.clientHeight) return;
		try {
			fit.fit();
		} catch {
			// not laid out yet
		}
	};
	let debounce: ReturnType<typeof setTimeout> | undefined;
	const observer = new ResizeObserver(() => {
		clearTimeout(debounce);
		debounce = setTimeout(doFit, 100);
	});
	observer.observe(host);
	doFit();
	// The cell size changes once the mono font is in; the GPU renderer's glyph cache was made with the old one.
	const refit = () => {
		if (disposed) return;
		gpu.repaint();
		doFit();
	};
	void document.fonts?.ready.then(refit);
	// Every font that finishes loading later (the icon font, a further subset of the mono font) changes what glyphs look like.
	document.fonts?.addEventListener?.("loadingdone", refit);
	// Moving the window to another screen or zooming changes the pixel ratio, and with it the size of every cached glyph.
	let pixelRatio: MediaQueryList | undefined;
	const watchPixelRatio = () => {
		if (typeof matchMedia !== "function") return;
		pixelRatio = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
		pixelRatio.addEventListener?.("change", onPixelRatio, { once: true });
	};
	const onPixelRatio = () => {
		if (disposed) return;
		refit();
		watchPixelRatio();
	};
	watchPixelRatio();
	// A tab that was in the background (or a machine that slept) can come back with a damaged glyph texture.
	const onVisible = () => {
		if (document.visibilityState === "visible") refit();
	};
	document.addEventListener("visibilitychange", onVisible);
	// The icon font is downloaded when the first icon shows up (a canvas does not trigger it by itself).
	const requested = { bmp: false, plane15: false };
	const loadIcons = (bytes: Uint8Array) => {
		if (requested.bmp && requested.plane15) return;
		const found = iconGlyphsIn(bytes);
		const samples: string[] = [];
		if (found.bmp && !requested.bmp) samples.push("\u{e0b0}");
		if (found.plane15 && !requested.plane15) samples.push("\u{f0001}");
		requested.bmp ||= found.bmp;
		requested.plane15 ||= found.plane15;
		for (const sample of samples) {
			void document.fonts
				?.load(`${term.options.fontSize ?? 14}px ${ICON_FONT}`, sample)
				.then(refit, () => {});
		}
	};

	return {
		write(bytes) {
			// A throw here (a disposed terminal, a renderer that lost its context) must not end the socket's message handler.
			try {
				loadIcons(bytes);
				term.write(bytes);
			} catch {
				// the next hello redraws the screen
			}
		},
		paste: (text) => term.paste(text),
		reset: () => term.reset(),
		size: () => ({ cols: term.cols, rows: term.rows }),
		focus: () => term.focus(),
		setFont(px) {
			term.options.fontSize = px;
			doFit();
			gpu.repaint();
		},
		setScheme(scheme) {
			term.options.theme = scheme.theme;
			host.style.setProperty("--t-bg", scheme.theme.background ?? "");
			gpu.repaint();
		},
		setRenderer(mode) {
			if (mode === "auto") gpu.enable();
			else gpu.disable();
			gpu.repaint();
		},
		setReadOnly(readOnly) {
			term.options.disableStdin = readOnly;
			term.options.cursorBlink = !readOnly;
		},
		dispose() {
			disposed = true;
			clearTimeout(debounce);
			host.removeEventListener("paste", onPaste, true);
			host.removeEventListener("dragover", onDragOver);
			host.removeEventListener("drop", onDrop);
			observer.disconnect();
			document.fonts?.removeEventListener?.("loadingdone", refit);
			pixelRatio?.removeEventListener?.("change", onPixelRatio);
			document.removeEventListener("visibilitychange", onVisible);
			gpu.dispose();
			term.dispose();
		},
	};
}
