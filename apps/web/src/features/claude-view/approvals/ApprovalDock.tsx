import type { ApprovalView } from "@neo/server";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useNow } from "./Countdown";
import { AnswerLockContext } from "./context";
import { FormCard } from "./FormCard";
import { PermissionCard } from "./PermissionCard";
import { PlanCard } from "./PlanCard";
import { QuestionCard } from "./QuestionCard";
import type { Approvals } from "./useApprovals";

/** How long an ended card stays before it fades away. */
export const FADE_MS = 10_000;

/** After a card itself arrived, ended, moved or changed its size, its answer buttons ignore taps this long. */
export const LOCK_MS = 1_000;

/** Of a waiting card's text this much stays in view in the lowest window, in px: its first lines. */
const TEXT_MIN = 48;

/** The card of a dialog by its kind. */
function Card({
	view,
	now,
	approvals,
	onShowTerminal,
}: {
	view: ApprovalView;
	now: number;
	approvals: Approvals;
	onShowTerminal(): void;
}) {
	const props = {
		view,
		now,
		onAnswer: approvals.answer,
		onShowTerminal,
	};
	switch (view.kind) {
		case "question":
			return <QuestionCard {...props} />;
		case "plan":
			return <PlanCard {...props} />;
		case "form":
			return <FormCard {...props} />;
		default:
			return <PermissionCard {...props} />;
	}
}

/**
 * The place of one card. After every render it looks where the card is (its number in the list, its top and its height) and whether it
 * still waits; when any of that is not what it was, the card is new, has ended, has moved or has changed its size, and its own answer
 * buttons ignore taps for `LOCK_MS`: a tap meant for the card that was there a moment ago, or the second tap of a double tap, answers
 * nothing. The other cards are not touched by it: a card that stays where it was can be answered while the cards around it change.
 */
function Slot({
	index,
	ended,
	children,
}: {
	index: number;
	ended: boolean;
	children: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const seen = useRef<{ sig: string; at: number } | null>(null);
	const [, wake] = useState(0);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		// where the card is on the screen, not in the dock: a dock that was scrolled and got shorter moves its cards without changing their offsets
		const box = el.getBoundingClientRect();
		const sig = `${index}:${ended ? "e" : "p"}:${Math.round(box.top)}:${Math.round(box.height)}`;
		if (seen.current?.sig === sig) return;
		seen.current = { sig, at: Date.now() };
		wake((n) => n + 1);
	});
	const at = seen.current?.at;
	const locked = at === undefined || Date.now() - at < LOCK_MS;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `at` moves the end of the lock, so the timer is armed again
	useEffect(() => {
		if (at === undefined) return;
		const left = LOCK_MS - (Date.now() - at);
		if (left <= 0) return;
		const timer = setTimeout(() => wake((n) => n + 1), left);
		return () => clearTimeout(timer);
	}, [at]);
	const touch = useCallback(() => {
		seen.current = { sig: seen.current?.sig ?? "", at: Date.now() };
		wake((n) => n + 1);
	}, []);
	const value = useMemo(() => ({ locked, touch }), [locked, touch]);
	return (
		<AnswerLockContext.Provider value={value}>
			<div ref={ref} className="cv-slot">
				{children}
			</div>
		</AnswerLockContext.Provider>
	);
}

/**
 * The cards above the composer, oldest first: what waits for an answer, and for a short while what just ended (so a tap that came
 * too late says why).
 */
