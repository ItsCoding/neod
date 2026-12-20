import { HOST_NOUN } from "@/lib/words";
import {
	homeBoxes,
	type LabelRequest,
	labelText,
	placeLabels,
} from "./globe-labels";
import {
	D2R,
	facesViewer,
	type Hit,
	HOME,
	HOME_VIEW,
	hitTest,
	INITIAL_VIEW,
	isVisible,
	markerRadius,
	orbitPosition,
	pointAt,
	project,
	type Rotation,
	rotation,
	toVec,
	type Vec3,
	viewOf,
	wrapLon,
} from "./globe-math";
import type { ArcModel, GlobeModel, Marker } from "./globe-model";
import { LAND110 } from "./land-110m";

// The canvas globe of the Network tab: an orthographic sphere with a compass bezel, a graticule, dotted land, arcs with pulses, markers
// and collision-free labels. `globe-math.ts` has the geometry, `globe-labels.ts` the label placement; this file draws and handles input.
// It follows the mock (docs/design/desktop-mocks/a/network-flows.js), `Globe`.

type Palette = {
	out: string;
	in: string;
	dot: string;
	ink: string;
	halo: string;
	new: string;
	sa: string;
	sb: string;
	light: boolean;
	mono: string;
};

export type GlobeEvents = {
	/** The pointer is over something (or left it): the card shows. `x`, `y` are in the canvas box. */
	onHover(hit: Hit | null, at: { x: number; y: number }): void;
	/** A click pinned a marker, or unpinned (null). */
	onPin(hit: Hit | null, at: { x: number; y: number }): void;
	/** The text of the lat/lon readout. */
	onCoords?(text: string): void;
	/** The pinned marker moved on screen (the globe turned): the card follows. */
	onPinMove?(at: { x: number; y: number }): void;
};

const rgba = (c: string, a: number) => `rgba(${c},${a})`;

// static geometry, the same for every globe
const LAND_DOTS = (() => {
	const out: number[] = [];
	for (const [lat, runs] of LAND110.rows) {
		for (let i = 0; i < runs.length; i += 2) {
			const start = runs[i] as number;
			const len = runs[i + 1] as number;
			for (let k = start; k < start + len; k++) {
				const v = toVec(lat, -180 + k * LAND110.step + 0.4);
				out.push(v[0], v[1], v[2]);
			}
		}
	}
	return new Float32Array(out);
})();
const RINGS = LAND110.rings.map((r) => {
	const o: Vec3[] = [];
	for (let i = 0; i < r.length; i += 2)
		o.push(toVec((r[i + 1] as number) / 10, (r[i] as number) / 10));
	return o;
});
const GRATICULE = (() => {
	const lines: { pts: Vec3[]; eq: boolean }[] = [];
	for (let lo = -180; lo < 180; lo += 30) {
		const l: Vec3[] = [];
		for (let la = -84; la <= 84; la += 4) l.push(toVec(la, lo));
		lines.push({ pts: l, eq: false });
	}
	for (let la = -60; la <= 60; la += 30) {
		const l: Vec3[] = [];
		for (let lo = -180; lo <= 180; lo += 4) l.push(toVec(la, lo));
		lines.push({ pts: l, eq: la === 0 });
	}
	return lines;
})();
const HOME_VEC = toVec(HOME.lat, HOME.lon);

