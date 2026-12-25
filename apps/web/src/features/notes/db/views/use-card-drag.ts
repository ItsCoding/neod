// Dragging a card with the pointer. A mouse takes it by moving; a finger or pen by resting on it first, so that a swipe
// still scrolls. The lanes are found in the page (`data-lane`), the place by the cards in the lane (`data-card`). The page
// scrolls by itself near the edges, and Escape gives up.
import {
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { LONG_PRESS_MS } from "@/features/native/long-press";

/** How far a mouse moves before it drags, and a finger may wander before it is a scroll. */
const MOUSE_SLOP = 4;
const TOUCH_SLOP = 10;
const EDGE = 48;
const MAX_SCROLL = 18;

export type CardDrag = {
	entry: string;
	/** The lane it was taken from. */
	from: string;
	/** The lane under the pointer, and the place in it among the other cards; absent where there is no place. */
	to: string | null;
	index?: number;
	width: number;
};

type Taken = { entry: string; from: string };

export function useCardDrag({
	board,
	enabled,
	ghost,
	onDrop,
}: {
	board: RefObject<HTMLElement | null>;
	enabled: boolean;
	/** The card that follows the pointer: it is placed directly, without drawing the board again. */
	ghost: RefObject<HTMLElement | null>;
	onDrop(drag: CardDrag & { to: string }): void;
}) {
	const [drag, setDrag] = useState<CardDrag | null>(null);
	const stop = useRef<(() => void) | null>(null);
	const at = useRef({ x: 0, y: 0, grabX: 0, grabY: 0 });
	const latest = useRef(onDrop);
	latest.current = onDrop;

	const place = useCallback(() => {
		const { x, y, grabX, grabY } = at.current;
		if (ghost.current)
			ghost.current.style.transform = `translate(${x - grabX}px, ${y - grabY}px)`;
	}, [ghost]);

	const cancel = useCallback(() => stop.current?.(), []);
	useEffect(() => cancel, [cancel]);

	// Once a finger has taken a card, it no longer scrolls. The listener is there before the finger is: the browser does not
	// ask one that was added during a touch.
	const dragging = useRef(false);
	useEffect(() => {
		const element = board.current;
		if (!element) return;
		const hold = (event: TouchEvent) => {
			if (dragging.current && event.cancelable) event.preventDefault();
		};
		element.addEventListener("touchmove", hold, { passive: false });
		return () => element.removeEventListener("touchmove", hold);
	});

	const start = useCallback(
		(event: ReactPointerEvent<HTMLElement>, taken: Taken) => {
			if (!enabled || event.button !== 0) return;
			const card = event.currentTarget;
			// A link and the card's own button are for clicking.
			if ((event.target as Element).closest("a, [data-nodrag]")) return;
			stop.current?.();
			const touch = event.pointerType !== "mouse";
			const id = event.pointerId;
			const from = { x: event.clientX, y: event.clientY };
			const rect = card.getBoundingClientRect();
			at.current = {
				...from,
				grabX: from.x - rect.left,
				grabY: from.y - rect.top,
			};
			let now: CardDrag | null = null;
			let frame = 0;
			let timer: ReturnType<typeof setTimeout> | undefined;

			const update = (next: CardDrag) => {
				const changed = !now || now.to !== next.to || now.index !== next.index;
				now = next;
				if (changed) setDrag(next);
			};
			const target = () => {
				if (!now) return;
				const { x, y } = at.current;
				const under = document.elementFromPoint(x, y);
				let lane = under?.closest<HTMLElement>("[data-lane]");
				// Below its cards a column goes on, all the way down the board.
				if (
					under &&
					(under === board.current || under.matches(".db-lanes")) &&
					board.current?.contains(under)
				)
					lane = [
						...board.current.querySelectorAll<HTMLElement>("[data-lane]"),
					].find((l) => {
						const box = l.getBoundingClientRect();
						return x >= box.left && x <= box.right && y > box.bottom;
					});
				if (!lane || !board.current?.contains(lane)) {
					update({ ...now, to: null, index: undefined });
					return;
				}
				const cards = [...lane.querySelectorAll<HTMLElement>("[data-card]")]
					.filter((c) => c.dataset.card !== taken.entry)
					.map((c) => c.getBoundingClientRect());
				update({
					...now,
					to: lane.dataset.lane as string,
					index:
						lane.dataset.folded === undefined
							? cards.filter((c) => c.top + c.height / 2 < y).length
							: undefined,
				});
			};
			const scroll = () => {
				const { x, y } = at.current;
				const speed = (near: number) =>
					Math.ceil((Math.min(EDGE, near) / EDGE) * MAX_SCROLL);
				let moved = false;
				for (
					let element: HTMLElement | null = board.current;
					element;
					element = element.parentElement
				) {
					const box = element.getBoundingClientRect();
					const sides = element === board.current;
					const down =
						element.scrollHeight > element.clientHeight &&
						/auto|scroll/.test(getComputedStyle(element).overflowY);
					const { scrollLeft, scrollTop } = element;
					if (sides && x < box.left + EDGE)
						element.scrollLeft -= speed(box.left + EDGE - x);
					else if (sides && x > box.right - EDGE)
						element.scrollLeft += speed(x - (box.right - EDGE));
					if (down && y < box.top + EDGE)
						element.scrollTop -= speed(box.top + EDGE - y);
					else if (down && y > box.bottom - EDGE)
						element.scrollTop += speed(y - (box.bottom - EDGE));
					moved ||=
						element.scrollLeft !== scrollLeft ||
						element.scrollTop !== scrollTop;
				}
				if (moved) target();
				frame = requestAnimationFrame(scroll);
			};
			const lift = () => {
				clearTimeout(timer);
				dragging.current = true;
				window.getSelection()?.removeAllRanges();
				update({
					entry: taken.entry,
					from: taken.from,
					to: taken.from,
					width: rect.width,
				});
				target();
				frame = requestAnimationFrame(scroll);
			};

			const end = () => {
				clearTimeout(timer);
				cancelAnimationFrame(frame);
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onCancel);
				window.removeEventListener("keydown", onKey, true);
				window.removeEventListener("contextmenu", onContext, true);
				dragging.current = false;
				stop.current = null;
				if (!now) return;
				now = null;
				setDrag(null);
				// The click that ends a drag opens nothing.
				const swallow = (click: Event) => {
					click.preventDefault();
					click.stopPropagation();
				};
				window.addEventListener("click", swallow, true);
				setTimeout(() => window.removeEventListener("click", swallow, true));
			};
			const onMove = (move: PointerEvent) => {
				if (move.pointerId !== id) return;
				at.current.x = move.clientX;
				at.current.y = move.clientY;
				if (!now) {
					const far = Math.hypot(move.clientX - from.x, move.clientY - from.y);
					if (touch) {
						if (far > TOUCH_SLOP) end();
						return;
					}
					if (far <= MOUSE_SLOP) return;
					lift();
				}
				place();
				target();
			};
			const onUp = (up: PointerEvent) => {
				if (up.pointerId !== id) return;
				const dropped = now;
				end();
				if (dropped && dropped.to !== null)
					latest.current({ ...dropped, to: dropped.to });
			};
			const onCancel = (cancelled: PointerEvent) => {
				if (cancelled.pointerId === id) end();
			};
			const onKey = (key: KeyboardEvent) => {
				if (key.key !== "Escape" || !now) return;
				key.preventDefault();
				key.stopPropagation();
				end();
			};
			// A finger that rests also asks for the context menu.
			const onContext = (menu: Event) => {
				if (touch) menu.preventDefault();
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onCancel);
			window.addEventListener("keydown", onKey, true);
			window.addEventListener("contextmenu", onContext, true);
			stop.current = end;
			if (touch) timer = setTimeout(lift, LONG_PRESS_MS);
			// A mouse marks no text on its way.
			else event.preventDefault();
		},
		[board, enabled, place],
	);

	// The ghost is drawn after the drag began.
	useEffect(() => {
		if (drag) place();
	}, [drag, place]);

	return { drag, start, cancel };
}
