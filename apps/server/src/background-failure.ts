import { redact } from "./jobs/redact.js";

const MAX_MESSAGE = 500;

/**
 * A background job failed (a poll, a reconcile, a sample): the journal gets the error class and its message, so a failing
 * reconcile can be diagnosed on the host. The message goes through the redaction of the job logs (a secret shape never
 * reaches the journal) and is cut short; nothing else of the error (no stack, no cause) is logged.
 */
export function logBackgroundFailure(
	log: { error: (fields: Record<string, unknown>, message: string) => void },
	what: string,
	error: unknown,
): void {
	log.error(
		{
			name: error instanceof Error ? error.name : "unknown",
			...(error instanceof Error
				? { message: redact(error.message).slice(0, MAX_MESSAGE) }
				: {}),
		},
		what,
	);
}