export class GlobeEngine {
	private ctx: CanvasRenderingContext2D | null;
	private W = 0;
	private H = 0;
	private dpr = 1;
	private R = 100;
	private cx = 0;
	private cy = 0;
	private raf = 0;
	private last = 0;
	private frameN = 0;
	private lon0: number = INITIAL_VIEW.lon;
	private lat0: number = INITIAL_VIEW.lat;
	private vLon = 0;
	private vLat = 0;
	private drag: {
		x: number;
		y: number;
		sx: number;
		sy: number;
		moved: boolean;
	} | null = null;
	private target: { lon: number; lat: number } | null = null;
	private rot: Rotation = rotation(this.lon0, this.lat0);
	private model: GlobeModel = { markers: [], arcs: [], ownerLabels: new Map() };
	private hover: Marker | null = null;
	private pinned: Marker | null = null;
	private highlightId: string | null = null;
	private flares = new Map<string, number>();
	private home = { x: 0, y: 0, v: false };
	private palette: Palette = {
		out: "56,200,255",
		in: "214,140,255",
		dot: "150,190,230",
		ink: "237,237,237",
		halo: "5,8,14",
		new: "245,165,36",
		sa: "#0d1b2e",
		sb: "#04070d",
		light: false,
		mono: "monospace",
	};
	private paused = false;
	/** The window is idle (unfocused): the loop stops, but a change still draws one still frame. */
	private idle = false;
	private disposed = false;
	private phone = false;
	private lastTs = 0;

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly events: GlobeEvents,
		private readonly options: { reducedMotion: boolean },
	) {
		this.ctx = canvas.getContext("2d");
		this.theme();
		canvas.addEventListener("pointermove", this.onMove);
		canvas.addEventListener("pointerdown", this.onDown);
		canvas.addEventListener("pointerup", this.onUp);
		canvas.addEventListener("pointercancel", this.onCancel);
		canvas.addEventListener("pointerleave", this.onLeave);
		canvas.addEventListener("dblclick", this.recenter);
	}

	// ---- configuration ----

	setReducedMotion(reduced: boolean) {
		this.options.reducedMotion = reduced;
		this.schedule();
	}

	setPhone(phone: boolean) {
		this.phone = phone;
		this.resize(this.W, this.H, this.dpr);
	}

	/** Reads the colours of the current theme from the CSS custom properties. */
	theme() {
		const root = document.documentElement;
		const cs = getComputedStyle(root);
		const g = (n: string, fallback: string) =>
			cs.getPropertyValue(n).trim() || fallback;
		const p = this.palette;
		p.out = g("--nf-out-rgb", p.out);
		p.in = g("--nf-in-rgb", p.in);
		p.dot = g("--nf-dot-rgb", p.dot);
		p.ink = g("--nf-ink-rgb", p.ink);
		p.halo = g("--nf-halo-rgb", p.halo);
		p.new = g("--nf-new-rgb", p.new);
		p.sa = g("--nf-sph-a", p.sa);
		p.sb = g("--nf-sph-b", p.sb);
		p.light = root.getAttribute("data-theme") === "light";
		p.mono = g("--font-mono", "monospace");
		this.schedule();
	}

	resize(width: number, height: number, dpr: number) {
		this.dpr = Math.min(2, dpr || 1);
		this.W = Math.max(10, width);
		this.H = Math.max(10, height);
		this.canvas.width = Math.round(this.W * this.dpr);
		this.canvas.height = Math.round(this.H * this.dpr);
		const pad = this.phone ? 24 : 36;
		this.R = Math.max(60, Math.min(this.W / 2, this.H / 2) - pad);
		this.cx = this.W / 2;
		this.cy = this.H / 2;
		this.schedule();
	}

	setModel(model: GlobeModel) {
		this.model = model;
		const keep = (m: Marker | null) =>
			m ? (model.markers.find((x) => x.id === m.id) ?? null) : null;
		this.hover = keep(this.hover);
		const pinned = keep(this.pinned);
		if (this.pinned && !pinned) this.events.onPin(null, { x: 0, y: 0 });
		this.pinned = pinned;
		this.schedule();
	}

	/** Dims everything but this marker (the ticker row under the pointer). */
	highlight(id: string | null) {
		this.highlightId = id;
		this.schedule();
	}

	flare(id: string) {
		this.flares.set(id, 1);
		this.schedule();
	}

	/** Turns the globe towards a marker. */
	aim(id: string) {
		const m = this.model.markers.find((x) => x.id === id);
		if (m?.vec) this.target = viewOf(m.vec);
		this.schedule();
	}

	recenter = () => {
		this.target = { ...HOME_VIEW };
		this.unpin();
		this.schedule();
	};

	unpin() {
		if (!this.pinned) return;
		this.pinned = null;
		this.events.onPin(null, { x: 0, y: 0 });
		this.schedule();
	}

	/** The loop runs only while the globe is in front and on screen. */
	setPaused(paused: boolean) {
		this.paused = paused;
		if (paused) {
			cancelAnimationFrame(this.raf);
			this.raf = 0;
			this.last = 0;
		} else this.schedule();
	}

	/**
	 * While idle (the window has no focus) the globe stops turning and easing, but a resize, new data, a theme change or a
	 * highlight still draws a single still frame, so the canvas is never blank or stale. Coming back to focus resumes the loop.
	 */
	setIdle(idle: boolean) {
		if (this.idle === idle) return;
		this.idle = idle;
		this.last = 0;
		this.schedule();
	}

	dispose() {
		this.disposed = true;
		cancelAnimationFrame(this.raf);
		this.raf = 0;
		const c = this.canvas;
		c.removeEventListener("pointermove", this.onMove);
		c.removeEventListener("pointerdown", this.onDown);
		c.removeEventListener("pointerup", this.onUp);
		c.removeEventListener("pointercancel", this.onCancel);
		c.removeEventListener("pointerleave", this.onLeave);
		c.removeEventListener("dblclick", this.recenter);
	}

	// ---- layout and hit test ----

	/** Positions every marker and projects every arc for the current view. `ts` turns the orbits. */
	layout(ts: number) {
		this.rot = rotation(this.lon0, this.lat0);
		const r = this.rot;
		const hp = project(r, HOME_VEC);
		this.home = {
			x: this.cx + this.R * hp[0],
			y: this.cy - this.R * hp[1],
			v: facesViewer(hp),
		};
		const motion = this.options.reducedMotion ? 0 : ts;
		for (const m of this.model.markers) {
			if (m.vec) {
				const p = project(r, m.vec);
				m.x = this.cx + this.R * p[0];
				m.y = this.cy - this.R * p[1];
				m.v = facesViewer(p);
			} else {
				const o = orbitPosition(m.orbit, m.orbitN, motion, this.home);
				m.x = o.x;
				m.y = o.y;
				m.v = this.home.v;
			}
		}
		const byId = new Map(this.model.markers.map((m) => [m.id, m]));
		for (const a of this.model.arcs) {
			a.sp.length = 0;
			if (a.pts) {
				for (const q of a.pts) {
					const p = project(r, q);
					a.sp.push({
						x: this.cx + this.R * p[0],
						y: this.cy - this.R * p[1],
						v: isVisible(p),
					});
				}
			} else {
				const m = byId.get(a.markerId);
				if (m) {
					for (let i = 0; i < 10; i++) {
						const u = i / 9;
						a.sp.push({
							x: this.home.x + (m.x - this.home.x) * u,
							y: this.home.y + (m.y - this.home.y) * u,
							v: true,
						});
					}
				}
			}
		}
	}

	/** What is at (x, y) in the canvas box. The layout is brought up to date first, so this works between frames. */
	hitAt(x: number, y: number): Hit | null {
		this.layout(this.lastTs);
		return hitTest(x, y, {
			cx: this.cx,
			cy: this.cy,
			R: this.R,
			home: this.home,
			markers: this.model.markers,
			arcs: this.model.arcs,
		});
	}

	markerById(id: string): Marker | undefined {
		return this.model.markers.find((m) => m.id === id);
	}

	/** The screen position of a marker (canvas box), or null when it is on the far side. */
	positionOf(id: string): { x: number; y: number } | null {
		this.layout(this.lastTs);
		const m = this.markerById(id);
		return m?.v ? { x: m.x, y: m.y } : null;
	}

	size() {
		return { w: this.W, h: this.H };
	}

	// ---- input ----

	private point(e: PointerEvent) {
		const r = this.canvas.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	}

	private onMove = (e: PointerEvent) => {
		const p = this.point(e);
		if (this.drag) {
			const k = 57.3 / this.R;
			const dx = p.x - this.drag.x;
			const dy = p.y - this.drag.y;
			if (Math.abs(p.x - this.drag.sx) + Math.abs(p.y - this.drag.sy) > 4)
				this.drag.moved = true;
			this.lon0 -= dx * k;
			if (e.pointerType !== "touch")
				this.lat0 = Math.max(-75, Math.min(75, this.lat0 + dy * k));
			this.vLon = -dx * k * 60;
			this.vLat = e.pointerType !== "touch" ? dy * k * 60 : 0;
			this.drag.x = p.x;
			this.drag.y = p.y;
			this.target = null;
			if (!this.pinned) this.events.onHover(null, p);
			this.hover = null;
			this.schedule();
			return;
		}
		if (this.pinned) return;
		const hit = this.hitAt(p.x, p.y);
		this.hover =
			hit && hit.kind !== "home" ? (this.markerById(hit.id) ?? null) : null;
		this.canvas.classList.toggle("is-hit", hit !== null);
		this.events.onHover(hit, p);
		this.schedule();
	};

	private onDown = (e: PointerEvent) => {
		if (e.button) return;
		const p = this.point(e);
		this.drag = { x: p.x, y: p.y, sx: p.x, sy: p.y, moved: false };
		this.canvas.setPointerCapture?.(e.pointerId);
		this.canvas.classList.add("is-drag");
		this.vLon = this.vLat = 0;
	};

	private onUp = (e: PointerEvent) => {
		if (!this.drag) return;
		const moved = this.drag.moved;
		this.drag = null;
		this.canvas.classList.remove("is-drag");
		if (moved) return;
		const p = this.point(e);
		const hit = this.hitAt(p.x, p.y);
		if (hit && hit.kind !== "home") {
			const m = this.markerById(hit.id);
			if (!m) return;
			this.pinned = m;
			this.hover = null;
			this.events.onPin(hit, { x: m.x, y: m.y });
			if (m.vec) this.target = viewOf(m.vec);
			this.schedule();
		} else if (this.pinned) this.unpin();
	};

	private onCancel = () => {
		this.drag = null;
		this.canvas.classList.remove("is-drag");
	};

	private onLeave = () => {
		if (this.drag) return;
		this.hover = null;
		if (!this.pinned) this.events.onHover(null, { x: 0, y: 0 });
		this.schedule();
	};

	// ---- the loop ----

	private get animating(): boolean {
		return (
			!this.options.reducedMotion ||
			this.drag !== null ||
			this.target !== null ||
			Math.abs(this.vLon) > 0.05 ||
			Math.abs(this.vLat) > 0.05 ||
			this.flares.size > 0
		);
	}

	/** Asks for a frame. With reduced motion, frames are asked for only while something moves. */
	private schedule() {
		if (this.disposed || this.paused || this.raf || !this.ctx) return;
		this.raf = requestAnimationFrame(this.frame);
	}

	private frame = (ts: number) => {
		this.raf = 0;
		if (this.disposed || this.paused) return;
		const dt = Math.min(0.05, (ts - (this.last || ts)) / 1000);
		this.last = ts;
		this.lastTs = ts;
		if (this.idle) {
			// one still frame: no turning, no easing, and no next frame
			if (this.W) this.draw(ts);
			this.last = 0;
			return;
		}
		if (this.W) {
			if (this.target) {
				const dl = ((this.target.lon - this.lon0 + 540) % 360) - 180;
				this.lon0 += dl * 0.09;
				this.lat0 += (this.target.lat - this.lat0) * 0.09;
				if (Math.abs(dl) < 0.15 && Math.abs(this.target.lat - this.lat0) < 0.15)
					this.target = null;
			} else if (!this.drag) {
				this.lon0 += this.vLon * dt;
				this.lat0 = Math.max(-75, Math.min(75, this.lat0 + this.vLat * dt));
				const f = 0.04 ** dt;
				this.vLon *= f;
				this.vLat *= f;
				if (
					!this.options.reducedMotion &&
					!this.hover &&
					!this.pinned &&
					!this.highlightId &&
					Math.abs(this.vLon) < 1
				)
					this.lon0 += 3.4 * dt;
			}
			this.lon0 = wrapLon(this.lon0);
			this.draw(ts);
		}
		if (this.animating) this.schedule();
		else this.last = 0;
	};

	// ---- drawing ----

	private line(pts: readonly Vec3[]) {
		const ctx = this.ctx as CanvasRenderingContext2D;
		let open = false;
		for (const q of pts) {
			const p = project(this.rot, q);
			if (p[2] >= 0) {
				const x = this.cx + this.R * p[0];
				const y = this.cy - this.R * p[1];
				if (!open) {
					ctx.moveTo(x, y);
					open = true;
				} else ctx.lineTo(x, y);
			} else open = false;
		}
	}

	private isHighlighted(a: ArcModel): boolean {
		const id = this.hover?.id ?? this.highlightId;
		return !!id && a.markerId === id;
	}

	draw(ts: number) {
		const ctx = this.ctx;
		if (!ctx) return;
		const { W, H, R, cx, cy, palette: C } = this;
		const reduced = this.options.reducedMotion;
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, W, H);
		this.layout(ts);
		const anyHl = !!(this.hover || this.highlightId || this.pinned);

		// atmosphere and sphere
		let g = ctx.createRadialGradient(cx, cy, R * 0.96, cx, cy, R * 1.22);
		g.addColorStop(0, rgba(C.out, C.light ? 0.16 : 0.2));
		g.addColorStop(1, rgba(C.out, 0));
		ctx.fillStyle = g;
		ctx.beginPath();
		ctx.arc(cx, cy, R * 1.22, 0, Math.PI * 2);
		ctx.fill();
		g = ctx.createRadialGradient(
			cx - R * 0.32,
			cy - R * 0.4,
			R * 0.1,
			cx,
			cy,
			R * 1.02,
		);
		g.addColorStop(0, C.sa);
		g.addColorStop(1, C.sb);
		ctx.fillStyle = g;
		ctx.beginPath();
		ctx.arc(cx, cy, R, 0, Math.PI * 2);
		ctx.fill();
		ctx.lineWidth = 1;
		ctx.strokeStyle = rgba(C.dot, 0.45);
		ctx.stroke();

		// the bezel: ticks turn with the longitude, like a compass ring
		ctx.save();
		ctx.translate(cx, cy);
		for (let d = 0; d < 360; d += 5) {
			const a = (d - this.lon0) * D2R - Math.PI / 2;
			const major = d % 30 === 0;
			const r0 = R + 7;
			const r1 = R + (major ? 15 : 11);
			ctx.strokeStyle = rgba(C.dot, major ? 0.55 : 0.28);
			ctx.lineWidth = major ? 1.2 : 1;
			ctx.beginPath();
			ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
			ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
			ctx.stroke();
		}
		ctx.restore();

		// graticule and coastlines
		ctx.lineWidth = 0.8;
		for (const gr of GRATICULE) {
			ctx.strokeStyle = rgba(C.dot, gr.eq ? 0.3 : 0.13);
			ctx.beginPath();
			this.line(gr.pts);
			ctx.stroke();
		}
		ctx.strokeStyle = rgba(C.dot, 0.3);
		ctx.beginPath();
		for (const ring of RINGS) this.line(ring);
		ctx.stroke();

		// land dots in three depth buckets
		const buckets: number[][] = [[], [], []];
		const rt = this.rot;
		for (let i = 0; i < LAND_DOTS.length; i += 3) {
			const p = project(rt, [
				LAND_DOTS[i] as number,
				LAND_DOTS[i + 1] as number,
				LAND_DOTS[i + 2] as number,
			]);
			if (p[2] > 0.02) {
				const b = p[2] > 0.7 ? 2 : p[2] > 0.3 ? 1 : 0;
				(buckets[b] as number[]).push(cx + R * p[0], cy - R * p[1]);
			}
		}
		const alphas = [0.3, 0.58, 0.88];
		const sizes = [1.1, 1.5, 1.9];
		for (let b = 0; b < 3; b++) {
			ctx.fillStyle = rgba(C.dot, alphas[b] as number);
			const arr = buckets[b] as number[];
			const s = sizes[b] as number;
			for (let i = 0; i < arr.length; i += 2)
				ctx.fillRect(
					(arr[i] as number) - s / 2,
					(arr[i + 1] as number) - s / 2,
					s,
					s,
				);
		}

		const { home } = this;
		const dim = (a: ArcModel) =>
			anyHl &&
			!this.isHighlighted(a) &&
			!(this.pinned && this.pinned.id === a.markerId);

		// arcs: a soft under-stroke and the line
		ctx.lineCap = "round";
		ctx.lineJoin = "round";
		for (const a of this.model.arcs) {
			const sp = a.sp;
			if (sp.length < 2) continue;
			const col = a.dir === "in" ? C.in : C.out;
			const d = dim(a);
			const hl = !d && anyHl;
			for (let pass = 0; pass < 2; pass++) {
				ctx.strokeStyle = rgba(
					col,
					pass === 0 ? (d ? 0.03 : 0.1) : d ? 0.14 : hl ? 0.95 : 0.6,
				);
				ctx.lineWidth = pass === 0 ? a.lw + 4 : a.lw + (hl ? 0.8 : 0);
				ctx.beginPath();
				let open = false;
				for (const q of sp) {
					if (q.v) {
						if (!open) {
							ctx.moveTo(q.x, q.y);
							open = true;
						} else ctx.lineTo(q.x, q.y);
					} else open = false;
				}
				ctx.stroke();
			}
		}

		// pulses run along the arcs that had traffic in the last minute
		if (!reduced) {
			for (const a of this.model.arcs) {
				if (!a.live || dim(a) || a.sp.length < 2) continue;
				const col = a.dir === "in" ? C.in : C.out;
				const n = a.bytes > 1000 ? 3 : a.bytes > 20 ? 2 : 1;
				for (let k = 0; k < n; k++) {
					let t = (ts * 0.00011 * a.speed + a.phase + k / n) % 1;
					if (a.dir === "in") t = 1 - t;
					const dirv = a.dir === "in" ? 1 : -1;
					for (let j = 6; j >= 1; j--) {
						const q0 = pointAt(
							a.sp,
							Math.max(0, Math.min(1, t + dirv * j * 0.012)),
						);
						const q1 = pointAt(
							a.sp,
							Math.max(0, Math.min(1, t + dirv * (j - 1) * 0.012)),
						);
						if (q0 && q1) {
							ctx.strokeStyle = rgba(col, (1 - j / 7) * 0.9);
							ctx.lineWidth = a.lw + 1.4;
							ctx.beginPath();
							ctx.moveTo(q0.x, q0.y);
							ctx.lineTo(q1.x, q1.y);
							ctx.stroke();
						}
					}
					const q = pointAt(a.sp, t);
					if (q) {
						ctx.fillStyle = rgba(col, 0.2);
						ctx.beginPath();
						ctx.arc(q.x, q.y, 6 + a.lw, 0, Math.PI * 2);
						ctx.fill();
						ctx.fillStyle = rgba(C.light ? col : "255,255,255", 0.95);
						ctx.beginPath();
						ctx.arc(q.x, q.y, 1.8 + a.lw * 0.3, 0, Math.PI * 2);
						ctx.fill();
					}
				}
			}
		}

		// markers
		const ranked = [...this.model.markers].sort((x, y) => y.w - x.w);
		for (const m of this.model.markers) {
			if (!m.v) continue;
			const on =
				this.hover?.id === m.id ||
				this.highlightId === m.id ||
				this.pinned?.id === m.id;
			const d = anyHl && !on;
			const r = markerRadius(m.w);
			const both = m.dirs.out && m.dirs.in;
			const col = m.dirs.in && !m.dirs.out ? C.in : C.out;
			ctx.globalAlpha = d ? 0.35 : 1;
			if (m.isNew) {
				ctx.strokeStyle = rgba(C.new, 0.95);
				ctx.lineWidth = 1.3;
				ctx.beginPath();
				ctx.arc(m.x, m.y, r + 3.5, 0, Math.PI * 2);
				ctx.stroke();
			}
			if (both) {
				ctx.strokeStyle = rgba(C.in, 1);
				ctx.lineWidth = 1.6;
				ctx.beginPath();
				ctx.arc(m.x, m.y, r + 1.4, 0, Math.PI * 2);
				ctx.stroke();
			}
			if (on) {
				ctx.fillStyle = rgba(col, 0.22);
				ctx.beginPath();
				ctx.arc(m.x, m.y, r + 9, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.fillStyle = rgba(col, 1);
			ctx.beginPath();
			ctx.arc(m.x, m.y, r, 0, Math.PI * 2);
			ctx.fill();
			const fl = this.flares.get(m.id);
			if (fl !== undefined && fl > 0) {
				ctx.strokeStyle = rgba(col, fl * 0.8);
				ctx.lineWidth = 1.5;
				ctx.beginPath();
				ctx.arc(m.x, m.y, r + (1 - fl) * 14, 0, Math.PI * 2);
				ctx.stroke();
			}
			ctx.globalAlpha = 1;
		}
		// a flare fades whether its marker is in sight or not
		for (const [id, fl] of this.flares) {
			if (fl <= 0.03) this.flares.delete(id);
			else this.flares.set(id, fl - 0.03);
		}

		// labels for the heaviest destinations; the Home label is reserved first, so it wins
		ctx.font = `500 10.5px ${C.mono}`;
		ctx.textBaseline = "middle";
		const maxLabels = this.phone ? 0 : 7;
		const requests: LabelRequest[] = [];
		const forcedId = (m: Marker) =>
			this.hover?.id === m.id ||
			this.highlightId === m.id ||
			this.pinned?.id === m.id;
		for (const m of ranked) {
			const forced = forcedId(m);
			if (!m.v || (!m.vec && !forced)) continue;
			const text = labelText(m.label);
			requests.push({
				id: m.id,
				x: m.x,
				y: m.y,
				w: ctx.measureText(text).width,
				forced,
			});
		}
		const placed = placeLabels(
			requests,
			home.v ? homeBoxes(home.x, home.y) : [],
			W,
			maxLabels,
		);
		for (const m of ranked) {
			const box = placed.get(m.id);
			if (!box) continue;
			const text = labelText(m.label);
			ctx.lineWidth = 3;
			ctx.strokeStyle = rgba(C.halo, 0.85);
			ctx.strokeText(text, box.x, box.y);
			ctx.fillStyle = rgba(C.ink, forcedId(m) ? 1 : 0.82);
			ctx.fillText(text, box.x, box.y);
		}

		// Home: a sonar ring and corner brackets
		if (home.v) {
			const ph = reduced ? 0.4 : (ts * 0.0006) % 1;
			ctx.strokeStyle = rgba(C.ink, (1 - ph) * 0.5);
			ctx.lineWidth = 1.2;
			ctx.beginPath();
			ctx.arc(home.x, home.y, 5 + ph * 16, 0, Math.PI * 2);
			ctx.stroke();
			ctx.fillStyle = rgba(C.ink, 1);
			ctx.beginPath();
			ctx.arc(home.x, home.y, 3.6, 0, Math.PI * 2);
			ctx.fill();
			ctx.strokeStyle = rgba(C.ink, 0.9);
			ctx.lineWidth = 1.2;
			const b = 9;
			const c = 4;
			for (const [sx, sy] of [
				[-1, -1],
				[1, -1],
				[1, 1],
				[-1, 1],
			] as const) {
				ctx.beginPath();
				ctx.moveTo(home.x + sx * b, home.y + sy * (b - c));
				ctx.lineTo(home.x + sx * b, home.y + sy * b);
				ctx.lineTo(home.x + sx * (b - c), home.y + sy * b);
				ctx.stroke();
			}
			ctx.font = `600 10.5px ${C.mono}`;
			ctx.lineWidth = 3;
			ctx.strokeStyle = rgba(C.halo, 0.85);
			ctx.textAlign = "center";
			ctx.strokeText(HOST_NOUN, home.x, home.y + 21);
			ctx.fillStyle = rgba(C.ink, 1);
			ctx.fillText(HOST_NOUN, home.x, home.y + 21);
			ctx.textAlign = "start";
		}

		// the pinned card follows its marker as the globe turns
		if (this.pinned)
			this.events.onPinMove?.({ x: this.pinned.x, y: this.pinned.y });
		if (this.frameN++ % 8 === 0 && this.events.onCoords) {
			const lo = wrapLon(this.lon0);
			this.events.onCoords(
				`LAT ${Math.abs(this.lat0).toFixed(1)}°${this.lat0 >= 0 ? "N" : "S"}  LON ${Math.abs(lo).toFixed(1)}°${lo >= 0 ? "E" : "W"}`,
			);
		}
	}
}
