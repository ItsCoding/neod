/**
 * Terminal addresses (spec 14, 3.1). `?instance=` tells the Terminal windows of the desktop apart; an address without one is
 * the main window's. Every address the Terminal writes goes through `terminalHref`.
 */

const INSTANCE = /^[a-z0-9]{1,16}$/;

/** The window token of a search value, or undefined. `main` is the main window's name in the tab lists, not a token. */
export function instanceOf(value: unknown): string | undefined {
	return typeof value === "string" && INSTANCE.test(value) && value !== "main"
		? value
		: undefined;
}

/** The session a terminal address shows (`/terminal/<id>`), if it is one. */
export function sessionIdOf(href: string): string | undefined {
	const [, app, id] = (href.split(/[?#]/, 1)[0] ?? "").split("/");
	if (
		app !== "terminal" ||
		!id ||
		id === "sessions" ||
		id === "new" ||
		id === "servers"
	) {
		return undefined;
	}
	return id;
}

export type TerminalSearch = {
	instance?: string | undefined;
	mode?: "mirror" | undefined;
	takeover?: true | undefined;
	history?: true | undefined;
	view?: "chat" | undefined;
	target?: string | undefined;
	cwd?: string | undefined;
	command?: string | undefined;
	server?: string | undefined;
	add?: true | undefined;
};

/**
 * `path` (which may already carry a query) with `search`, `instance` written first. When `search` names `instance`, it
 * replaces the one `path` has; `instance: undefined` takes it away (the main window). Otherwise `path` keeps its own.
 */
export function terminalHref(
	path: string,
	search: TerminalSearch = {},
): string {
	const entries = Object.entries(search).filter(
		([key, value]) => key !== "instance" && value !== undefined,
	);
	const [pathname = path, query] = path.split("?", 2);
	const params = new URLSearchParams(query);
	const instance = instanceOf(
		"instance" in search ? search.instance : params.get("instance"),
	);
	// Nothing to add or take away: the address stays as it was written (no re-encoding).
	if (
		entries.length === 0 &&
		instance === (params.get("instance") ?? undefined)
	)
		return path;
	params.delete("instance");
	for (const [key, value] of entries) params.set(key, String(value));
	const all = new URLSearchParams(instance ? { instance } : {});
	for (const [key, value] of params) all.append(key, value);
	const written = all.toString();
	return written === "" ? pathname : `${pathname}?${written}`;
}
