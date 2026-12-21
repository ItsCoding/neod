import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { type HelperOp, releaseComment, tarballName } from "@neo/shared";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import type { ChildCall } from "../helper/child.js";
import { createNeoUpdateModule } from "../helper/neo-update.js";
import { type Handlers, runOp } from "../helper/ops.js";
import {
	gz,
	releaseEntries,
	releaseTarGz,
	tarBytes,
} from "../updates/fixtures.js";
import type { AgentHelper } from "./ops.js";
import { createReleaseHandlers } from "./release-ops.js";

// The route box 1 uses to update a box, end to end on one host: the agent's `release.put` and `release.apply` with the REAL root check
// behind them (the helper's `neo.update.stage` and `neo.update.apply`, with the self-update's verifier and a key folder of its own),
// in temporary folders. What release-ops.test.ts cannot show with a fake helper: that a build this box's root helper does not trust
// is refused on this route, that nothing is installed, and that nothing is left for a later apply. (The same on real hosts:
// tests/integration-real/box-update.test.ts.)

const sha = (b: Buffer | string) =>
	createHash("sha256").update(b).digest("hex");
const uid = () => process.getuid?.() ?? 0;

let dir = "";
let calls: ChildCall[];
let trusted: ReleaseTestKey;
let stranger: ReleaseTestKey;

beforeAll(() => {
	// ephemeral keys, made when the file runs (SLH-DSA signing is slow, so once); no secret reaches a disk of the repository
	trusted = makeReleaseTestKey("node");
	stranger = makeReleaseTestKey("node");
});

const at = (...parts: string[]) => join(dir, ...parts);

const APT_IDLE = [
	"neo-apt-check.service",
	"neo-apt-upgrade.service",
	"neo-apt-simulate.service",
	"neo-apt-security-on.service",
	"neo-apt-security-off.service",
]
	.map(
		(id) => `Id=${id}\nLoadState=loaded\nActiveState=inactive\nSubState=dead\n`,
	)
	.join("\n");

/** One host: the folders the helper reads, a running release 1.0.0, and `trusted` as the only key it knows. */
function host() {
	for (const name of [
		"uploads",
		"backups",
		"root",
		"releases",
		"scripts",
		"keys",
	]) {
		mkdirSync(at(name), { mode: 0o755, recursive: true });
		chmodSync(at(name), 0o755);
	}
	// the service user's folder is private to it (the agent's), as /var/lib/neo/updates is
	chmodSync(at("uploads"), 0o700);
	writeFileSync(
		at("passwd"),
		`root:x:0:0::/root:/bin/sh\nneo:x:${uid()}:1::/var/lib/neo:/usr/sbin/nologin\n`,
	);
	for (const script of ["run.sh", "rollback.sh"])
		writeFileSync(at("scripts", script), "#!/bin/sh\n", { mode: 0o755 });
	writeFileSync(at("keys", `${trusted.keyId}.pub`), trusted.pubText, {
		mode: 0o644,
	});
	mkdirSync(at("releases/1.0.0/app/drizzle/meta"), { recursive: true });
	writeFileSync(at("releases/1.0.0/VERSION"), "1.0.0\n");
	writeFileSync(
		at("releases/1.0.0/app/drizzle/meta/_journal.json"),
		JSON.stringify({
			version: "7",
			dialect: "sqlite",
			entries: Array.from({ length: 28 }, (_, idx) => ({ idx })),
		}),
	);
	symlinkSync("releases/1.0.0", at("current"));

	const module = createNeoUpdateModule({
		uploadsDir: at("uploads"),
		backupsDir: at("backups"),
		rootDir: at("root"),
		releasesDir: at("releases"),
		currentLink: at("current"),
		scriptsDir: at("scripts"),
		passwd: at("passwd"),
		neoUser: "neo",
		rootUid: uid(),
		systemdRun: "/usr/bin/systemd-run",
		systemctl: "/usr/bin/systemctl",
		run: async (call) => {
			calls.push(call);
			// `systemctl show` of the five apt units: none of them runs; `is-active` of neo-update: not active
			if (call.file.endsWith("systemctl") && call.args.includes("show"))
				return { code: 0, stdout: APT_IDLE };
			if (call.file.endsWith("systemctl"))
				return { code: 3, stdout: "inactive\n" };
			return { code: 0, stdout: "" };
		},
		resolveFd: async (_fd, expected) => expected,
		hostArch: "amd64",
		now: () => 1_700_000_000_000,
		newRunId: () => "0123456789abcdef",
		maxBytes: 50 * 1024 * 1024,
		keySources: [{ dir: at("keys"), scope: "any" }],
		highestFile: at("root/highest.json"),
		stagedInfoFile: at("root/staged.json"),
		stagedFilesDir: at("root/staged-files"),
		keptDir: at("root/kept"),
		statfs: async () => ({ bavail: 1e12 / 4096, bsize: 4096 }),
	});
	// what the agent's helper client is, with the helper's own argument checks
	const helper: AgentHelper = {
		async call(op, args) {
			return (await runOp(module.ops as Handlers, op as HelperOp, args)).result;
		},
	};
	const agent = createReleaseHandlers({
		uploadsDir: at("uploads"),
		releasesDir: at("releases"),
		statusFile: at("root/status.json"),
		running: () => "1.0.0",
		diskFree: async () => 10 * 1024 * 1024 * 1024,
		helper,
	});
	return agent;
}

