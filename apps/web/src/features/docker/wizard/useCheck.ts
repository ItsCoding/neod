import type { ComposeCheck } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { messageOf } from "@/features/docker/useStacks";
import { sourceOf, type WizardState } from "@/features/docker/wizard/state";
import { trpcClient } from "@/lib/trpc";

const DEBOUNCE_MS = 450;

/**
 * `stacks.compose.validate` for the wizard's source, 450 ms after the last change. An inline stack sends its text; a
 * directory or git stack sends the source (the server reads the file; the text is empty).
 */
export function useComposeCheck(s: WizardState): {
	check: ComposeCheck | null;
	checking: boolean;
	error: string | null;
} {
	const [check, setCheck] = useState<ComposeCheck | null>(null);
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState<string | null>(null);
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
	// another box takes less than this server: it is asked as the box would have it
	const box = s.box === "local" ? undefined : s.box;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `sourceJson` stands for `source`
	useEffect(() => {
		if (!ready || !source) {
			setCheck(null);
			setChecking(false);
			setError(null);
			return;
		}
		const mine = ++generation.current;
		setChecking(true);
		const timer = setTimeout(() => {
			trpcClient.stacks.compose.validate
				.mutate({ text, source, ...(box ? { box } : {}) })
				.then((result) => {
					if (generation.current !== mine) return;
					setCheck(result);
					setError(null);
				})
				.catch((cause: unknown) => {
					if (generation.current !== mine) return;
					setCheck(null);
					setError(messageOf(cause, "The compose file could not be checked."));
				})
				.finally(() => {
					if (generation.current === mine) setChecking(false);
				});
		}, DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [ready, text, sourceJson, box]);

	return { check, checking, error };
}
