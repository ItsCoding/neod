import type { StackOp } from "@neo/shared";

/** Why nothing else is done with a stack now, for the owner. */
export const busyText = (op: StackOp): string =>
	op === "data-move"
		? "The data of this app is being moved or deleted; wait for that to finish"
		: `The stack is busy (${op}); wait for it to finish`;
