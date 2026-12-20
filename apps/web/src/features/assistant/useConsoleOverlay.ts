import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { ControlMode } from "./console-control";
import {
	actionSpace,
	type Box,
	NO_OVERLAY,
	type OverlayView,
	overlayView,
	type Size,
	screenBox,
} from "./console-overlay";
import type { ConsoleActionView, StepView } from "./run-view";

const sameBox = (a: Box | null, b: Box | null) =>
	a === b ||
	(a !== null &&
		b !== null &&
		a.left === b.left &&
		a.top === b.top &&
		a.width === b.width &&
		a.height === b.height);

const sameSize = (a: Size | null, b: Size | null) =>
	a === b ||
	(a !== null && b !== null && a.width === b.width && a.height === b.height);

/**
 * Where the live screen is inside `wrap` (the pane's stage): the box of noVNC's canvas, and the guest's own size from the canvas's
 * intrinsic size. noVNC scales and centres the canvas itself, so the box is read back after every resize and every change of the
 * canvas.
 */
function useScreenBox(wrap: RefObject<HTMLElement | null>) {
	const [state, setState] = useState<{ box: Box | null; guest: Size | null }>({
		box: null,
		guest: null,
	});
	useEffect(() => {
		const el = wrap.current;
		if (!el) return;
		const measure = () => {
			const canvas = el.querySelector("canvas");
			const pane = el.getBoundingClientRect();
			const box = screenBox(
				pane,
				canvas ? canvas.getBoundingClientRect() : null,
			);
			const guest =
				canvas && canvas.width > 0 && canvas.height > 0
					? { width: canvas.width, height: canvas.height }
					: null;
			setState((current) =>
				sameBox(current.box, box) && sameSize(current.guest, guest)
					? current
					: { box, guest },
			);
		};
		measure();
		const resize =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		resize?.observe(el);
		const mutation =
			typeof MutationObserver === "undefined"
				? null
				: new MutationObserver(measure);
		mutation?.observe(el, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["style", "width", "height"],
		});
		window.addEventListener("resize", measure);
		return () => {
			resize?.disconnect();
			mutation?.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [wrap]);
	return state;
}

/** The natural size of a screenshot (the size the model saw). Null while it loads or when it cannot be loaded. */
function loadSize(url: string, done: (size: Size | null) => void): () => void {
	if (typeof Image === "undefined") return () => {};
	const image = new Image();
	let live = true;
	image.onload = () => {
		if (live)
			done(
				image.naturalWidth > 0 && image.naturalHeight > 0
					? { width: image.naturalWidth, height: image.naturalHeight }
					: null,
			);
	};
	image.onerror = () => {
		if (live) done(null);
	};
	image.src = url;
	return () => {
		live = false;
		image.onload = null;
		image.onerror = null;
	};
}

/**
 * The overlay of the Assistant's last action on the live screen. The size of the screenshot the model saw is kept per machine
 * (the stored scale; read from the latest step's real screenshot), so a point lands on the same share of the screen however the pane
 * is scaled. No run, no overlay.
 */
export function useConsoleOverlay({
	wrap,
	mode,
	machine,
	action,
	steps,
	shotUrl,
}: {
	wrap: RefObject<HTMLElement | null>;
	mode: ControlMode;
	machine: string | null;
	action: ConsoleActionView | null;
	steps: readonly StepView[];
	shotUrl(shotId: string): string | undefined;
}): OverlayView {
	const { box, guest } = useScreenBox(wrap);

	// The screenshot size per machine, kept across steps so the ring does not jump while the next picture loads.
	const sizes = useRef(new Map<string, Size>());
	const [, bump] = useState(0);
	const latest = useMemo(() => {
		for (let i = steps.length - 1; i >= 0; i -= 1) {
			const step = steps[i];
			if (step && step.machine === machine && step.shotId) return step.shotId;
		}
		return null;
	}, [steps, machine]);
	const url = latest ? (shotUrl(latest) ?? null) : null;
	useEffect(() => {
		if (!machine || !url) return;
		return loadSize(url, (size) => {
			if (!size) return;
			const known = sizes.current.get(machine);
			if (known && sameSize(known, size)) return;
			sizes.current.set(machine, size);
			bump((n) => n + 1);
		});
	}, [machine, url]);
	const shot = machine ? (sizes.current.get(machine) ?? null) : null;

	// When this pane first saw the action: the fade and the "ago" count from there, not from the server's `at`.
	const [arrival, setArrival] = useState<{
		action: ConsoleActionView;
		at: number;
	} | null>(null);
	useEffect(() => {
		if (action)
			setArrival((current) =>
				current?.action === action ? current : { action, at: Date.now() },
			);
		else setArrival(null);
	}, [action]);

	const [now, setNow] = useState(() => Date.now());
	const ticking = action !== null;
	useEffect(() => {
		if (!ticking) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [ticking]);

	if (!action) return NO_OVERLAY;
	return overlayView({
		mode,
		machine,
		action,
		space: actionSpace({ shot, guest }),
		box,
		arrivedAt: arrival?.action === action ? arrival.at : null,
		now,
	});
}