interface Sent {
	tarball: Buffer;
	manifest: string;
	signature: string;
}

/** A signed 1.1.0 for this host (amd64, newer than 1.0.0, one migration more than it has). */
function signedBuild(signer: ReleaseTestKey): Sent {
	const version = "1.1.0";
	const arch = "amd64";
	const tarball = releaseTarGz({ version, arch, migrations: 30 });
	const file = tarballName(version, arch);
	const manifest = `${JSON.stringify(
		{
			format: "neo-release",
			v: 1,
			channel: "release",
			version,
			arch,
			file,
			sha256: sha(tarball),
			size: tarball.length,
			unpackedBytes: 5_000_000,
			published: "2027-01-12T10:04:11Z",
			commit: "a".repeat(40),
			security: false,
			minFrom: "0.0.0",
			migrations: 30,
			notes: "",
		},
		null,
		2,
	)}\n`;
	const signature = signer.sign(
		Buffer.from(manifest),
		releaseComment({ channel: "release", version, arch, file }),
	);
	return { tarball, manifest, signature };
}

/** What box 1 does for `release.put`: the arguments and then the bytes (the transfer check is of what is sent, so it passes). */
async function send(agent: ReturnType<typeof host>, s: Sent): Promise<void> {
	const signal = new AbortController().signal;
	const start = await agent.put(
		{
			sha256: sha(s.tarball),
			bytes: s.tarball.length,
			manifest: s.manifest,
			signature: s.signature,
		},
		{ signal },
	);
	const output = new PassThrough();
	const lines: string[] = [];
	output.on("data", (c: Buffer) => lines.push(c.toString("utf8")));
	await start.run({ input: Readable.from([s.tarball]), output, signal });
	expect(JSON.parse(lines.join("").trim())).toEqual({ done: true });
}

const apply = (agent: ReturnType<typeof host>) =>
	agent.apply({}, { signal: new AbortController().signal });

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-agent-route-")));
	calls = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Nothing was installed, started, staged or left behind. */
function expectUntouched(): void {
	expect(readlinkSync(at("current"))).toBe("releases/1.0.0");
	expect(readdirSync(at("releases"))).toEqual(["1.0.0"]);
	expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	// the root folder: no copy of the build, no staged.json, no run status, no raised highest.json
	expect(readdirSync(at("root"))).toEqual([]);
	expect(existsSync(at("root/highest.json"))).toBe(false);
	// the service user's folder: no pending.* is left for a later apply
	expect(readdirSync(at("uploads"))).toEqual([]);
}

describe("release.put then release.apply with the real root check", () => {
	test("the control: a build signed by the key this host trusts is staged and the installer is started", async () => {
		const agent = host();
		await send(agent, signedBuild(trusted));
		await expect(apply(agent)).resolves.toEqual({
			runId: "0123456789abcdef",
			version: "1.1.0",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toHaveLength(1);
		expect(existsSync(at("root/staged.json"))).toBe(true);
		expect(readdirSync(at("uploads"))).toEqual([]);
	});

	test("a build whose tarball was changed after signing is refused, nothing is installed and nothing is left", async () => {
		const agent = host();
		const good = signedBuild(trusted);
		// the same release with one file of the same length changed: a whole, valid archive of the size the manifest says, so only the
		// hash in the signed manifest tells it from the build that was signed
		const raw = tarBytes(
			releaseEntries({ version: "1.1.0", arch: "amd64", migrations: 30 }),
		);
		const at0 = raw.indexOf("// main\n");
		expect(at0).toBeGreaterThan(0);
		// (one letter of the file is tried until the compressed archive has the very same length)
		let swapped: Buffer | null = null;
		for (const letter of "bcdefghjklmnopqrstuvwxyz") {
			raw.write(`// ${letter}ain\n`, at0);
			const candidate = gz(raw);
			if (candidate.length === good.tarball.length) {
				swapped = candidate;
				break;
			}
		}
		if (!swapped) throw new Error("no archive of the same length was found");
		expect(sha(swapped)).not.toBe(sha(good.tarball));
		await send(agent, { ...good, tarball: swapped });
		await expect(apply(agent)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not match its manifest"),
		});
		expectUntouched();
	});

	test("a build whose manifest was changed after signing is refused, nothing is installed and nothing is left", async () => {
		const agent = host();
		const good = signedBuild(trusted);
		await send(agent, {
			...good,
			manifest: good.manifest.replace('"notes": ""', '"notes": "changed"'),
		});
		await expect(apply(agent)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not match"),
		});
		expectUntouched();
	});

	test("a build signed by a key this host does not trust is refused, nothing is installed and nothing is left", async () => {
		const agent = host();
		await send(agent, signedBuild(stranger));
		await expect(apply(agent)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not trust"),
		});
		expectUntouched();
	});

	test("a refused build does not stay in the way: the next, trusted send is installed", async () => {
		const agent = host();
		await send(agent, signedBuild(stranger));
		await expect(apply(agent)).rejects.toMatchObject({ code: "INVALID" });
		await send(agent, signedBuild(trusted));
		await expect(apply(agent)).resolves.toMatchObject({ version: "1.1.0" });
	});
});
