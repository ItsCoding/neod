import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { createServer, type Server } from "node:tls";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ResolvedAppTarget } from "./app-target.js";
import { probeTarget, trustedRoots, upstreamServerName } from "./apps.js";

// A real TLS handshake against a local server whose certificate is signed by a throw-away CA. Needs the openssl binary
// (the tests are skipped without it).
const hasOpenssl = (() => {
	try {
		execFileSync("openssl", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

let dir: string;
let ca: string;
const servers: Server[] = [];

function openssl(...args: string[]): void {
	execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
}

/** A certificate signed by the CA for the given subjectAltName (`DNS:...` or `IP:...`). */
function leaf(name: string, san: string): { key: string; cert: string } {
	writeFileSync(join(dir, `${name}.cnf`), `subjectAltName=${san}\n`);
	openssl(
		"req",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
		"-nodes",
		"-keyout",
		`${name}.key`,
		"-out",
		`${name}.csr`,
		"-subj",
		`/CN=${name}`,
	);
	openssl(
		"x509",
		"-req",
		"-in",
		`${name}.csr`,
		"-CA",
		"ca.pem",
		"-CAkey",
		"ca.key",
		"-CAcreateserial",
		"-out",
		`${name}.pem`,
		"-days",
		"2",
		"-extfile",
		`${name}.cnf`,
	);
	return {
		key: readFileSync(join(dir, `${name}.key`), "utf8"),
		cert: readFileSync(join(dir, `${name}.pem`), "utf8"),
	};
}

async function listen(credentials: {
	key: string;
	cert: string;
}): Promise<number> {
	const server = createServer(credentials, (socket) => socket.end());
	// a handshake that fails on the client side is an error here too; nothing to do with it
	server.on("tlsClientError", () => undefined);
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return (server.address() as AddressInfo).port;
}

const target = (
	port: number,
	hostname: string,
	resolved: string[] | null,
): ResolvedAppTarget => ({
	ip: "127.0.0.1",
	port,
	scheme: "https",
	hostname,
	resolved,
});

describe.skipIf(!hasOpenssl)(
	"probeTarget verifies the certificate the way Caddy will",
	() => {
		let byName: number;
		let byIp: number;
		let selfSigned: number;

		beforeAll(async () => {
			dir = mkdtempSync(join(tmpdir(), "neo-probe-"));
			openssl(
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:prime256v1",
				"-nodes",
				"-keyout",
				"ca.key",
				"-out",
				"ca.pem",
				"-days",
				"2",
				"-subj",
				"/CN=test-ca",
				"-addext",
				"basicConstraints=critical,CA:TRUE",
				"-addext",
				"keyUsage=critical,keyCertSign",
			);
			ca = readFileSync(join(dir, "ca.pem"), "utf8");
			byName = await listen(leaf("byname", "DNS:nas.example.test"));
			byIp = await listen(leaf("byip", "IP:127.0.0.1"));
			// a self-signed certificate that no CA vouches for
			openssl(
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:prime256v1",
				"-nodes",
				"-keyout",
				"self.key",
				"-out",
				"self.pem",
				"-days",
				"2",
				"-subj",
				"/CN=nas.example.test",
				"-addext",
				"subjectAltName=DNS:nas.example.test",
			);
			selfSigned = await listen({
				key: readFileSync(join(dir, "self.key"), "utf8"),
				cert: readFileSync(join(dir, "self.pem"), "utf8"),
			});
		});

		afterAll(async () => {
			await Promise.all(
				servers.map(
					(s) => new Promise<void>((resolve) => s.close(() => resolve())),
				),
			);
			rmSync(dir, { recursive: true, force: true });
		});

		test("a name typed: a certificate for that name is trusted, even though it is dialled by IP", async () => {
			const result = await probeTarget(
				target(byName, "nas.example.test", ["127.0.0.1"]),
				3000,
				ca,
			);
			expect(result).toEqual({ tcp: "ok", certificate: "trusted" });
		});

		test("a name typed: a certificate for another name is untrusted", async () => {
			const result = await probeTarget(
				target(byName, "other.example.test", ["127.0.0.1"]),
				3000,
				ca,
			);
			expect(result.certificate).toBe("untrusted");
		});

		test("an IP typed: the certificate is verified against the IP, a name-only certificate is untrusted", async () => {
			const named = await probeTarget(
				target(byName, "127.0.0.1", null),
				3000,
				ca,
			);
			expect(named.certificate).toBe("untrusted");
			const ip = await probeTarget(target(byIp, "127.0.0.1", null), 3000, ca);
			expect(ip.certificate).toBe("trusted");
		});

		test("a name typed: a certificate for the IP only is untrusted (Caddy sends the name)", async () => {
			const result = await probeTarget(
				target(byIp, "nas.example.test", ["127.0.0.1"]),
				3000,
				ca,
			);
			expect(result.certificate).toBe("untrusted");
		});

		test("a self-signed certificate and an unknown CA are untrusted, nothing is trusted by accident", async () => {
			const self = await probeTarget(
				target(selfSigned, "nas.example.test", ["127.0.0.1"]),
				3000,
				ca,
			);
			expect(self.certificate).toBe("untrusted");
			// without the test CA (the system roots) the CA-signed certificate is untrusted as well
			const system = await probeTarget(
				target(byName, "nas.example.test", ["127.0.0.1"]),
			);
			expect(system.certificate).toBe("untrusted");
		});

		test("a CA that lands in the system bundle after the first probe is trusted by the next one", async () => {
			const late = await listen(leaf("late", "DNS:late.home.test"));
			const bundle = mkdtempSync(join(tmpdir(), "neo-bundle-"));
			const file = join(bundle, "ca-certificates.crt");
			try {
				writeFileSync(file, "");
				const roots = async () =>
					(await trustedRoots({ rootCertificates: [] }, [file], [])).join("\n");
				const probe = async () =>
					probeTarget(
						target(late, "late.home.test", ["127.0.0.1"]),
						3000,
						await roots(),
					);
				expect((await probe()).certificate).toBe("untrusted");
				writeFileSync(file, ca);
				expect((await probe()).certificate).toBe("trusted");
			} finally {
				rmSync(bundle, { recursive: true, force: true });
			}
		});
	},
);

describe("upstreamServerName", () => {
	test("is the typed name for https, and nothing for an IP or for http", () => {
		expect(
			upstreamServerName({ scheme: "https", hostname: "nas.example.com" }),
		).toBe("nas.example.com");
		expect(
			upstreamServerName({ scheme: "https", hostname: "192.168.1.50" }),
		).toBe(undefined);
		expect(
			upstreamServerName({ scheme: "http", hostname: "nas.example.com" }),
		).toBe(undefined);
	});
});

describe("probeTarget without TLS", () => {
	test("a port nobody listens on is refused, and https then says unknown", async () => {
		const result = await probeTarget(
			target(1, "nas.example.test", ["127.0.0.1"]),
		);
		expect(result).toEqual({ tcp: "refused", certificate: "unknown" });
	});
});

describe("trustedRoots: what Caddy trusts, which is the host's store and nothing else", () => {
	const tmp = () => mkdtempSync(join(tmpdir(), "neo-roots-"));
	const source = {
		rootCertificates: ["node-bundled"],
		getCACertificates: () => ["node-system-list"],
	};

	test("with a system store the answer is that store only: Node's bundled roots are not added", async () => {
		const d = tmp();
		try {
			const file = join(d, "ca-certificates.crt");
			writeFileSync(file, "the-store\n");
			expect(await trustedRoots(source, [join(d, "nope"), file], [])).toEqual([
				"the-store\n",
			]);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});

	test("the first bundle file that exists counts, and it is read again on every call (Node's own list is read once per process)", async () => {
		const d = tmp();
		try {
			const file = join(d, "ca-certificates.crt");
			writeFileSync(file, "before\n");
			expect(await trustedRoots(source, [file], [])).toEqual(["before\n"]);
			writeFileSync(file, "before\nthe-owners-home-ca\n");
			expect(await trustedRoots(source, [file], [])).toEqual([
				"before\nthe-owners-home-ca\n",
			]);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});

	test("a certificate file dropped into a system directory counts (Go reads them too); hashed links within it and other files do not", async () => {
		const d = tmp();
		try {
			const dir = join(d, "certs");
			mkdirSync(dir);
			const cert =
				"-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
			writeFileSync(join(dir, "dropped.crt"), cert);
			writeFileSync(join(dir, "notes.txt"), "not a certificate");
			// a link to a file of the same directory is the same certificate (the hashed names): not read again
			symlinkSync("dropped.crt", join(dir, "abcd1234.0"));
			// a link to a file elsewhere is read (the layout of /etc/ssl/certs on Debian)
			writeFileSync(join(d, "elsewhere.pem"), cert.replace("AAAA", "BBBB"));
			symlinkSync(join(d, "elsewhere.pem"), join(dir, "linked.pem"));
			const bundle = join(dir, "ca-certificates.crt");
			writeFileSync(bundle, cert.replace("AAAA", "CCCC"));
			const got = await trustedRoots(source, [bundle], [dir]);
			expect(got.filter((t) => t.includes("CCCC"))).toHaveLength(1);
			expect(got.filter((t) => t.includes("AAAA"))).toHaveLength(1);
			expect(got.filter((t) => t.includes("BBBB"))).toHaveLength(1);
			expect(got.some((t) => t.includes("not a certificate"))).toBe(false);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});

	test("without any store (a development machine) Node's roots are the fallback; an old Node or a failing API leaves the bundled ones", async () => {
		const d = tmp();
		try {
			expect(
				await trustedRoots(source, [join(d, "nope")], [join(d, "none")]),
			).toEqual(["node-bundled", "node-system-list"]);
			expect(
				await trustedRoots({ rootCertificates: ["node-bundled"] }, [], []),
			).toEqual(["node-bundled"]);
			expect(
				await trustedRoots(
					{
						rootCertificates: ["node-bundled"],
						getCACertificates: () => {
							throw new Error("no store");
						},
					},
					[],
					[],
				),
			).toEqual(["node-bundled"]);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});

	test("the real defaults answer with something to verify against", async () => {
		expect(typeof tls.getCACertificates).toBe("function");
		expect((await trustedRoots()).length).toBeGreaterThan(0);
	});
});
