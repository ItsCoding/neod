// Why something failed, in words for a person: what the browser says about a request that got no answer ("Failed to fetch")
// means nothing to anybody.
import { TRPCClientError } from "@trpc/client";
import { errorText } from "@/lib/errors";

export const NO_ANSWER =
	"neod did not answer. Check the connection and try again.";

const BROWSERS_WORDS =
	/failed to fetch|networkerror|load failed|network request failed/i;

export function plainError(error: unknown, fallback?: string): string {
	// An answer of neod carries its data; without it there was none, or something in between spoke.
	if (error instanceof TRPCClientError && !error.data) return NO_ANSWER;
	if (error instanceof Error && BROWSERS_WORDS.test(error.message))
		return NO_ANSWER;
	return errorText(error, fallback);
}
