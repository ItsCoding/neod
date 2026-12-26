import type { HostTimeView } from "@neo/shared";

/**
 * Where neod can be opened once the server is called `to`: the origins that are built from the old name, with the new one in
 * its place, the HTTPS names that stay, the one by its IP address, and the one in use (`here`). `meanwhile`: the one in use,
 * where it holds the old name and so works only until the network has learned the new one.
 */
export function openAfterRename(
	open: HostTimeView["open"],
	to: string,
	here: string,
): { addresses: string[]; meanwhile: string | null } {
	const renamed = open.byName.map((origin) => {
		const url = new URL(origin);
		const rest = url.hostname.replace(/^[^.]*/, "");
		return `${url.protocol}//${to}${rest}${url.port ? `:${url.port}` : ""}`;
	});
	const meanwhile =
		open.byName.includes(here) && !renamed.includes(here) ? here : null;
	const addresses = new Set([
		...renamed,
		...open.kept,
		...(open.byAddress ? [open.byAddress] : []),
		...(meanwhile ? [] : [here]),
	]);
	return { addresses: [...addresses], meanwhile };
}
