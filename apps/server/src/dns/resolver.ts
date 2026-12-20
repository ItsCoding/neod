import { Resolver } from "node:dns/promises";

export interface DnsAnswer {
	/** `NOERROR` with addresses, `NODATA` (the name exists, no A record), `NXDOMAIN`, `REFUSED`, `SERVFAIL` or `TIMEOUT`. */
	rcode: string;
	addresses: string[];
}

export type QueryA = (
	server: string,
	name: string,
	opts?: { port?: number; timeoutMs?: number },
) => Promise<DnsAnswer>;

// c-ares reports the answer's code as the error code of the lookup.
const RCODES: Record<string, string> = {
	ENODATA: "NODATA",
	ENOTFOUND: "NXDOMAIN",
	EREFUSED: "REFUSED",
	ECONNREFUSED: "REFUSED",
	ESERVFAIL: "SERVFAIL",
	ETIMEOUT: "TIMEOUT",
};

/**
 * One A query to one server (never the system resolver, never a search list). `server` is an IP address; the answer is
 * the DNS rcode and the addresses. Used by Verify (1b.3a) and by 2b.4's rebind and DoH checks.
 */
export const queryA: QueryA = async (server, name, opts = {}) => {
	const resolver = new Resolver({ timeout: opts.timeoutMs ?? 3000, tries: 1 });
	resolver.setServers([
		server.includes(":")
			? `[${server}]:${opts.port ?? 53}`
			: `${server}:${opts.port ?? 53}`,
	]);
	try {
		return { rcode: "NOERROR", addresses: await resolver.resolve4(name) };
	} catch (error) {
		const code = (error as { code?: string }).code ?? "";
		return { rcode: RCODES[code] ?? "SERVFAIL", addresses: [] };
	}
};
