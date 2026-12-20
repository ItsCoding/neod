import type { ApprovalView } from "@neo/server";
import { createContext, useContext } from "react";

/** What the thread needs to know of the approvals: which tool calls wait for the owner, which were answered through neo. */
export interface ApprovalsContextValue {
	pendingByToolUse: ReadonlyMap<string, ApprovalView>;
	answeredToolUses: ReadonlySet<string>;
}

export const EMPTY_APPROVALS: ApprovalsContextValue = {
	pendingByToolUse: new Map(),
	answeredToolUses: new Set(),
};

export const ApprovalsContext =
	createContext<ApprovalsContextValue>(EMPTY_APPROVALS);

export const useApprovalsContext = () => useContext(ApprovalsContext);

export function contextOf(
	requests: readonly ApprovalView[],
	answered: readonly string[],
	now: number,
): ApprovalsContextValue {
	const pendingByToolUse = new Map<string, ApprovalView>();
	for (const view of requests)
		if (view.toolUse && view.state === "pending" && now < view.deadline)
			pendingByToolUse.set(view.toolUse, view);
	return { pendingByToolUse, answeredToolUses: new Set(answered) };
}

/**
 * The lock of one card: `locked` is true for a second after the card itself arrived, ended, moved or changed its size, and the answer
 * buttons of that card ignore taps meanwhile, so a second tap meant for another card cannot land on a card that moved under the
 * finger. A card that stays where it was is not locked by what happens to the other cards. `touch` starts the lock at once (a button
 * of the card that is about to change its size).
 */
export const AnswerLockContext = createContext<{
	locked: boolean;
	touch(): void;
}>({ locked: false, touch: () => {} });

export const useAnswerLock = () => useContext(AnswerLockContext).locked;

export const useLockTouch = () => useContext(AnswerLockContext).touch;

/**
 * The props of an answer button. A button that cannot work yet (an answer is missing) is natively `disabled`. While the card is locked
 * or an answer is under way it stays focusable with `aria-disabled` and ignores the press: a native `disabled` takes the keyboard
 * focus away, and the focus would not come back.
 */
export function answerButton(
	busy: boolean,
	onPress: () => void,
	unusable = false,
) {
	return {
		disabled: unusable || undefined,
		"aria-disabled": busy || undefined,
		...(busy ? { className: "has-reason" } : {}),
		onClick: busy ? undefined : onPress,
	};
}
