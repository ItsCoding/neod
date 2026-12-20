import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { NeoError, type ParsedGitUrl } from "@neo/shared";
import { isSafeAddress } from "../iso/ssrf.js";

/** Where a git child connects: the one address neo judged, and the port. A name is never looked up a second time. */
export interface PinnedAddress {
	ip: string;
	port: number;
}

export interface PinDeps {
	/** Every address of a name (a seam for tests); default `dns.lookup` with `all`. */
	resolve?: (host: string) => Promise<string[]>;
	/** The host's own addresses (a seam for tests). */
	own?: string[];
}

const resolveAll = (host: string): Promise<string[]> =>
	new Promise((resolve, reject) =>
		dnsLookup(host, { all: true }, (error, answers) =>
			error ? reject(error) : resolve(answers.map((a) => a.address)),
		),
	);

/**
 * The address a git child is pinned to (D15): the host of the URL is resolved ONCE, here, every answer must be allowed,
 * and the child is told to connect to that address (`http.curloptResolve`, `ssh -o HostName`). Loopback, link-local,
 * the host's own addresses and the like are refused always; private ranges only with `allowLan`. A refusal happens
 * before any connection is made.
 */
export async function resolvePinned(
	url: ParsedGitUrl,
	opts: { allowLan: boolean },
	deps: PinDeps = {},
): Promise<PinnedAddress> {
	const port = url.port ?? (url.kind === "https" ? 443 : 22);
	const refuse = () =>
		new NeoError(
			"INVALID",
			opts.allowLan
				? `${url.host} resolves to an address neod does not connect to`
				: `${url.host} is on a private or local address; allow the local network for this repository to use it`,
		);
	const ok = (ip: string) => isSafeAddress(ip, opts.allowLan, deps.own);
	if (isIP(url.host) !== 0) {
		if (!ok(url.host)) throw refuse();
		return { ip: url.host, port };
	}
	let answers: string[];
	try {
		answers = await (deps.resolve ?? resolveAll)(url.host);
	} catch {
		throw new NeoError("UNAVAILABLE", `${url.host} could not be resolved`);
	}
	const first = answers[0];
	if (first === undefined)
		throw new NeoError("UNAVAILABLE", `${url.host} has no address`);
	// One unsafe answer refuses the host: a name that also answers an internal address is a rebinding set-up.
	if (!answers.every(ok)) throw refuse();
	// Prefer IPv4 for the pin (the dev and the home networks are v4).
	const v4 = answers.find((a) => isIP(a) === 4);
	return { ip: v4 ?? first, port };
}
