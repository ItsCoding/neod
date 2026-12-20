// Run on a dev target with the release's Node: one DNS query to one server, nothing else.
//   node dns-query.mjs <server> <name> [A|AAAA] [port]
// Prints one JSON line { rcode, addresses }. The rcodes are those of apps/server/src/dns/resolver.ts.
import { Resolver } from "node:dns/promises";

const [server, name, type = "A", port = "53"] = process.argv.slice(2);
const resolver = new Resolver({ timeout: 3000, tries: 1 });
resolver.setServers([`${server}:${port}`]);
const RCODES = {
	ENODATA: "NODATA",
	ENOTFOUND: "NXDOMAIN",
	EREFUSED: "REFUSED",
	ECONNREFUSED: "REFUSED",
	ESERVFAIL: "SERVFAIL",
	ETIMEOUT: "TIMEOUT",
};
try {
	const addresses =
		type === "AAAA"
			? await resolver.resolve6(name)
			: await resolver.resolve4(name);
	console.log(JSON.stringify({ rcode: "NOERROR", addresses }));
} catch (error) {
	console.log(
		JSON.stringify({ rcode: RCODES[error.code] ?? "SERVFAIL", addresses: [] }),
	);
}
