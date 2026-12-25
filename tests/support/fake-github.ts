// A stand-in for api.github.com in tests: a `fetch` that answers from what the test puts in and records what was asked.
// No request leaves the process. Made-up accounts and pull requests only.

export interface FakePull {
	number: number;
	title: string;
	/** Who opened it. */
	login: string;
	openedAt: number;
	mergedAt?: number;
	closedAt?: number;
}

export interface Asked {
	url: string;
	headers: Record<string, string>;
}

export function fakeGithub() {
	const asked: Asked[] = [];
	/** `owner/repo` to its pull requests, and which tokens may read it. */
	const repos = new Map<string, { pulls: FakePull[]; tokens: string[] }>();
	const users = new Map<string, string>();
	let next: ((url: URL) => Response | undefined) | undefined;

	const iso = (at: number | undefined) =>
		at === undefined ? null : new Date(at).toISOString();
	const json = (body: unknown, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { "content-type": "application/json", ...headers },
		});
	const status = (code: number, headers: Record<string, string> = {}) =>
		new Response(code === 304 ? null : "{}", { status: code, headers });

	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, name) => {
			headers[name] = value;
		});
		asked.push({ url: url.href, headers });
		const forced = next?.(url);
		if (forced) return forced;
		const token = headers.authorization?.replace(/^Bearer /, "") ?? "";
		const login = users.get(token);
		if (!login) return status(401);
		if (url.pathname === "/user") return json({ login });
		const found = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url.pathname);
		const repo = found && repos.get(found[1] as string);
		if (!repo?.tokens.includes(token)) return status(404);
		const updated = (p: FakePull) => p.closedAt ?? p.mergedAt ?? p.openedAt;
		const list = [...repo.pulls].sort((a, b) => updated(b) - updated(a));
		const etag = `"${list.map((p) => `${p.number}:${updated(p)}`).join(",")}"`;
		if (headers["if-none-match"] === etag) return status(304);
		const page = Number(url.searchParams.get("page") ?? 1);
		return json(
			list.slice((page - 1) * 100, page * 100).map((p) => ({
				number: p.number,
				html_url: `https://github.com/${found?.[1]}/pull/${p.number}`,
				title: p.title,
				state: p.mergedAt || p.closedAt ? "closed" : "open",
				created_at: iso(p.openedAt),
				updated_at: iso(updated(p)),
				merged_at: iso(p.mergedAt),
				closed_at: iso(p.closedAt ?? p.mergedAt),
				user: { login: p.login },
				body: "a text neod has no use for",
			})),
			{ etag },
		);
	}) as typeof globalThis.fetch;

	return {
		fetch,
		asked,
		/** A token GitHub knows, and whose it is. */
		user(token: string, login: string) {
			users.set(token, login);
		},
		forget(token: string) {
			users.delete(token);
		},
		repo(name: string, tokens: string[], pulls: FakePull[] = []) {
			repos.set(name, { tokens, pulls });
		},
		/** Answers the next requests itself, until it returns nothing. */
		answer(how: ((url: URL) => Response | undefined) | undefined) {
			next = how;
		},
	};
}
