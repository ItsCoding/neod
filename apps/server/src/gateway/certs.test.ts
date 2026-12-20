import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:tls";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { coversName, probeCertificate } from "./certs.js";

// A local TLS server with a certificate from a test CA, made with openssl.
let dir: string;
let server: Server;
let port: number;
let caPem: string;

const openssl = (...args: string[]) =>
	execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-certs-test-"));
	openssl("genrsa", "-out", "ca.key", "2048");
	openssl(
		"req",
		"-x509",
		"-new",
		"-key",
		"ca.key",
		"-sha256",
		"-days",
		"30",
		"-subj",
		"/CN=Neo Test CA",
		"-out",
		"ca.pem",
	);
	openssl("genrsa", "-out", "leaf.key", "2048");
	openssl(
		"req",
		"-new",
		"-key",
		"leaf.key",
		"-subj",
		"/CN=neo.lab.example.test",
		"-out",
		"leaf.csr",
	);
	writeFileSync(
		join(dir, "ext.cnf"),
		"subjectAltName=DNS:*.lab.example.test\n",
	);
	openssl(
		"x509",
		"-req",
		"-in",
		"leaf.csr",
		"-CA",
		"ca.pem",
		"-CAkey",
		"ca.key",
		"-CAcreateserial",
		"-days",
		"30",
		"-sha256",
		"-extfile",
		"ext.cnf",
		"-out",
		"leaf.pem",
	);
	caPem = readFileSync(join(dir, "ca.pem"), "utf8");
	server = createServer(
		{
			key: readFileSync(join(dir, "leaf.key")),
			cert: readFileSync(join(dir, "leaf.pem")),
		},
		(socket) => socket.end(),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	port = typeof address === "object" && address ? address.port : 0;
});

afterAll(() => {
	server.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("probeCertificate", () => {
	test("reports the issuer, the expiry and the names of the served certificate", async () => {
		const probe = await probeCertificate("127.0.0.1", "neo.lab.example.test", {
			port,
		});
		expect(probe?.issuer).toBe("Neo Test CA");
		expect(probe?.sans).toEqual(["*.lab.example.test"]);
		expect(probe?.notAfter).toBeGreaterThan(Date.now() + 25 * 86_400_000);
		expect(probe?.notAfter).toBeLessThan(Date.now() + 31 * 86_400_000);
	});

	test("with the test CA the chain and the name are verified", async () => {
		expect(
			await probeCertificate("127.0.0.1", "neo.lab.example.test", {
				port,
				ca: caPem,
			}),
		).not.toBeNull();
		// a name the certificate does not cover
		expect(
			await probeCertificate("127.0.0.1", "neo.other.example", {
				port,
				ca: caPem,
			}),
		).toBeNull();
	});

	test("without the CA the system roots do not know it: verification fails closed", async () => {
		// An empty CA string is still "a CA was given": the chain does not verify.
		expect(
			await probeCertificate("127.0.0.1", "neo.lab.example.test", {
				port,
				ca: "",
			}),
		).toBeNull();
	});

	test("nobody listening, or no TLS at all, is null and does not hang", async () => {
		expect(
			await probeCertificate("127.0.0.1", "x.example", {
				port: 1,
				timeoutMs: 500,
			}),
		).toBeNull();
	});
});

describe("coversName", () => {
	test.each([
		[["*.lab.example.test"], "neo.lab.example.test", true],
		[["*.lab.example.test"], "a.b.lab.example.test", false],
		[["*.lab.example.test"], "lab.example.test", false],
		[["neo.lab.example.test"], "neo.lab.example.test", true],
		[["*.example.test"], "neo.lab.example.test", false],
		[[], "neo.lab.example.test", false],
	])("%j covers %s: %s", (sans, name, expected) => {
		expect(coversName(sans, name)).toBe(expected);
	});
});
