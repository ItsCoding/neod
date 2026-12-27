// The drawing of a diagram: asked from the worker, one at a time and with a limit of time, cleaned, and remembered.

import { NOT_LOADED } from "./formula";

export const DRAW_LIMIT_MS = 5000;
/** For the worker to be fetched and started, once. */
const LOAD_LIMIT_MS = 30_000;
const KEPT = 100;

export type Theme = "light" | "dark";
export type Drawing =
	| { ok: true; svg: string; width: number }
	| { ok: false; reason: string; line?: number };

const NOT_MADE = "The drawing could not be made.";
const FAILED: Drawing = { ok: false, reason: NOT_MADE };

/** CSS escapes written out, so that `u\72l(` reads as what it is. */
const unescaped = (css: string) =>
	css.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|([^\n]))/g, (_, hex, one) =>
		hex ? String.fromCodePoint(Number.parseInt(hex, 16) % 0x110000) : one,
	);

/** `url(...)` of anything but a part of the drawing itself. */
const OUTSIDE_URL = /url\(\s*(?!\s|["']?#)[^)]*\)?/gi;
const IMAGE_SET = /(?:-webkit-)?image-set\s*\((?:[^()]|\([^()]*\))*\)?/gi;
const tidyCss = (css: string) =>
	unescaped(css)
		.replace(/@import[^;]*;?/gi, "")
		// names a picture by a bare text, without `url(`: gone with all its brackets
		.replace(IMAGE_SET, "none")
		.replace(OUTSIDE_URL, "none");

const SVG = "http://www.w3.org/2000/svg";

const DROPPED = new Set(
	[
		"script",
		"foreignObject",
		"image",
		"feImage",
		"iframe",
		"object",
		"embed",
		"animate",
		"set",
	].map((name) => name.toLowerCase()),
);

/** The drawing without anything that acts or names something outside itself; "" for a text that is no drawing. */
export function cleanSvg(source: string): string {
	const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
	const root = parsed.documentElement;
	if (root.localName !== "svg" || parsed.querySelector("parsererror"))
		return "";
	for (const element of [root, ...root.querySelectorAll("*")]) {
		// An element of another language (XHTML in an SVG) loads and does things of its own.
		if (
			element.namespaceURI !== SVG ||
			DROPPED.has(element.localName.toLowerCase())
		) {
			element.remove();
			continue;
		}
		for (const { name, localName, value, namespaceURI } of [
			...element.attributes,
		]) {
			const remove = () => element.removeAttributeNS(namespaceURI, localName);
			if (name.startsWith("on")) remove();
			else if (localName === "href") {
				if (!value.startsWith("#")) remove();
			} else if (localName === "style")
				element.setAttribute(name, tidyCss(value));
			else if (tidyCss(value) !== unescaped(value)) remove();
		}
		if (element.localName === "style")
			element.textContent = tidyCss(element.textContent ?? "");
	}
	// A picture needs a size of its own; "100%" is none.
	const [, , width, height] = (root.getAttribute("viewBox") ?? "")
		.split(/[\s,]+/)
		.map(Number);
	if (width && height && width > 0 && height > 0) {
		root.setAttribute("width", String(width));
		root.setAttribute("height", String(height));
		// The colours of the drawing are variables that the root carries; only what says how large it is goes.
		const rest = (root.getAttribute("style") ?? "")
			.split(";")
			.filter((part) => !/^\s*(max-|min-)?(width|height)\s*:/i.test(part))
			.join(";")
			.trim();
		if (rest) root.setAttribute("style", rest);
		else root.removeAttribute("style");
	}
	return new XMLSerializer().serializeToString(root);
}

type Answer = {
	id?: number;
	ready?: boolean;
	svg?: string;
	width?: number;
	error?: string;
	line?: number;
	/** A part of the worker could not be fetched. */
	notLoaded?: boolean;
};

export function createDrawer(start: () => Worker) {
	const known = new Map<string, Promise<Drawing>>();
	let worker: Worker | null = null;
	let ready = false;
	let asked = 0;
	let last: Promise<unknown> = Promise.resolve();

	const end = () => {
		worker?.terminate();
		worker = null;
		ready = false;
	};

	const ask = (text: string, theme: Theme) =>
		new Promise<Drawing>((resolve) => {
			const id = ++asked;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const done = (drawing: Drawing) => {
				clearTimeout(timer);
				resolve(drawing);
			};
			const limit = (ms: number, reason: string) => {
				clearTimeout(timer);
				timer = setTimeout(() => {
					end();
					done({ ok: false, reason });
				}, ms);
			};
			const drawLimit = () =>
				limit(DRAW_LIMIT_MS, "Drawing it takes too long.");
			try {
				worker ??= start();
				worker.onerror = () => {
					// Before it said it is there: it could not be fetched.
					const fault = ready
						? FAILED
						: { ok: false as const, reason: NOT_LOADED };
					end();
					done(fault);
				};
				worker.onmessage = ({ data }: MessageEvent<Answer>) => {
					if (data.ready) {
						ready = true;
						drawLimit();
						return;
					}
					if (data.id !== id) return;
					ready = true;
					if (data.notLoaded) {
						// The browser keeps a failed fetch for as long as the worker lives.
						end();
						done({ ok: false, reason: NOT_LOADED });
						return;
					}
					const svg = data.svg ? cleanSvg(data.svg) : "";
					if (svg) done({ ok: true, svg, width: data.width ?? 0 });
					else
						done({
							ok: false,
							reason: data.error ?? NOT_MADE,
							...(data.line === undefined ? {} : { line: data.line }),
						});
				};
				if (ready) drawLimit();
				else limit(LOAD_LIMIT_MS, NOT_LOADED);
				worker.postMessage({ id, text, theme });
			} catch {
				end();
				done(FAILED);
			}
		});

	return (text: string, theme: Theme): Promise<Drawing> => {
		const key = `${theme}\n${text}`;
		const before = known.get(key);
		if (before) return before;
		const next = last.then(() => ask(text, theme));
		last = next;
		known.set(key, next);
		if (known.size > KEPT) known.delete(known.keys().next().value as string);
		// A fault of the moment (no network for the worker) is asked again.
		void next.then((drawing) => {
			if (!drawing.ok && [NOT_MADE, NOT_LOADED].includes(drawing.reason))
				known.delete(key);
		});
		return next;
	};
}

const worker = () =>
	new Worker(new URL("./diagram-worker.ts", import.meta.url), {
		type: "module",
	});

export const drawDiagram = createDrawer(worker);
/** The same for the diagrams of a chat: a queue of its own, so that one that hangs there holds up none in Notes. */
export const drawAnswerDiagram = createDrawer(worker);
