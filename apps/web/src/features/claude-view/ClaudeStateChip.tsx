import type { ClaudeProbe } from "@neo/shared";

const WORDS: Partial<Record<ClaudeProbe["state"], string>> = {
	busy: "Claude is working",
	waiting: "Claude needs you",
	idle: "Claude is finished",
};

export const claudeStateWords = (
	state: ClaudeProbe["state"] | undefined,
): string | undefined => state && WORDS[state];

/** What Claude does in a session on a saved server, where the toggle of a chat view would be; nothing while unknown. */
export function ClaudeStateChip({ state }: { state?: ClaudeProbe["state"] }) {
	const words = claudeStateWords(state);
	return words ? (
		<output className="cv-chip" data-state={state}>
			{words}
		</output>
	) : null;
}
