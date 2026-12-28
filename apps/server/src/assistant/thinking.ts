// What a request that carries a history to a Claude model says about thinking.
//
// neod never turns thinking off (Opus 5.6 and Sonnet 5.6 could not), and a thinking block is only taken back into the history
// it was made in. A chat's history can change between two requests, so the API is asked to leave out blocks that no longer fit.
//
// The setting is only valid with adaptive thinking (with thinking `disabled` it is a 400) and with its beta header (without it,
// a 400 too). They are therefore given here as one value: `@ai-sdk/anthropic` adds the header for the setting, and reads it all
// from `providerOptions.anthropic`, which no other provider reads. A single request without a history needs none of this.

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** The `providerOptions.anthropic` of such a request: thinking, what happens to a block that no longer fits, and the effort. */
export function thinkingOptions(effort: Effort) {
	return {
		thinking: {
			type: "adaptive" as const,
			blockBinding: { prefixMismatchBehavior: "drop_block" as const },
		},
		effort,
	};
}

/** The API's refusal of Opus, which needs 30 days of data retention, on an account that keeps less. */
export const isRetentionRefusal = (
	model: string | undefined,
	status: number | undefined,
	message: unknown,
) =>
	status === 400 &&
	model?.startsWith("claude-opus-") === true &&
	/data retention/i.test(String(message));
