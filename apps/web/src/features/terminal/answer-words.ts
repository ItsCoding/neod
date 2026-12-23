import type { TargetAnswer } from "@neo/shared";

/** The tag of a target that is slow or does not answer. */
export const ANSWER_LABEL: Record<TargetAnswer["state"], string> = {
	slow: "Slow to respond",
	silent: "Not responding · retrying",
};

/** Every 30 s for this host, a machine and a box; a saved server that keeps silent is asked after longer and longer. */
function again(seconds: number): string {
	if (seconds <= 30) return `every ${seconds} seconds`;
	const minutes = Math.round(seconds / 60);
	return `after ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** The sentence behind the tag. It says how the target answers; why, neod does not know. `timed`: with how long it takes. */
export function answerText(
	answer: TargetAnswer,
	name: string,
	timed = true,
): string {
	return answer.state === "slow"
		? `${name} is responding very slowly${timed ? ` (${answer.seconds} s)` : ""}. It may be under heavy load. Your sessions are kept.`
		: `${name} is not responding right now. Your sessions are kept, and neod tries again ${again(answer.retrySeconds)}.`;
}
