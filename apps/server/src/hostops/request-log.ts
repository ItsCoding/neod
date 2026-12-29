import { LogController } from "fastify";

// The server logs each request, two lines to the system's log. The page that follows this log asks every two seconds: with a line about
// each of its questions, the next answer would always hold the last question.

const LOG_READS =
	/^\/trpc\/ops\.journal\.[a-zA-Z]+(?:,ops\.journal\.[a-zA-Z]+)*(?:\?|$)/;

/**
 * Whether a request asks for the system's log and nothing else. One that asks for something else in the same breath is logged: a name in
 * the address must not hide another request. Reading changes nothing, so what is left out here is no trace of an action.
 */
export const readsHostLog = (request: {
	method: string;
	url: string;
}): boolean => request.method === "GET" && LOG_READS.test(request.url);

export const quietHostLogReads = (): LogController =>
	new LogController({
		disableRequestLogging: (request) =>
			readsHostLog(request as { method: string; url: string }),
	});
