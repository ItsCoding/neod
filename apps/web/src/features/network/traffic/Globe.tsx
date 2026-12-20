import {
	type Ref,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { isIdle, onIdleChange } from "@/lib/idle";
import { fmtClock } from "./format";
import { GlobeCard } from "./GlobeCard";
import { GlobeEngine } from "./globe-engine";
import { type Hit, placeCard } from "./globe-math";
import type { GlobeModel, Marker } from "./globe-model";

export type GlobeHandle = {
	/** A ring expands from a destination (a connection just opened to it). */
	flare(id: string): void;
};

type Card = {
	hit: Hit;
	x: number;
	y: number;
	pinned: boolean;
};

/** The clock in the corner: its own component, so a tick does not redraw the globe's card. */
function Clock() {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	return <>{fmtClock(now)}</>;
}

function prefersReducedMotion(): boolean {
	return (
		window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
	);
}

/**
 * The globe: a canvas view of the table's destinations. It auto-rotates unless the owner prefers reduced motion, can be dragged
 * and turned back to Home, shows a card on hover and a pinned one on click, and draws nothing while the page is hidden or the
 * globe is scrolled out of sight.
 */
export function Globe({
	model,
	phone,
	bytesOff,
	highlightId,
	onShowOnly,
	onHoverId,
	handle,
	creditSlot,
	compact,
}: {
	model: GlobeModel;
	phone: boolean;
	bytesOff: boolean;
	/** A destination to emphasise (the ticker row under the pointer). */
	highlightId: string | null;
	onShowOnly: (m: Marker) => void;
	/** The destination under the pointer, or null: the table and the ticker light its row. */
	onHoverId?: (id: string | null) => void;
	handle?: Ref<GlobeHandle>;
	creditSlot?: React.ReactNode;
	/** The Overview tile: no readouts or legends over the globe, it fills the box it is in. */
	compact?: boolean;
}) {
	const boxRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const coordRef = useRef<HTMLSpanElement>(null);
	const engineRef = useRef<GlobeEngine | null>(null);
	const [card, setCard] = useState<Card | null>(null);
	const [cardAt, setCardAt] = useState<{ left: number; top: number }>({
		left: 0,
		top: 0,
	});
	const hoverRef = useRef(onHoverId);
	hoverRef.current = onHoverId;
	const modelRef = useRef(model);
	modelRef.current = model;

	useImperativeHandle(handle, () => ({
		flare: (id: string) => engineRef.current?.flare(id),
	}));

	// the engine: made once for the canvas; everything it needs from React comes through the callbacks
	useEffect(() => {
		const canvas = canvasRef.current;
		const box = boxRef.current;
		if (!canvas || !box) return;
		const engine = new GlobeEngine(
			canvas,
			{
				onHover(hit, at) {
					hoverRef.current?.(hit && hit.kind !== "home" ? hit.id : null);
					setCard((prev) =>
						prev?.pinned
							? prev
							: hit
								? { hit, x: at.x + 14, y: at.y + 14, pinned: false }
								: null,
					);
				},
				onPin(hit, at) {
					setCard(
						hit ? { hit, x: at.x + 12, y: at.y + 12, pinned: true } : null,
					);
				},
				onPinMove(at) {
					setCard((prev) =>
						prev?.pinned &&
						(Math.abs(prev.x - (at.x + 12)) > 0.5 ||
							Math.abs(prev.y - (at.y + 12)) > 0.5)
							? { ...prev, x: at.x + 12, y: at.y + 12 }
							: prev,
					);
				},
				onCoords(text) {
					if (coordRef.current) coordRef.current.textContent = text;
				},
			},
			{ reducedMotion: prefersReducedMotion() },
		);
		engineRef.current = engine;
		const measure = () => {
			const r = box.getBoundingClientRect();
			engine.resize(r.width, r.height, window.devicePixelRatio || 1);
		};
		measure();
		engine.setModel(modelRef.current);

		// in front and on screen: nothing is drawn otherwise. Unfocused (idle): the loop stops, single frames still draw
		let hidden = document.visibilityState === "hidden";
		let offscreen = false;
		const sync = () => {
			engine.setIdle(isIdle());
			engine.setPaused(hidden || offscreen);
		};
		const offIdle = onIdleChange(sync);
		const onVisibility = () => {
			hidden = document.visibilityState === "hidden";
			sync();
		};
		document.addEventListener("visibilitychange", onVisibility);
		const resizeObserver =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		resizeObserver?.observe(box);
		const intersection =
			typeof IntersectionObserver === "undefined"
				? null
				: new IntersectionObserver((entries) => {
						const last = entries.at(-1);
						if (last) offscreen = !last.isIntersecting;
						sync();
					});
		intersection?.observe(box);
		// the theme and the motion preference can change while the tab is open
		const themeObserver = new MutationObserver(() => engine.theme());
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme"],
		});
		const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
		const onMotion = () => engine.setReducedMotion(prefersReducedMotion());
		motion?.addEventListener?.("change", onMotion);
		sync();
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			offIdle();
			resizeObserver?.disconnect();
			intersection?.disconnect();
			themeObserver.disconnect();
			motion?.removeEventListener?.("change", onMotion);
			engine.dispose();
			engineRef.current = null;
		};
	}, []);

	useEffect(() => {
		engineRef.current?.setModel(model);
	}, [model]);
	useEffect(() => {
		engineRef.current?.setPhone(phone);
	}, [phone]);
	useEffect(() => {
		engineRef.current?.highlight(highlightId);
	}, [highlightId]);

	// the card is placed after it is measured, so a long name does not push it out of the box
	useLayoutEffect(() => {
		if (!card || !cardRef.current || !boxRef.current) return;
		const el = cardRef.current;
		const r = boxRef.current.getBoundingClientRect();
		setCardAt(
			placeCard(card.x, card.y, el.offsetWidth || 356, el.offsetHeight || 150, {
				w: r.width,
				h: r.height,
			}),
		);
	}, [card]);

	const marker =
		card && card.hit.kind !== "home"
			? (model.markers.find((m) => m.id === (card.hit as { id: string }).id) ??
				null)
			: null;
	const arcHit = card?.hit.kind === "arc" ? card.hit : null;
	const arc = arcHit
		? model.arcs.find((a) => a.markerId === arcHit.id && a.dir === arcHit.dir)
		: undefined;
	const countries = useMemo(
		() => new Set(model.markers.map((m) => m.country).filter((c) => c)).size,
		[model],
	);
	const destinations = model.markers.length;

	return (
		<>
			<div
				className={compact ? "nf-globe is-compact" : "nf-globe"}
				ref={boxRef}
			>
				<canvas
					ref={canvasRef}
					role="img"
					aria-label={`Globe of ${destinations} connection destinations in ${countries} countries. Drag to rotate. The destinations table lists the same data.`}
				/>
				<i className="nf-corner tl" />
				<i className="nf-corner tr" />
				<i className="nf-corner bl" />
				<i className="nf-corner br" />
				<div className="nf-hud tl">
					<span className="nf-eyebrow">Flow map</span>
					<div className="nf-legend">
						<span>
							<i className="o" />
							Out: we contact them
						</span>
						<span>
							<i className="n" />
							In: they contact us
						</span>
						<span className="w">Arc width is bytes · amber ring is new</span>
					</div>
				</div>
				<div className="nf-hud tr">
					<b>Live</b> <Clock />
					<div className="hide-p">
						Nodes <b>{destinations}</b> · arcs <b>{model.arcs.length}</b>
					</div>
					{/* under the readout, not over the corner text at the bottom */}
					<button
						type="button"
						className="nf-recenter"
						onClick={() => engineRef.current?.recenter()}
					>
						<Icon name="restart" />
						Home
					</button>
				</div>
				<div className="nf-hud bl">
					<span id="g-coord" ref={coordRef} />
					<span className="nf-pleg">
						<span className="o">↗ out</span>
						<span className="n">↙ in</span>
						<span className="w">width = bytes</span>
					</span>
				</div>
				<div className="nf-hud br">
					<span className="hint nf-dim">
						Drag to rotate · hover or click a dot
					</span>
				</div>
				{creditSlot}
				{card ? (
					<div
						ref={cardRef}
						className={`nf-tip${card.pinned ? " pinned" : ""}`}
						style={{ left: cardAt.left, top: cardAt.top }}
					>
						<GlobeCard
							marker={marker}
							home={card.hit.kind === "home"}
							dir={arc?.dir ?? null}
							arcBytes={arc?.bytes ?? null}
							pinned={card.pinned}
							ownerLabels={model.ownerLabels}
							bytesOff={bytesOff}
							connections={marker?.connections}
							onShowOnly={(m) => {
								engineRef.current?.unpin();
								onShowOnly(m);
							}}
							onClose={() => engineRef.current?.unpin()}
						/>
					</div>
				) : null}
				<p className="sr-only">
					{destinations === 0
						? "No destinations in this view."
						: `${destinations} destinations in ${countries} countries. The table below lists every one with its owner, port and bytes.`}
				</p>
			</div>
		</>
	);
}
