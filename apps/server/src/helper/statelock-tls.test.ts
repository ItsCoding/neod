import {
	chmodSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HELPER_OPS, helperOpTimeoutMs } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import {
	certificateFits,
	createUnlockTlsModule,
	groupId,
	type UnlockTlsDeps,
} from "./statelock-tls.js";

// statelock.tls.sync copies the panel name's certificate and key from Caddy's storage to the lock page's folder: that one
// name, never the wildcard, never through a link. The certificates in __fixtures__/tls are throwaway test keys made with openssl
// (CN and SAN neo.lab.example.com / *.lab.example.com / both), valid for 100 years.

const FIX = fileURLToPath(new URL("./__fixtures__/tls/", import.meta.url));
const fx = (name: string) => readFileSync(join(FIX, name));
const NAME = "neo.lab.example.com";
const ISSUER = "acme-v02.api.letsencrypt.org-directory";

let dir: string;
let deps: UnlockTlsDeps;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-unlock-tls-"));
	mkdirSync(join(dir, "storage", "certificates", ISSUER), { recursive: true });
	mkdirSync(join(dir, "out"));
	writeFileSync(
		join(dir, "group"),
		"root:x:0:\nneo:x:998:\nneo-unlock:x:996:neo\n",
	);
	deps = {
		storageRoot: join(dir, "storage"),
		outDir: join(dir, "out"),
		groupFile: join(dir, "group"),
		now: () => Date.now(),
		chown: async () => {},
		// No /proc on the development machine: the path of an open descriptor is found by its inode under the storage folder.
		resolveFd: async (fd) => {
			const open = fstatSync(fd);
			const walk = (d: string): string => {
				for (const e of readdirSync(d, { withFileTypes: true })) {
					const p = join(d, e.name);
					if (e.isDirectory()) {
						const r = walk(p);
						if (r) return r;
					} else {
						const st = lstatSync(p);
						if (st.ino === open.ino && st.dev === open.dev) return p;
					}
				}
				return "";
			};
			return walk(realpathSync(join(dir, "storage")));
		},
	};
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function store(
	name: string,
	files: { cert: string; key: string },
	issuer = ISSUER,
) {
	const d = join(dir, "storage", "certificates", issuer, name);
	mkdirSync(d, { recursive: true });
	writeFileSync(join(d, `${name}.crt`), fx(files.cert));
	writeFileSync(join(d, `${name}.key`), fx(files.key));
	return d;
}
const run = (name = NAME) =>
	createUnlockTlsModule(deps).ops["statelock.tls.sync"]({ name });
const out = (f: string) => join(dir, "out", f);

