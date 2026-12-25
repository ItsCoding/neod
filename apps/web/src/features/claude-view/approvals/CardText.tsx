import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

/** Of a waiting card's text this much stays in view in the lowest window, in px: its first lines. */
const TEXT_MIN = 48;
/** The height of the row below the text (`.cv-card-foot`): "More below" and the note that an answer is confirmed, in px. */
const FOOT_HEIGHT = 20;

/**
 * A low window takes from the text of the dock's cards, never from their buttons: each card keeps at least its head, the first
 * lines of its text and its buttons, and the dock at least the tallest of those. What is below the dock (the message box) gives
 * way then. Measured, as a row of buttons wraps to two or three lines in a narrow window.
 */
export function fitDock(root: HTMLElement) {
	let least = 0;
	for (const slot of Array.from(root.children) as HTMLElement[]) {
		const card = slot.querySelector<HTMLElement>(".cv-approval");
		const box = card?.querySelector<HTMLElement>(".cv-approval-text");
		const text = box?.querySelector<HTMLElement>(".cv-approval-body");
		if (!card || !box || !text) continue;
		const waits = !card.classList.contains("is-ended");
		// everything of the card but its text, also what a slot that is still too low lets stick out
		const rest =
			card.offsetHeight -
			card.clientHeight +
			card.scrollHeight -
			box.offsetHeight;
		// a choice under "Always…" that warns has to fit into the text as a whole
		const warned = Array.from(
			text.querySelectorAll(".cv-always-warn"),
			(warning) => warning.parentElement?.offsetHeight ?? 0,
		);
		const lowest = Math.max(TEXT_MIN, ...warned);
		// with the note the row below the text is always there; without it only where the text is cut
		const shown = box.querySelector(".cv-needs-factor")
			? Math.min(text.scrollHeight, lowest) + FOOT_HEIGHT
			: Math.min(text.scrollHeight, lowest + FOOT_HEIGHT);
		const height = rest + (waits ? shown : 0);
		slot.style.minHeight = `${height}px`;
		if (waits) least = Math.max(least, height);
	}
	root.style.minHeight = least > 0 ? `${least}px` : "";
}

/**
 * A card's text, which scrolls between the head and the buttons, and below it what must not scroll away: that an answer is
 * confirmed (`confirm`), and, where the text does not fit, that there is more. Such a text is a tab stop, so the keyboard can
 * scroll it.
 */
export function CardText({
	confirm,
	children,
}: {
	confirm?: boolean;
	children: ReactNode;
}) {
	const box = useRef<HTMLDivElement>(null);
	const text = useRef<HTMLDivElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const note = useRef<HTMLSpanElement>(null);
	const [state, setState] = useState<"fits" | "more" | "end">("fits");
	const look = useCallback(() => {
		const outer = box.current;
		const el = text.current;
		if (!outer || !el) return;
		// against the box around text and row, so that a row that only says "More below" does not change the answer
		const kept = note.current?.parentElement?.offsetHeight ?? 0;
		if (el.scrollHeight <= outer.clientHeight - kept + 1) {
			setState("fits");
			return;
		}
		const end = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
		// a hidden button cannot keep the focus
		if (end && document.activeElement === more.current) el.focus();
		setState(end ? "end" : "more");
	}, []);
	useLayoutEffect(look);
	// sizes that change without a render here: the window, a fold that opens, a plan that has loaded
	useEffect(() => {
		const outer = box.current;
		const el = text.current;
		if (!outer || !el || typeof ResizeObserver === "undefined") return;
		const watcher = new ResizeObserver(look);
		for (const node of [outer, el, ...Array.from(el.children)])
			watcher.observe(node);
		return () => watcher.disconnect();
	});
	const scrolls = state !== "fits";
	return (
		<div className="cv-approval-text" ref={box}>
			<div
				className="cv-approval-body"
				ref={text}
				onScroll={look}
				{...(scrolls
					? { tabIndex: 0, role: "group", "aria-label": "What is asked" }
					: {})}
			>
				{children}
			</div>
			{scrolls || confirm ? (
				<div className="cv-card-foot">
					{scrolls ? (
						// at the end it is only hidden: nothing moves
						<button
							type="button"
							ref={more}
							className={`cv-more${state === "end" ? " is-end" : ""}`}
							onClick={() => {
								const el = text.current;
								if (el) el.scrollTop += Math.max(el.clientHeight - 16, 16);
							}}
						>
							More below <span aria-hidden="true">↓</span>
						</button>
					) : null}
					{confirm ? (
						<span ref={note} className="cv-cap cv-needs-factor">
							Asks you to confirm
						</span>
					) : null}
				</div>
			) : null}
		</div>
	);
}