export function ApprovalDock({
	approvals,
	onShowTerminal,
}: {
	approvals: Approvals;
	onShowTerminal(): void;
}) {
	const requests = approvals.message?.requests ?? [];
	const now = useNow(requests.length > 0);
	// the time each card was first seen ended: a card fades FADE_MS after that, whatever the server still lists
	const endedAt = useRef(new Map<string, number>());
	for (const view of requests) {
		if (view.state === "pending") endedAt.current.delete(view.id);
		else if (!endedAt.current.has(view.id))
			endedAt.current.set(view.id, view.answer?.at ?? Date.now());
	}
	// the cards keep the order the server lists them in: an ended card stays where it was until it fades, so nothing moves under a
	// finger because another card was answered (moving ended cards below the waiting ones moved the next Allow into the same place)
	const visible = requests.filter((view) => {
		const ended = endedAt.current.get(view.id);
		return ended === undefined || now - ended < FADE_MS;
	});
	// a card that grows or shrinks by itself (a long text loads, a fold opens) moves the cards below it without any of them rendering:
	// the dock renders again when a card changes its size, and every slot looks again
	const dock = useRef<HTMLDivElement>(null);
	const [, resized] = useState(0);
	const ids = visible.map((view) => view.id).join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: the cards to watch are the ones in `ids`
	useEffect(() => {
		const root = dock.current;
		if (!root || typeof ResizeObserver === "undefined") return;
		const watcher = new ResizeObserver(() => resized((n) => n + 1));
		for (const child of Array.from(root.children)) watcher.observe(child);
		return () => watcher.disconnect();
	}, [ids]);
	// A low window takes from the text of the cards, never from their buttons: each card keeps at least its head, the first lines
	// of its text and its buttons, and the dock at least the tallest of those. What is below the dock (the message box) gives way
	// then. Measured, as a row of buttons wraps to two or three lines in a narrow window.
	useLayoutEffect(() => {
		const root = dock.current;
		if (!root) return;
		let least = 0;
		for (const slot of Array.from(root.children) as HTMLElement[]) {
			const card = slot.querySelector<HTMLElement>(".cv-approval");
			const text = card?.querySelector<HTMLElement>(".cv-approval-body");
			if (!card || !text) continue;
			const waits = !card.classList.contains("is-ended");
			// everything of the card but its text, also what a slot that is still too low lets stick out
			const rest =
				card.offsetHeight -
				card.clientHeight +
				card.scrollHeight -
				text.offsetHeight;
			const height = rest + (waits ? Math.min(text.scrollHeight, TEXT_MIN) : 0);
			slot.style.minHeight = `${height}px`;
			if (waits) least = Math.max(least, height);
		}
		root.style.minHeight = least > 0 ? `${least}px` : "";
	});
	const { confirming } = approvals;
	// Confirm ignores taps for LOCK_MS after the dialog opened, like the cards: the second tap of a double tap on Allow must not
	// land on Confirm. The dialog counts as unlocked only once the timer ran for this very confirmation.
	const [unlocked, setUnlocked] = useState<unknown>(null);
	useEffect(() => {
		if (confirming === null) return;
		const timer = setTimeout(() => setUnlocked(confirming), LOCK_MS);
		return () => clearTimeout(timer);
	}, [confirming]);
	return (
		<>
			{visible.length === 0 ? null : (
				<div className="cv-dock" aria-live="polite" ref={dock}>
					{visible.map((view, index) => (
						<Slot
							key={view.id}
							index={index}
							ended={!(view.state === "pending" && now < view.deadline)}
						>
							<Card
								view={view}
								now={now}
								approvals={approvals}
								onShowTerminal={onShowTerminal}
							/>
						</Slot>
					))}
				</div>
			)}
			<ConfirmDialog
				open={confirming !== null}
				onOpenChange={(open) => {
					if (!open) approvals.cancel();
				}}
				title={
					confirming?.parts.alwaysIndex !== undefined
						? "Allow this and more?"
						: "Allow this?"
				}
				message={
					confirming ? (
						<>
							{confirming.summary}
							{confirming.command !== undefined ? (
								<code
									className="m"
									style={{
										display: "block",
										marginTop: 8,
										whiteSpace: "pre-wrap",
										wordBreak: "break-all",
									}}
								>
									{confirming.command}
								</code>
							) : null}
						</>
					) : null
				}
				confirmLabel="Confirm"
				danger
				confirmDisabled={confirming !== null && unlocked !== confirming}
				// not returned: the end of this send must not close the dialog of the next confirmation
				onConfirm={() => {
					void approvals.confirm();
				}}
			/>
		</>
	);
}
