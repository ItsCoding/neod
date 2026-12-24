import type { ComposeCheck } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { messageOf } from "@/features/docker/useStacks";
import { sourceOf, type WizardState } from "@/features/docker/wizard/state";
import { trpcClient } from "@/lib/trpc";

const DEBOUNCE_MS = 450;

/**
 * `stacks.compose.validate` for the wizard's source, 450 ms after the last change. An inline stack sends its text; a
 * directory or git stack sends the source (the server reads the file; the text is empty). `box`: the other box it is
 * asked for, which takes less than this server. While that box is away (`hold`) nothing is asked, and its last answer
 * stays. An answer of one box is never given for another. `again` asks once more, after a check that failed.
 */
export function useComposeCheck(
	s: WizardState,
	{ box, hold = false }: { box?: string | undefined; hold?: boolean },
): {
	check: ComposeCheck | null;
	checking: boolean;
	error: string | null;
	again: () => void;
} {
	const [answer, setAnswer] = useState<{
		box: string | undefined;
		check: ComposeCheck;
	} | null>(null);
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [asked, setAsked] = useState(0);
	const generation = useRef(0);

	const source = sourceOf(s);
	const ready =
		source !== null &&
		(s.src === "inline"
			? s.text.trim() !== ""
			: s.src === "dir"
				? s.composeFile !== null
				: s.git.test.state === "ok");
	const text = s.src === "inline" ? s.text : "";
	const sourceJson = JSON.stringify(source);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `sourceJson` stands for `source`, `asked` asks again
	useEffect(() => {
		const mine = ++generation.current;
		if (!ready || !source) {
			setAnswer(null);
			setChecking(false);
			setError(null);
			return;
		}
		if (hold) {
			setChecking(false);
			return;
		}
		setChecking(true);
		const timer = setTimeout(() => {
			trpcClient.stacks.compose.validate
				.mutate({ text, source, ...(box ? { box } : {}) })
				.then((result) => {
					if (generation.current !== mine) return;
					setAnswer({ box, check: result });
					setError(null);
				})
				.catch((cause: unknown) => {
					if (generation.current !== mine) return;
					setAnswer(null);
					setError(messageOf(cause, "The compose file could not be checked."));
				})
				.finally(() => {
					if (generation.current === mine) setChecking(false);
				});
		}, DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [ready, text, sourceJson, box, hold, asked]);

	return {
		check: answer && answer.box === box ? answer.check : null,
		checking,
		error,
		again: () => setAsked((n) => n + 1),
	};
}
