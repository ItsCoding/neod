import {
	type ControlMode,
	dimsAgentMarker,
	showsAgentMarker,
} from "./console-control";
import type { ConsoleActionView } from "./run-view";

// Where the Assistant's last action is drawn on the live screen. The Assistant sees a screenshot that fits the model's limit (1280x720
// class), so the coordinates of `data-console-action` and `data-step` are pixels of that screenshot, not of the guest's screen. The
// ratio between the two is the per-machine scale factor. The pane works out the place as a share of the screenshot and draws it on the
// box the live screen occupies (letterboxing and the pane's own scale included).

export type Size = { width: number; height: number };
export type Box = { left: number; top: number; width: number; height: number };

/** The virtual screen of the mock and of the screenshot pipeline's start size; used when neither a screenshot nor the guest's size is known. */
export const VIRTUAL: Size = { width: 1280, height: 720 };

/** The chip with the action's words stays this long, then fades; the ring stays until the run is over. */
export const CHIP_MS = 4200;

const usable = (size: Size | null | undefined): size is Size =>
	size !== null &&
	size !== undefined &&
	Number.isFinite(size.width) &&
	Number.isFinite(size.height) &&
	size.width > 0 &&
	size.height > 0;

/**
 * The space the Assistant's coordinates live in: the size of the screenshot the model saw (the stored scale), else the guest's own
 * screen size (a screenshot that was not scaled has the same size), else the 1280x720 virtual screen.
 */
export function actionSpace(sizes: {
	shot: Size | null;
	guest: Size | null;
}): Size {
	if (usable(sizes.shot)) return sizes.shot;
	if (usable(sizes.guest)) return sizes.guest;
	return VIRTUAL;
}

/** Screenshot pixels per guest pixel (1 when the screenshot was not scaled); null while either size is unknown. */
export function scaleFactor(
	shot: Size | null,
	guest: Size | null,
): number | null {
	if (!usable(shot) || !usable(guest)) return null;
	return shot.width / guest.width;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** The point on the pane for a point of the screenshot: its share of the screenshot, placed on the box the screen occupies. Clamped to that box. */
export function mapPoint(
	point: { x: number; y: number },
	space: Size,
	box: Box,
): { left: number; top: number } {
	return {
		left: box.left + clamp01(point.x / space.width) * box.width,
		top: box.top + clamp01(point.y / space.height) * box.height,
	};
}

/** "just now", "12 s ago", "3 min ago". */
export function agoLabel(elapsedMs: number): string {
	const seconds = Math.round(Math.max(0, elapsedMs) / 1000);
	if (seconds < 3) return "just now";
	if (seconds < 60) return `${seconds} s ago`;
	return `${Math.floor(seconds / 60)} min ago`;
}

/** The words of an action: the server's label, else the kind and the place. */
export function actionText(action: ConsoleActionView): string {
	if (action.label.trim()) return action.label;
	const where =
		action.x !== null && action.y !== null ? ` (${action.x}, ${action.y})` : "";
	return `Assistant: ${action.kind}${where}`;
}

export type OverlayView = {
	/** The ring; null when the action has no place on the screen or the screen's box is not known. */
	marker: {
		left: number;
		top: number;
		/** The chip opens to the left / upwards so it stays on the screen. */
		flipLeft: boolean;
		flipUp: boolean;
		dim: boolean;
	} | null;
	/** The chip beside the ring; `on` is false once it has faded. */
	chip: { text: string; on: boolean } | null;
	/** The "Last action" line of the footer. */
	last: { text: string; ago: string } | null;
};

export const NO_OVERLAY: OverlayView = { marker: null, chip: null, last: null };

/** Room the chip needs beside the ring (px of the pane). */
const CHIP_ROOM = { x: 300, y: 44 };

/**
 * What the overlay draws. Nothing unless a run is active (no stale pointer after a run ended) and the action is on the machine the
 * pane shows.
 */
export function overlayView(input: {
	mode: ControlMode;
	machine: string | null;
	action: ConsoleActionView | null;
	space: Size;
	box: Box | null;
	/** When the pane first saw the action (ms), and the time now. The server's `at` is not trusted as a clock. */
	arrivedAt: number | null;
	now: number;
}): OverlayView {
	const { mode, machine, action, space, box, arrivedAt, now } = input;
	if (!showsAgentMarker(mode) || !action || action.machine !== machine)
		return NO_OVERLAY;
	const elapsed = arrivedAt === null ? 0 : now - arrivedAt;
	const dim = dimsAgentMarker(mode);
	const text = actionText(action);
	let marker: OverlayView["marker"] = null;
	if (action.x !== null && action.y !== null && box && usable(box)) {
		const at = mapPoint({ x: action.x, y: action.y }, space, box);
		marker = {
			left: at.left,
			top: at.top,
			flipLeft: at.left - box.left > box.width - CHIP_ROOM.x,
			flipUp: at.top - box.top > box.height - CHIP_ROOM.y,
			dim,
		};
	}
	return {
		marker,
		chip: { text, on: !dim && elapsed < CHIP_MS },
		last: { text, ago: agoLabel(elapsed) },
	};
}

/** The box of the live screen inside the pane, from the pane's and the canvas's client rectangles; the pane's own box when there is no canvas yet. */
export function screenBox(
	pane: { left: number; top: number; width: number; height: number },
	canvas: { left: number; top: number; width: number; height: number } | null,
): Box {
	if (!canvas || canvas.width <= 0 || canvas.height <= 0)
		return { left: 0, top: 0, width: pane.width, height: pane.height };
	return {
		left: canvas.left - pane.left,
		top: canvas.top - pane.top,
		width: canvas.width,
		height: canvas.height,
	};
}
