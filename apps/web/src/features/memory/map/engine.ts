import type { MapNode } from "@neo/shared";
import {
	approach,
	around,
	type Camera,
	clamp,
	type Size,
	toScreen,
	towards,
	zoomAt,
} from "./camera";
import {
	type DrawPlan,
	drawPlan,
	fitDots,
	hitTest,
	labelFont,
	type Palette,
	paint,
	readPalette,
} from "./canvas";
import type { Box } from "./labels";
import { isMonth, type MapIndex, nameOf } from "./model";

// The living part of the map: the camera, the pointer, the keys, and a frame when something moves. Nothing moves by
// itself, so an idle map draws nothing.

export interface EngineScene {
	index: MapIndex;
	selected: string | null;
	results: ReadonlySet<string> | null;
	inside: ReadonlyMap<string, number>;
	open: readonly string[];
	/** Changes when the filters do: then everything is brought into view again. */
	frameKey: string;
}

export interface EngineOn {
	pick(id: string | null, by: "pointer" | "keys"): void;
	open(id: string): void;
	openBubble(id: string): void;
	closeGroups(): void;
	say(text: string): void;
}

export interface EngineEnv {
	reducedMotion(): boolean;
	/** The card beside the chosen dot, when there is one. */
	card(): HTMLElement | null;
	/** A phone: the card lies at the bottom, and a finger is coarser than a mouse. */
	sheet(): boolean;
}

/** What the camera was last asked to show; kept until the owner moves the view themself. */
type Want =
	| { kind: "all" }
	| { kind: "selected"; id: string }
	| { kind: "bubble"; id: string };

const FALLBACK: Size = { w: 800, h: 600 };
const DOUBLE_MS = 400;

