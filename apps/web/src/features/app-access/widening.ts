import { useCallback } from "react";
import {
	type ConfirmOptions,
	useConfirm,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { neoCode } from "@/lib/errors";

/** The server's refusal of a call that would open something beside a sign-in: what would open, then what to do instead. */
const REFUSAL = /^(.+?)\. Send widen: true \(your password is asked\), or .+$/s;

/** What the call would open beside a sign-in, when the server refused it for the want of `widen`; else null. */
export function openingOf(error: unknown): string | null {
	if (neoCode(error) !== "INVALID") return null;
	const what = REFUSAL.exec((error as Error).message)?.[1];
	return what === undefined ? null : `${what}.`;
}

/**
 * Runs a call that the server may refuse because it opens something beside a sign-in with neod. The refusal becomes the
 * password dialog, which lists what would open; after the password the call runs again with `widen: true`. `run` gets the
 * fields to add to its input. `widen` is never sent before the owner has read that sentence.
 */
export function useWidening() {
	const retry = useRetryAfterConfirm();
	const { requestConfirm } = useConfirm();
	return useCallback(
		async <T>(
			run: (extra: { widen?: true }) => Promise<T>,
			/**
			 * The caller's own lines for the password dialog: shown for a call that asks by itself, and under the server's
			 * sentence for one that is refused first.
			 */
			options?: ConfirmOptions,
		): Promise<T> => {
			try {
				return await retry(() => run({}), options);
			} catch (cause) {
				const what = openingOf(cause);
				if (what === null) throw cause;
				await requestConfirm({ summary: [what, ...(options?.summary ?? [])] });
				return retry(() => run({ widen: true }));
			}
		},
		[retry, requestConfirm],
	);
}