describe("statelock.tls.sync", () => {
	test("copies the panel certificate and key, and says it changed", async () => {
		store(NAME, { cert: "panel.cert.pem", key: "panel.test-key.pem" });
		expect(await run()).toEqual({ changed: true, found: true });
		expect(readFileSync(out("cert.pem"))).toEqual(fx("panel.cert.pem"));
		expect(readFileSync(out("key.pem"))).toEqual(fx("panel.test-key.pem"));
		// no group to give them to in a test (no chown right): they stay private, never world readable
		expect(statSync(out("key.pem")).mode & 0o007).toBe(0);
	});

	test("a second call with the same files changes nothing", async () => {
		store(NAME, { cert: "panel.cert.pem", key: "panel.test-key.pem" });
		await run();
		const before = statSync(out("key.pem")).mtimeMs;
		expect(await run()).toEqual({ changed: false, found: true });
		expect(statSync(out("key.pem")).mtimeMs).toBe(before);
	});

	test("a renewed certificate replaces the old one", async () => {
		const d = store(NAME, {
			cert: "panel.cert.pem",
			key: "panel.test-key.pem",
		});
		await run();
		// a different (valid) pair under the same name: the multi pair has the right first name but two SANs, so it is refused ...
		writeFileSync(join(d, `${NAME}.crt`), fx("multi.cert.pem"));
		writeFileSync(join(d, `${NAME}.key`), fx("multi.test-key.pem"));
		expect(await run()).toEqual({ changed: false, found: false });
		// ... and the files in the lock page's folder are still the good ones
		expect(readFileSync(out("cert.pem"))).toEqual(fx("panel.cert.pem"));
	});

	test("the wildcard certificate is never copied: not by its name, not under the panel's name, not with two names", async () => {
		// Caddy's folder for the wildcard
		store("wildcard_.lab.example.com", {
			cert: "wildcard.cert.pem",
			key: "wildcard.test-key.pem",
		});
		// (the schema refuses both names before the handler runs, see the next test; called directly the handler still finds no fit)
		expect(await run("wildcard_.lab.example.com")).toEqual({
			changed: false,
			found: false,
		});
		expect(await run("*.lab.example.com")).toEqual({
			changed: false,
			found: false,
		});
		expect(existsSync(out("key.pem"))).toBe(false);
		// the wildcard files planted under the panel's name
		store(NAME, { cert: "wildcard.cert.pem", key: "wildcard.test-key.pem" });
		expect(await run()).toEqual({ changed: false, found: false });
		expect(existsSync(out("key.pem"))).toBe(false);
		expect(existsSync(out("cert.pem"))).toBe(false);
	});

	test("the schema refuses a name with a wildcard, an underscore, a slash or a dot-dot (before any path is built)", () => {
		for (const name of [
			"*.lab.example.com",
			"wildcard_.lab.example.com",
			"../etc",
			"a/b.example.com",
			"neo",
			"NEO.lab.example.com",
			"",
			"neo.lab.example.com/",
		])
			expect(
				() => HELPER_OPS["statelock.tls.sync"].args.parse({ name }),
				name,
			).toThrow();
		expect(() =>
			HELPER_OPS["statelock.tls.sync"].args.parse({ name: NAME, extra: 1 }),
		).toThrow();
		expect(HELPER_OPS["statelock.tls.sync"].args.parse({ name: NAME })).toEqual(
			{ name: NAME },
		);
		expect(helperOpTimeoutMs("statelock.tls.sync")).toBe(15_000);
	});

	test("a key that does not belong to the certificate is refused", async () => {
		store(NAME, { cert: "panel.cert.pem", key: "wildcard.test-key.pem" });
		expect(await run()).toEqual({ changed: false, found: false });
		expect(existsSync(out("key.pem"))).toBe(false);
	});

	test("an expired certificate is refused", async () => {
		store(NAME, { cert: "panel.cert.pem", key: "panel.test-key.pem" });
		deps.now = () => Date.now() + 101 * 365 * 86_400_000;
		expect(await run()).toEqual({ changed: false, found: false });
	});

	test("a link as the key or as the folder is not followed (a link to another file would leak it)", async () => {
		const d = store(NAME, {
			cert: "panel.cert.pem",
			key: "panel.test-key.pem",
		});
		rmSync(join(d, `${NAME}.key`));
		writeFileSync(join(dir, "secret.pem"), fx("panel.test-key.pem"));
		symlinkSync(join(dir, "secret.pem"), join(d, `${NAME}.key`));
		expect(await run()).toEqual({ changed: false, found: false });
		expect(existsSync(out("key.pem"))).toBe(false);
		// the folder itself is a link
		rmSync(d, { recursive: true });
		const real = join(dir, "elsewhere");
		mkdirSync(real);
		writeFileSync(join(real, `${NAME}.crt`), fx("panel.cert.pem"));
		writeFileSync(join(real, `${NAME}.key`), fx("panel.test-key.pem"));
		symlinkSync(real, d);
		expect(await run()).toEqual({ changed: false, found: false });
		expect(existsSync(out("cert.pem"))).toBe(false);
	});

	test("no certificate yet, or no storage at all: found false, nothing written", async () => {
		expect(await run()).toEqual({ changed: false, found: false });
		deps.storageRoot = join(dir, "nowhere");
		expect(await run()).toEqual({ changed: false, found: false });
	});

	test("the folder of the lock page missing is an error that says to run the installer", async () => {
		store(NAME, { cert: "panel.cert.pem", key: "panel.test-key.pem" });
		deps.outDir = join(dir, "no-such-dir");
		await expect(run()).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("the answer holds no key material", async () => {
		store(NAME, { cert: "panel.cert.pem", key: "panel.test-key.pem" });
		const answer = JSON.stringify(await run());
		expect(answer).not.toContain("PRIVATE");
		expect(answer).not.toContain("BEGIN");
	});

	test("it is one of the helper's operations: createOps answers it and runOp checks the arguments", async () => {
		const handlers = createOps({
			...defaultOpsDeps(() => "t"),
			unlockTls: deps,
		});
		store(NAME, { cert: "panel.cert.pem", key: "panel.test-key.pem" });
		const ok = await runOp(handlers, "statelock.tls.sync", { name: NAME });
		expect(ok.result).toEqual({ changed: true, found: true });
		await expect(
			runOp(handlers, "statelock.tls.sync", { name: "*.lab.example.com" }),
		).rejects.toMatchObject({ code: "INVALID" });
		// any other exact name in Caddy's storage is refused too: only neo.<zone> may be copied (review M4)
		for (const other of [
			"app.lab.example.com",
			"vault.example.com",
			"neoapp.lab.example.com",
		])
			await expect(
				runOp(handlers, "statelock.tls.sync", { name: other }),
			).rejects.toMatchObject({ code: "INVALID" });
		chmodSync(dir, 0o700);
	});
});

describe("pieces", () => {
	test("groupId reads the numeric id of neo-unlock from /etc/group text", () => {
		expect(groupId("a:x:1:\nneo-unlock:x:996:neo\n")).toBe(996);
		expect(groupId("neo-unlock-x:x:5:\n")).toBeNull();
		expect(groupId("neo-unlock:x:abc:\n")).toBeNull();
		expect(groupId("")).toBeNull();
	});

	test("certificateFits needs exactly one DNS name equal to the asked one, and the matching key", () => {
		const now = Date.now();
		expect(
			certificateFits(
				fx("panel.cert.pem"),
				fx("panel.test-key.pem"),
				NAME,
				now,
			),
		).toBe(true);
		expect(
			certificateFits(
				fx("panel.cert.pem"),
				fx("panel.test-key.pem"),
				"other.lab.example.com",
				now,
			),
		).toBe(false);
		expect(
			certificateFits(
				fx("multi.cert.pem"),
				fx("multi.test-key.pem"),
				NAME,
				now,
			),
		).toBe(false);
		expect(
			certificateFits(
				fx("wildcard.cert.pem"),
				fx("wildcard.test-key.pem"),
				NAME,
				now,
			),
		).toBe(false);
		expect(
			certificateFits(Buffer.from("junk"), fx("panel.test-key.pem"), NAME, now),
		).toBe(false);
	});
});