export class MapEngine {
	private scene: EngineScene | null = null;
	private cam: Camera = { x: 0, y: 0, k: 1 };
	private target: Camera = this.cam;
	private placed = false;
	private want: Want | null = null;
	private size: Size = FALLBACK;
	private dpr = 1;
	/** Whether the canvas was given its size yet. */
	private sized = false;
	private hover: string | null = null;
	private ring: string | null = null;
	private frame = 0;
	private last = 0;
	/** Dots on their way in. */
	private moving = new Map<string, { x: number; y: number; a: number }>();
	private palette: Palette;
	private family: string;
	private widths = new Map<string, number>();
	private readonly ctx: CanvasRenderingContext2D | null;
	private pointers = new Map<number, [number, number]>();
	private press: { at: [number, number]; moved: boolean } | null = null;
	private pinch = 0;
	private lastPress = { t: -DOUBLE_MS, x: 0, y: 0, picked: "" };
	private readonly off: (() => void)[] = [];

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly host: HTMLElement,
		private readonly on: EngineOn,
		private readonly env: EngineEnv,
	) {
		this.ctx = canvas.getContext("2d");
		this.palette = readPalette(host);
		this.family = this.fontFamily();
		const listen = <K extends keyof HTMLElementEventMap>(
			type: K,
			run: (event: HTMLElementEventMap[K]) => void,
			options?: AddEventListenerOptions,
		) => {
			canvas.addEventListener(type, run, options);
			this.off.push(() => canvas.removeEventListener(type, run, options));
		};
		listen("pointerdown", (e) => this.down(e));
		listen("pointermove", (e) => this.move(e));
		listen("pointerup", (e) => this.up(e));
		listen("pointercancel", (e) => this.up(e));
		listen("pointerleave", () => this.setHover(null));
		listen("keydown", (e) => this.key(e));
		// the key line shows while the drawing has the keyboard: names make room for it
		listen("focus", () => this.wake());
		listen("blur", () => this.wake());
		listen(
			"wheel",
			(e) => {
				e.preventDefault();
				this.zoom(Math.exp(-e.deltaY * 0.0016), this.local(e));
			},
			{ passive: false },
		);
		if (typeof ResizeObserver !== "undefined") {
			const observer = new ResizeObserver(() => this.resize());
			observer.observe(host);
			this.off.push(() => observer.disconnect());
		}
		// the theme can change while the map is open
		const theme = new MutationObserver(() => {
			this.palette = readPalette(host);
			this.wake();
		});
		theme.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme"],
		});
		this.off.push(() => theme.disconnect());
		// widths measured before the font arrived are wrong
		document.fonts?.ready.then(() => {
			this.widths.clear();
			this.wake();
		});
		this.resize();
	}

	destroy(): void {
		cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.scene = null;
		for (const off of this.off) off();
	}

	update(next: EngineScene): void {
		const before = this.scene;
		this.scene = next;
		const chosen = () =>
			next.selected
				? ({ kind: "selected", id: next.selected } as const)
				: ({ kind: "all" } as const);
		if (!before) this.want = chosen();
		else if (next.frameKey !== before.frameKey) this.want = chosen();
		else if (next.selected !== before.selected)
			this.want = next.selected
				? { kind: "selected", id: next.selected }
				: null;
		else {
			const added = next.open.filter((id) => !before.open.includes(id));
			const last = added.at(-1);
			// a bubble opened to reveal the chosen item keeps that wish
			const revealing =
				this.want?.kind === "selected" && !before.index.byId.has(this.want.id);
			if (last && !revealing) this.want = { kind: "bubble", id: last };
			else if (next.open.length < before.open.length && !next.selected)
				this.want = { kind: "all" };
		}
		if (before && before.index !== next.index) this.enter(before.index);
		if (this.ring && !next.index.byId.has(this.ring)) this.ring = null;
		this.frameWanted();
		this.wake();
	}

	/** New dots come out of the bubble that held them. */
	private enter(before: MapIndex) {
		this.moving.clear();
		if (this.env.reducedMotion()) return;
		for (const node of this.scene?.index.map.nodes ?? []) {
			if (before.byId.has(node.id)) continue;
			const from = before.byId.get(`g_${node.project ?? "none"}`) ?? node;
			this.moving.set(node.id, { x: from.x, y: from.y, a: 0 });
		}
	}

	private frameWanted() {
		const { scene, want } = this;
		if (!scene || !want) return;
		const { index } = scene;
		let next: Camera | null = null;
		if (want.kind === "all") next = fitDots(index, index.map.nodes, this.size);
		else if (want.kind === "selected") {
			const node = index.byId.get(want.id);
			if (!node) return;
			const project = node.kind === "project";
			const others = project
				? index.map.nodes.filter((n) => n.project === node.project)
				: [...(index.near.get(node.id)?.keys() ?? [])].map(
						(id) => index.byId.get(id) as MapNode,
					);
			next = around(node, others, this.size, {
				project,
				// the card of a phone covers the bottom
				low: this.env.sheet() ? 150 : 0,
			});
		} else {
			// an opened bubble: what it held is now there as dots, of its project and, for a month, of its time
			const key = want.id.slice(2, isMonth(want.id) ? -7 : undefined);
			const month = isMonth(want.id) ? want.id.slice(-6) : null;
			const its = index.map.nodes.filter(
				(n) =>
					(n.project ?? "none") === key &&
					(!month ||
						(n.date !== undefined &&
							new Date(n.date).toISOString().slice(0, 7).replace("-", "") ===
								month)),
			);
			next = fitDots(index, its, this.size, 1.8);
		}
		if (!next) return;
		this.target = next;
		if (!this.placed || this.env.reducedMotion()) this.cam = next;
		this.placed = true;
	}

	resize(): void {
		const { clientWidth, clientHeight } = this.host;
		// a minimised window has no size: the view waits as it is
		if (this.sized && (!clientWidth || !clientHeight)) return;
		const w = clientWidth || FALLBACK.w;
		const h = clientHeight || FALLBACK.h;
		this.dpr = window.devicePixelRatio || 1;
		if (this.sized && w === this.size.w && h === this.size.h) {
			this.wake();
			return;
		}
		const first = !this.sized;
		this.sized = true;
		this.size = { w, h };
		this.canvas.width = Math.round(w * this.dpr);
		this.canvas.height = Math.round(h * this.dpr);
		this.frameWanted();
		if (first) this.cam = this.target;
		this.wake();
	}

	zoom(
		factor: number,
		at: [number, number] = [this.size.w / 2, this.size.h / 2],
	) {
		this.target = zoomAt(this.target, factor, at[0], at[1], this.size);
		this.want = null;
		this.wake();
	}

	/** Everything into view. */
	fit(): void {
		this.want = { kind: "all" };
		this.frameWanted();
		this.wake();
	}

	private fontFamily() {
		return (
			getComputedStyle(this.host).getPropertyValue("--font-sans").trim() ||
			"sans-serif"
		);
	}

	private measure = (text: string, strong: boolean) => {
		const key = `${strong ? 1 : 0}${text}`;
		let width = this.widths.get(key);
		if (width === undefined) {
			if (this.ctx) this.ctx.font = labelFont(this.family, strong);
			width = this.ctx?.measureText(text).width ?? text.length * 6;
			if (this.widths.size > 4000) this.widths.clear();
			this.widths.set(key, width);
		}
		return width;
	};

	/** What lies over the drawing. */
	private reserved(): Box[] {
		const origin = this.canvas.getBoundingClientRect();
		return [...this.host.querySelectorAll("[data-map-reserve]")].flatMap(
			(el) => {
				const b = el.getBoundingClientRect();
				return b.width && b.height
					? [
							[
								b.left - origin.left,
								b.top - origin.top,
								b.right - origin.left,
								b.bottom - origin.top,
							] as Box,
						]
					: [];
			},
		);
	}

	private plan(): DrawPlan | null {
		const { scene } = this;
		if (!scene) return null;
		return drawPlan(
			{ ...scene, hover: this.hover, ring: this.ring },
			{
				cam: this.cam,
				size: this.size,
				measure: this.measure,
				reserved: this.reserved(),
				at: (id) => this.moving.get(id),
			},
		);
	}

	private wake() {
		this.frame ||= requestAnimationFrame((time) => this.tick(time));
	}

	private tick(time: number) {
		this.frame = 0;
		if (!this.scene) return;
		const dt = this.last ? Math.min(0.05, (time - this.last) / 1000) : 0.016;
		this.last = time;
		const reduced = this.env.reducedMotion();
		const step = approach(this.cam, this.target, dt, reduced);
		this.cam = step.cam;
		let moving = step.moving;
		const e = reduced ? 1 : 1 - Math.exp(-dt * 8);
		for (const [id, at] of this.moving) {
			const node = this.scene.index.byId.get(id);
			if (
				!node ||
				(Math.hypot(node.x - at.x, node.y - at.y) * this.cam.k < 0.5 &&
					at.a > 0.98)
			) {
				this.moving.delete(id);
				continue;
			}
			at.x += (node.x - at.x) * e;
			at.y += (node.y - at.y) * e;
			at.a += (1 - at.a) * e;
			moving = true;
		}
		const plan = this.plan();
		if (plan) {
			if (this.ctx) {
				this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
				paint(this.ctx, plan, this.palette, this.family, this.size);
			}
			this.placeCard();
		}
		if (moving) this.wake();
		else this.last = 0;
	}

	/** Beside the chosen dot: right of it, else left, else under or over it. It never covers its own dot. */
	private placeCard() {
		const card = this.env.card();
		if (!card) return;
		const node = this.scene?.selected
			? this.scene.index.byId.get(this.scene.selected)
			: undefined;
		if (!node || this.env.sheet()) {
			card.style.left = "";
			card.style.top = "";
			return;
		}
		const [x, y] = toScreen(this.cam, this.size, node.x, node.y);
		const { w: W, h: H } = this.size;
		const w = card.offsetWidth;
		const h = card.offsetHeight;
		let left = x + 22;
		let top = y - h / 2;
		if (left + w > W - 8) left = x - w - 22;
		if (left < 8) {
			left = x - w / 2;
			top = y + 34 + h < H - 8 ? y + 34 : y - h - 20;
		}
		card.style.left = `${clamp(left, 8, Math.max(8, W - w - 8))}px`;
		card.style.top = `${clamp(top, 8, Math.max(8, H - h - 8))}px`;
	}

	// ---- pointer

	private local(e: { clientX: number; clientY: number }): [number, number] {
		const box = this.canvas.getBoundingClientRect();
		return [e.clientX - box.left, e.clientY - box.top];
	}

	private hit(at: [number, number]) {
		const plan = this.plan();
		return plan ? hitTest(plan, at[0], at[1], this.size.w < 500) : null;
	}

	private setHover(id: string | null) {
		if (id === this.hover) return;
		this.hover = id;
		this.wake();
	}

	private down(e: PointerEvent) {
		this.canvas.setPointerCapture?.(e.pointerId);
		const at = this.local(e);
		this.pointers.set(e.pointerId, at);
		this.press = this.pointers.size === 1 ? { at, moved: false } : null;
		this.pinch = 0;
	}

	private move(e: PointerEvent) {
		const at = this.local(e);
		const before = this.pointers.get(e.pointerId);
		if (!before) {
			const node = this.hit(at);
			this.canvas.style.cursor = node ? "pointer" : "grab";
			this.setHover(node && node.kind !== "group" ? node.id : null);
			return;
		}
		this.pointers.set(e.pointerId, at);
		if (this.pointers.size === 2) {
			const [a, b] = [...this.pointers.values()] as [
				[number, number],
				[number, number],
			];
			const distance = Math.hypot(a[0] - b[0], a[1] - b[1]);
			if (this.pinch)
				this.zoom(distance / this.pinch, [
					(a[0] + b[0]) / 2,
					(a[1] + b[1]) / 2,
				]);
			this.pinch = distance;
			return;
		}
		const press = this.press;
		if (!press) return;
		if (Math.hypot(at[0] - press.at[0], at[1] - press.at[1]) > 5)
			press.moved = true;
		if (!press.moved) return;
		this.want = null;
		this.target = {
			...this.target,
			x: this.target.x - (at[0] - before[0]) / this.cam.k,
			y: this.target.y - (at[1] - before[1]) / this.cam.k,
		};
		this.cam = this.target;
		this.canvas.style.cursor = "grabbing";
		this.wake();
	}

	private up(e: PointerEvent) {
		this.pointers.delete(e.pointerId);
		const press = this.press;
		this.press = null;
		if (e.type !== "pointerup" || !press || press.moved) return;
		const at = this.local(e);
		const now = performance.now();
		const again =
			now - this.lastPress.t < DOUBLE_MS &&
			Math.hypot(at[0] - this.lastPress.x, at[1] - this.lastPress.y) < 6;
		const selected = this.scene?.selected ?? null;
		// The chosen dot glides to the middle, away from the pointer: a second press in the same place is a double press
		// on it, and never chooses something else.
		if (again) {
			const { picked } = this.lastPress;
			this.lastPress = { t: -DOUBLE_MS, x: 0, y: 0, picked: "" };
			if (picked && picked === selected) this.on.open(picked);
			return;
		}
		const node = this.hit(at);
		this.lastPress = {
			t: now,
			x: at[0],
			y: at[1],
			picked: node && node.kind !== "group" ? node.id : "",
		};
		this.ring = null;
		if (!node) this.on.pick(null, "pointer");
		else if (node.kind === "group") this.on.openBubble(node.id);
		else if (node.id === selected) this.on.open(node.id);
		else this.on.pick(node.id, "pointer");
	}

	// ---- keys

	/** The linked dot that lies that way, else any; with nothing chosen, the one nearest the middle. */
	private step(direction: readonly [number, number]) {
		const { scene } = this;
		if (!scene) return;
		const { index } = scene;
		const from =
			index.byId.get(this.ring ?? "") ?? index.byId.get(scene.selected ?? "");
		let id: string | null = null;
		if (!from) {
			let best = Number.POSITIVE_INFINITY;
			for (const node of index.map.nodes) {
				const [x, y] = toScreen(this.cam, this.size, node.x, node.y);
				const d = Math.hypot(x - this.size.w / 2, y - this.size.h / 2);
				if (d < best) {
					best = d;
					id = node.id;
				}
			}
		} else {
			const linked = [...(index.near.get(from.id)?.keys() ?? [])].map(
				(to) => index.byId.get(to) as MapNode,
			);
			id =
				towards(from, direction, linked) ??
				towards(
					from,
					direction,
					index.map.nodes.filter((n) => n !== from),
				);
		}
		const next = id ? index.byId.get(id) : undefined;
		if (!next) return;
		if (next.kind === "group") {
			this.ring = next.id;
			if (scene.selected) this.on.pick(null, "keys");
			this.want = null;
			this.target = { ...this.target, x: next.x, y: next.y };
			this.on.say(
				`${nameOf(next)}: a group of ${next.count ?? 0}. Enter opens it.`,
			);
			this.wake();
		} else {
			this.ring = null;
			this.on.pick(next.id, "keys");
		}
	}

	private key(e: KeyboardEvent) {
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		const arrows: Record<string, readonly [number, number]> = {
			ArrowLeft: [-1, 0],
			ArrowRight: [1, 0],
			ArrowUp: [0, -1],
			ArrowDown: [0, 1],
		};
		const arrow = arrows[e.key];
		const selected = this.scene?.selected;
		if (arrow) this.step(arrow);
		else if (e.key === "Enter") {
			if (this.ring) {
				this.on.openBubble(this.ring);
				this.ring = null;
			} else if (selected) this.on.open(selected);
		} else if (e.key === "+" || e.key === "=") this.zoom(1.3);
		else if (e.key === "-") this.zoom(1 / 1.3);
		else if (e.key === "0") this.fit();
		else if (e.key === "Escape") {
			if (this.ring || selected) {
				this.ring = null;
				this.on.pick(null, "keys");
				this.wake();
			} else if (this.scene?.open.length) this.on.closeGroups();
			// with nothing to let go of, Escape is the window's
			else return;
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
}
