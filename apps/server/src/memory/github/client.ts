import { z } from "zod";

// The two questions neod asks GitHub: whose key this is, and a repository's pull requests. Only api.github.com is ever
// asked, and a redirect to anywhere else is not followed, so a token goes nowhere else.

const API = "https://api.github.com";
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 4 * 1024 * 1024;
const HOPS = 2;
const PER_PAGE = 100;
/** A wait where GitHub says it is limited and not until when. */
const WAIT_MS = 60 * 60_000;

export type GithubAnswer<T> =
	| { kind: "ok"; body: T; etag: string | null; more: boolean }
	/** Unchanged since the etag. */
	| { kind: "same" }
	/** The token is not accepted. */
	| { kind: "refused" }
	/** The token may not read this. */
	| { kind: "no-access" }
	| { kind: "limited"; until: number }
	| { kind: "unreachable" };

const When = z.iso.datetime({ offset: true });
const Pull = z.object({
	number: z.number().int().positive(),
	html_url: z.string().max(500).startsWith("https://github.com/"),
	title: z.string(),
	created_at: When,
	updated_at: When,
	merged_at: When.nullable(),
	closed_at: When.nullable(),
	user: z.object({ login: z.string() }).nullable(),
});

export interface GithubPull {
	number: number;
	url: string;
	title: string;
	/** Who opened it. */
	login: string | null;
	openedAt: number;
	updatedAt: number;
	mergedAt: number | null;
	closedAt: number | null;
}

export interface GithubClient {
	user(token: string): Promise<GithubAnswer<string>>;
	/** Newest changed first, 100 a page. */
	pulls(
		token: string,
		repository: string,
		page: number,
		etag?: string,
	): Promise<GithubAnswer<GithubPull[]>>;
}

const at = (text: string | null) => (text === null ? null : Date.parse(text));

/** A title as one line, not longer than a screen needs. */
const oneLine = (text: string) => text.replace(/\p{C}+/gu, " ").slice(0, 300);

/** The body, or null when it is longer than neod reads. */
async function read(response: Response): Promise<unknown> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	// a web stream is one to read piece by piece; not every set of types says so
	const body = response.body as unknown as AsyncIterable<Uint8Array> | null;
	for await (const chunk of body ?? []) {
		size += chunk.byteLength;
		if (size > MAX_BYTES) return null;
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createGithubClient(
	fetch: typeof globalThis.fetch,
	clock: () => number,
): GithubClient {
	async function ask(
		token: string,
		path: string,
		etag?: string,
	): Promise<GithubAnswer<unknown>> {
		let url = new URL(path, API);
		try {
			for (let hop = 0; hop <= HOPS; hop++) {
				const response = await fetch(url, {
					headers: {
						accept: "application/vnd.github+json",
						authorization: `Bearer ${token}`,
						"user-agent": "neod-memory",
						...(etag && { "if-none-match": etag }),
					},
					redirect: "manual",
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
				const { status, headers } = response;
				if (status === 200) {
					const body = await read(response);
					return body === null
						? { kind: "unreachable" }
						: {
								kind: "ok",
								body,
								etag: headers.get("etag"),
								more: Array.isArray(body) && body.length === PER_PAGE,
							};
				}
				await response.body?.cancel();
				if (status === 304) return { kind: "same" };
				if (status === 401) return { kind: "refused" };
				const after = Number(headers.get("retry-after"));
				const spent = headers.get("x-ratelimit-remaining") === "0";
				if (status === 429 || (status === 403 && (spent || after > 0))) {
					const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
					return {
						kind: "limited",
						until:
							after > 0
								? clock() + after * 1000
								: reset > 0
									? reset
									: clock() + WAIT_MS,
					};
				}
				if (status === 403 || status === 404) return { kind: "no-access" };
				const location = headers.get("location");
				if (status < 300 || status >= 400 || !location) break;
				// a renamed repository answers from another address of the same host
				url = new URL(location, url);
				if (url.origin !== API) break;
			}
		} catch {
			// no network, no answer in time, or an answer that is no JSON
		}
		return { kind: "unreachable" };
	}

	return {
		async user(token) {
			const answer = await ask(token, "/user");
			if (answer.kind !== "ok") return answer;
			const found = z
				.object({ login: z.string().max(100) })
				.safeParse(answer.body);
			return found.success
				? { ...answer, body: found.data.login }
				: { kind: "unreachable" };
		},
		async pulls(token, repository, page, etag) {
			const query = `state=all&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`;
			const answer = await ask(
				token,
				`/repos/${repository}/pulls?${query}`,
				etag,
			);
			if (answer.kind !== "ok") return answer;
			const found = z.array(Pull).safeParse(answer.body);
			if (!found.success) return { kind: "unreachable" };
			return {
				...answer,
				body: found.data.map((pull) => ({
					number: pull.number,
					url: pull.html_url,
					title: oneLine(pull.title),
					login: pull.user?.login ?? null,
					openedAt: Date.parse(pull.created_at),
					updatedAt: Date.parse(pull.updated_at),
					mergedAt: at(pull.merged_at),
					closedAt: at(pull.closed_at),
				})),
			};
		},
	};
}
