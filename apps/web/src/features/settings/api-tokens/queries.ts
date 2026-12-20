export const API_TOKENS_QUERY_KEY = ["apiTokens", "list"] as const;

export const tokenCallsQueryKey = (id: string) =>
	["apiTokens", "calls", id] as const;

/** Rows of the call log one request asks for; a shorter page is the end of the log. */
export const CALLS_PAGE_SIZE = 50;
