import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	channelOf,
	manifestName,
	NeoStagedFile,
	releaseComment,
	signatureName,
	tarballName,
} from "@neo/shared";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import { extractTarGz } from "../updates/extract.js";
import {
	gz,
	releaseEntries,
	releaseTarGz,
	tarBytes,
} from "../updates/fixtures.js";
import { scanRelease } from "../updates/release.js";
import type { ChildCall } from "./child.js";
import { createNeoUpdateModule, type NeoUpdateDeps } from "./neo-update.js";
import type { Handlers } from "./ops.js";
import { runOp } from "./ops.js";
import { NOTHING_RUNS } from "./systemd-standin.js";

// What the root check must never reach before the signature, the version rules and the tarball's hash passed.
vi.mock("../updates/release.js", async (original) => {
	const real = await original<typeof import("../updates/release.js")>();
	return { ...real, scanRelease: vi.fn(real.scanRelease) };
});
vi.mock("../updates/extract.js", async (original) => {
	const real = await original<typeof import("../updates/extract.js")>();
	return { ...real, extractTarGz: vi.fn(real.extractTarGz) };
});

const sha = (buffer: Buffer | string) =>
	createHash("sha256").update(buffer).digest("hex");

let dir: string;
let calls: ChildCall[];
let unitActive: boolean;
/** What `systemctl is-active` prints when it exits non-zero ("inactive", "activating", ...). */
let unitState: string;
let systemdRunCode: number;
/** What `systemctl show` of the five apt units prints, and its exit code. */
let aptShow: string;
let showCode: number;
/** Free bytes the fake `statfs` reports. */
let freeBytes: number;

const aptBlock = (id: string, active: string, sub: string, load = "loaded") =>
	`Id=${id}\nLoadState=${load}\nActiveState=${active}\nSubState=${sub}\n`;
const APT_IDLE = `${NOTHING_RUNS}\n${[
	"neo-apt-check.service",
	"neo-apt-upgrade.service",
	"neo-apt-simulate.service",
	"neo-apt-security-on.service",
	"neo-apt-security-off.service",
]
	.map((id, i) =>
		// one finished run (active, exited) and the rest never started: neither blocks an update
		i === 0
			? aptBlock(id, "active", "exited")
			: aptBlock(id, "inactive", "dead"),
	)
	.join("\n")}`;

const uid = () => process.getuid?.() ?? 0;
const pathIn = (base: string, name: string) => join(base, name);
const path = (name: string) => pathIn(dir, name);

/** Makes the folders of one host in `base`. */
function layout(base: string) {
	for (const name of [
		"uploads",
		"backups",
		"root",
		"releases",
		"scripts",
		"keys",
		"keys/nightly",
	]) {
		mkdirSync(pathIn(base, name), { mode: 0o755, recursive: true });
		chmodSync(pathIn(base, name), 0o755);
	}
	writeFileSync(
		pathIn(base, "passwd"),
		`root:x:0:0::/root:/bin/sh\nneo:x:${uid()}:1::/var/lib/neo:/usr/sbin/nologin\n`,
	);
	for (const script of ["run.sh", "rollback.sh"])
		writeFileSync(pathIn(base, `scripts/${script}`), "#!/bin/sh\n", {
			mode: 0o755,
		});
}

function make(over: Partial<NeoUpdateDeps> = {}, base = dir) {
	const p = (name: string) => pathIn(base, name);
	const deps: NeoUpdateDeps = {
		uploadsDir: p("uploads"),
		backupsDir: p("backups"),
		rootDir: p("root"),
		releasesDir: p("releases"),
		currentLink: p("current"),
		scriptsDir: p("scripts"),
		passwd: p("passwd"),
		neoUser: "neo",
		rootUid: uid(),
		systemdRun: "/usr/bin/systemd-run",
		systemctl: "/usr/bin/systemctl",
		run: async (call) => {
			calls.push(call);
			if (call.file.endsWith("systemctl") && call.args.includes("show"))
				return { code: showCode, stdout: aptShow };
			if (call.file.endsWith("systemctl"))
				return {
					code: unitActive ? 0 : 3,
					stdout: unitActive ? "active\n" : unitState,
				};
			return { code: systemdRunCode, stdout: "" };
		},
		// no /proc here: the descriptor is the file that was opened, as far as a test can know
		resolveFd: async (_fd, expected) => expected,
		hostArch: "amd64",
		now: () => 1_700_000_000_000,
		newRunId: () => "0123456789abcdef",
		maxBytes: 50 * 1024 * 1024,
		keySources: [
			{ dir: p("keys"), scope: "any" },
			{ dir: p("keys/nightly"), scope: "nightly" },
			{ dir: p("hostkeys"), scope: "any" },
		],
		highestFile: p("root/highest.json"),
		stagedInfoFile: p("root/staged.json"),
		stagedFilesDir: p("root/staged-files"),
		keptDir: p("root/kept"),
		statfs: async () => ({ bavail: freeBytes / 4096, bsize: 4096 }),
		...over,
	};
	const module = createNeoUpdateModule(deps);
	return { deps, ops: module.ops as Handlers };
}

// ---- signed builds -----------------------------------------------------------------------------------------------------------

let key: ReleaseTestKey;
let other: ReleaseTestKey;

beforeAll(() => {
	// Ephemeral keys made once for the file (SLH-DSA signing is slow); the secrets never reach the disk of the repository.
	key = makeReleaseTestKey("node");
	other = makeReleaseTestKey("node");
});

interface BuildOptions {
	version?: string;
	channel?: string;
	arch?: "amd64" | "arm64";
	migrations?: number;
	minFrom?: string;
	signer?: "key" | "other";
	/** The trusted comment, when it should not be the one the manifest asks for. */
	comment?: string;
	/** The VERSION / architecture / migrations inside the tarball, when they should differ from the manifest. */
	tar?: { version?: string; arch?: "amd64" | "arm64"; migrations?: number };
	tarball?: Buffer;
	manifest?: Record<string, unknown>;
	flipSignature?: boolean;
}

interface Build {
	tarball: Buffer;
	manifest: Buffer;
	signature: string;
	version: string;
	channel: string;
}

const built = new Map<string, Build>();

function build(options: BuildOptions = {}): Build {
	const cacheKey = JSON.stringify({
		...options,
		tarball: options.tarball ? sha(options.tarball) : undefined,
	});
	const cached = built.get(cacheKey);
	if (cached) return cached;
	const version = options.version ?? "1.1.0";
	const arch = options.arch ?? "amd64";
	const channel = options.channel ?? channelOf(version) ?? "release";
	const migrations = options.migrations ?? 30;
	const tarball =
		options.tarball ??
		releaseTarGz({
			version: options.tar?.version ?? version,
			arch: options.tar?.arch ?? arch,
			migrations: options.tar?.migrations ?? migrations,
		});
	const fields = {
		format: "neo-release",
		v: 1,
		channel,
		version,
		arch,
		file: tarballName(version, arch),
		sha256: sha(tarball),
		size: tarball.length,
		unpackedBytes: 5_000_000,
		published: "2027-01-12T10:04:11Z",
		commit: "a".repeat(40),
		security: false,
		minFrom: options.minFrom ?? "0.0.0",
		migrations,
		notes: "",
		...options.manifest,
	};
	const manifest = Buffer.from(`${JSON.stringify(fields, null, 2)}\n`);
	const signer = options.signer === "other" ? other : key;
	const comment =
		options.comment ??
		releaseComment({
			channel: channel as "release",
			version,
			arch,
			file: tarballName(version, arch),
		});
	let signature = signer.sign(manifest, comment);
	if (options.flipSignature) signature = flipSignature(signature);
	const out = { tarball, manifest, signature, version, channel };
	built.set(cacheKey, out);
	return out;
}

/** One bit of the signature changed (the base64 line is decoded, the last byte flipped and encoded again). */
function flipSignature(text: string): string {
	const lines = text.split("\n");
	const raw = Buffer.from(lines[1] ?? "", "base64");
	raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0x01;
	lines[1] = raw.toString("base64");
	return lines.join("\n");
}

/** Writes the three files a download leaves for the helper. */
function put(b: Build, mode = 0o600, base = dir) {
	const up = (name: string) => pathIn(base, `uploads/${name}`);
	for (const [name, data] of [
		["pending.tar.gz", b.tarball],
		["pending.manifest.json", b.manifest],
		["pending.manifest.json.minisig2", b.signature],
	] as const) {
		writeFileSync(up(name), data, { mode });
		chmodSync(up(name), mode);
	}
}

function installKey(
	k: ReleaseTestKey,
	where: "keys" | "keys/nightly" | "hostkeys" = "keys",
	base = dir,
	mode = 0o644,
) {
	mkdirSync(pathIn(base, where), { recursive: true, mode: 0o755 });
	chmodSync(pathIn(base, where), 0o755);
	const file = pathIn(base, `${where}/${k.keyId}.pub`);
	writeFileSync(file, k.pubText, { mode });
	chmodSync(file, mode);
}

/** The release that runs: `current` is a link to a folder with `VERSION` and a journal of `migrations` entries. */
function installRunning(version: string, migrations = 28, base = dir) {
	const folder = pathIn(base, `releases/${version}`);
	mkdirSync(pathIn(folder, "app/drizzle/meta"), { recursive: true });
	writeFileSync(pathIn(folder, "VERSION"), `${version}\n`);
	writeFileSync(
		pathIn(folder, "app/drizzle/meta/_journal.json"),
		JSON.stringify({
			version: "7",
			dialect: "sqlite",
			entries: Array.from({ length: migrations }, (_, idx) => ({ idx })),
		}),
	);
	rmSync(pathIn(base, "current"), { force: true });
	symlinkSync(`releases/${version}`, pathIn(base, "current"));
}

const setHighest = (version: string, base = dir) =>
	writeFileSync(
		pathIn(base, "root/highest.json"),
		`{"version":"${version}"}\n`,
	);

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-update-")));
	layout(dir);
	calls = [];
	unitActive = false;
	unitState = "inactive\n";
	systemdRunCode = 0;
	aptShow = APT_IDLE;
	showCode = 0;
	freeBytes = 1e12;
	vi.mocked(scanRelease).mockClear();
	vi.mocked(extractTarGz).mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rootFiles = () => readdirSync(path("root")).sort();
const stagedNothing = () => {
	expect(vi.mocked(scanRelease)).not.toHaveBeenCalled();
	expect(vi.mocked(extractTarGz)).not.toHaveBeenCalled();
};

/** A host with one trusted key, a running release and the build in the upload slot. */
function ready(b: Build = build(), running = "1.0.0") {
	installKey(key);
	installRunning(running);
	put(b);
	return make();
}

describe("neo.update.stage: the check as root", () => {
	test("a good build: copies, hashes, scans, unpacks and writes staged.json", async () => {
		const b = build();
		const { ops } = ready(b);
		const result = await ops["neo.update.stage"]({});
		expect(result).toMatchObject({
			version: "1.1.0",
			arch: "amd64",
			migrations: 30,
			channel: "release",
			keyId: key.keyId,
		});
		expect(rootFiles()).toEqual(["staged", "staged-files", "staged.json"]);
		expect(readFileSync(path("root/staged/neo/VERSION"), "utf8")).toBe(
			"1.1.0\n",
		);
		expect(
			statSync(path("root/staged/neo/install/install.sh")).mode & 0o777,
		).toBe(0o755);
		const info = NeoStagedFile.parse(
			JSON.parse(readFileSync(path("root/staged.json"), "utf8")),
		);
		expect(info).toEqual({
			channel: "release",
			version: "1.1.0",
			keyId: key.keyId,
			manifestSha256: sha(b.manifest),
			sha256: sha(b.tarball),
			highestAfter: "1.1.0",
			stagedAt: 1_700_000_000_000,
		});
		expect(statSync(path("root/staged.json")).mode & 0o777).toBe(0o644);
		// the files neod made stay with their owner
		expect(existsSync(path("uploads/pending.tar.gz"))).toBe(true);
	});

	test("the three signed files land in staged-files, byte for byte what was verified", async () => {
		const b = build();
		const { ops } = ready(b);
		await ops["neo.update.stage"]({});
		const files = path("root/staged-files");
		expect(readdirSync(files).sort()).toEqual(
			[
				tarballName("1.1.0", "amd64"),
				manifestName("1.1.0", "amd64"),
				signatureName("1.1.0", "amd64"),
			].sort(),
		);
		expect(readFileSync(join(files, tarballName("1.1.0", "amd64")))).toEqual(
			b.tarball,
		);
		expect(readFileSync(join(files, manifestName("1.1.0", "amd64")))).toEqual(
			b.manifest,
		);
		expect(
			readFileSync(join(files, signatureName("1.1.0", "amd64")), "utf8"),
		).toBe(b.signature);
		expect(statSync(files).mode & 0o777).toBe(0o700);
	});

	test("a second stage replaces the first, and a refused one leaves nothing to apply", async () => {
		const { ops } = ready(build({ version: "1.1.0" }));
		await ops["neo.update.stage"]({});
		put(build({ version: "1.2.0" }));
		await ops["neo.update.stage"]({});
		expect(readFileSync(path("root/staged/neo/VERSION"), "utf8")).toBe(
			"1.2.0\n",
		);
		put(build({ version: "1.3.0", flipSignature: true }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(rootFiles()).toEqual([]);
	});

	test("the manifest or the signature missing is refused", async () => {
		const { ops } = ready();
		rmSync(path("uploads/pending.manifest.json"));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringContaining("manifest"),
		});
		put(build());
		rmSync(path("uploads/pending.manifest.json.minisig2"));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringContaining("signature"),
		});
		stagedNothing();
	});

	test("a link, a group-writable file, another owner and an oversized file are refused", async () => {
		const { ops } = ready();
		// a link in place of the manifest
		rmSync(path("uploads/pending.manifest.json"));
		writeFileSync(path("elsewhere"), build().manifest);
		symlinkSync(path("elsewhere"), path("uploads/pending.manifest.json"));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		// group-writable signature
		put(build());
		chmodSync(path("uploads/pending.manifest.json.minisig2"), 0o660);
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		// another owner (the passwd seam names another uid for neo)
		put(build());
		const foreign = make({ passwd: path("other-passwd") });
		writeFileSync(path("other-passwd"), `neo:x:${uid() + 1}:1::/:/bin/false\n`);
		await expect(foreign.ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		// no neo user at all
		writeFileSync(path("other-passwd"), "root:x:0:0::/:/bin/sh\n");
		await expect(foreign.ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		// over the cap
		rmSync(path("uploads/pending.manifest.json"), { force: true });
		writeFileSync(path("uploads/pending.manifest.json"), "x".repeat(70_000), {
			mode: 0o600,
		});
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("size"),
		});
		stagedNothing();
	});

	test("an unknown key, a flipped signature byte and a manifest of other bytes are refused", async () => {
		const { ops } = ready(build({ signer: "other" }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not trust"),
		});
		put(build({ flipSignature: true }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not match"),
		});
		put(build());
		writeFileSync(
			path("uploads/pending.manifest.json"),
			`${readFileSync(path("uploads/pending.manifest.json"), "utf8")} `,
		);
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		stagedNothing();
	});

	test("a trusted comment of another version, arch or channel is refused", async () => {
		const { ops } = ready();
		for (const comment of [
			releaseComment({
				channel: "release",
				version: "1.1.1",
				arch: "amd64",
				file: tarballName("1.1.1", "amd64"),
			}),
			releaseComment({
				channel: "release",
				version: "1.1.0",
				arch: "arm64",
				file: tarballName("1.1.0", "arm64"),
			}),
			releaseComment({
				channel: "beta",
				version: "1.1.0",
				arch: "amd64",
				file: tarballName("1.1.0", "amd64"),
			}),
		]) {
			put(build({ comment }));
			await expect(ops["neo.update.stage"]({}), comment).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringContaining("signed comment"),
			});
		}
		stagedNothing();
	});

	test("a key of the nightly folder signs a nightly build only", async () => {
		installKey(other, "keys/nightly");
		installRunning("1.0.0");
		const { ops } = make();
		for (const version of ["1.1.0", "1.1.0-beta.1"]) {
			put(build({ version, signer: "other" }));
			await expect(ops["neo.update.stage"]({}), version).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringContaining("may not sign"),
			});
		}
		// a local build too
		put(
			build({
				version: "1.0.1-local.20270112100411.gabc1234",
				signer: "other",
			}),
		);
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("may not sign"),
		});
		stagedNothing();
		put(
			build({
				version: "1.0.1-nightly.202701150300.g1a2b3c4",
				signer: "other",
			}),
		);
		await expect(ops["neo.update.stage"]({})).resolves.toMatchObject({
			channel: "nightly",
			keyId: other.keyId,
		});
	});

	test("a key of the release folder signs any channel, a local build included", async () => {
		const { ops } = ready(
			build({ version: "1.0.1-local.20270112100411.gabc1234" }),
		);
		await expect(ops["neo.update.stage"]({})).resolves.toMatchObject({
			channel: "local",
		});
	});

	test("no key at all: this host has no release key", async () => {
		installRunning("1.0.0");
		put(build());
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "This host has no release key",
		});
		stagedNothing();
	});

	test("a key file that anybody could write is not a key", async () => {
		installKey(key, "keys", dir, 0o664);
		installRunning("1.0.0");
		put(build());
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: "This host has no release key",
		});
		chmodSync(path("keys"), 0o775);
		chmodSync(path(`keys/${key.keyId}.pub`), 0o644);
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: "This host has no release key",
		});
	});

	test("a key only in the host-keys folder works (the dev target), and a missing folder is fine", async () => {
		installKey(key, "hostkeys");
		installRunning("1.0.0");
		put(build());
		await expect(make().ops["neo.update.stage"]({})).resolves.toMatchObject({
			keyId: key.keyId,
		});
		rmSync(path("hostkeys"), { recursive: true });
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: "This host has no release key",
		});
	});

	test("the same key id in two folders is refused, in plain words", async () => {
		installKey(key, "keys");
		installKey(key, "hostkeys");
		installRunning("1.0.0");
		put(build());
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("same key id"),
		});
	});

	test("the manifest names another architecture than this host", async () => {
		const { ops } = ready(build({ arch: "arm64" }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("built for arm64"),
		});
		stagedNothing();
	});

	test("version rules: not newer, below the highest, minFrom, fewer migrations", async () => {
		const { ops } = ready(build({ version: "1.0.0" }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: expect.stringContaining("not newer"),
		});
		put(build({ version: "0.9.0" }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: expect.stringContaining("not newer"),
		});
		setHighest("2.0.0");
		put(build({ version: "1.1.0" }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: expect.stringContaining("older than one that was installed"),
		});
		rmSync(path("root/highest.json"));
		put(build({ version: "1.1.0", minFrom: "1.0.5" }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: expect.stringContaining("1.0.5"),
		});
		put(build({ version: "1.1.0", migrations: 27 }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: expect.stringContaining("fewer database migrations"),
		});
		stagedNothing();
	});

	test("a build from before signed releases (0.0.0-<sha>) takes a release with the default minFrom", async () => {
		const { ops } = ready(
			build({ version: "1.1.0", minFrom: "0.0.0" }),
			"0.0.0-abc1234",
		);
		await expect(ops["neo.update.stage"]({})).resolves.toMatchObject({
			version: "1.1.0",
		});
	});

	test("a damaged highest.json or an unreadable running release fails closed", async () => {
		const { ops } = ready();
		writeFileSync(path("root/highest.json"), "not json");
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		rmSync(path("root/highest.json"));
		rmSync(path("current"));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		stagedNothing();
	});

	test("the pre-release table of the spec, end to end", async () => {
		const rows: {
			running: string;
			migrations?: number;
			highest: string;
			candidate: string;
			minFrom?: string;
			candidateMigrations?: number;
			taken: boolean;
			highestAfter?: string;
		}[] = [
			{
				running: "1.3.0",
				highest: "1.3.0",
				candidate: "1.4.0-beta.1",
				taken: true,
			},
			{
				running: "1.4.0-beta.1",
				highest: "1.4.0-beta.1",
				candidate: "1.4.0-rc.1",
				taken: true,
			},
			{
				running: "1.4.0-rc.1",
				highest: "1.4.0-rc.1",
				candidate: "1.4.0",
				taken: true,
				highestAfter: "1.4.0",
			},
			{
				running: "1.4.1-nightly.202701150300.g1a2b3c4",
				highest: "1.4.1-nightly.202701150300.g1a2b3c4",
				candidate: "1.4.0",
				taken: false,
			},
			{
				running: "1.4.1-nightly.202701150300.g1a2b3c4",
				highest: "1.4.1-nightly.202701150300.g1a2b3c4",
				candidate: "1.4.1",
				taken: true,
			},
			{
				running: "1.4.0",
				highest: "1.4.1-rc.1",
				candidate: "1.4.1-rc.1",
				taken: true,
				highestAfter: "1.4.1-rc.1",
			},
			{
				running: "1.4.0",
				highest: "1.4.1-rc.1",
				candidate: "1.4.1-beta.3",
				taken: false,
			},
			{
				running: "1.3.0-beta.2",
				highest: "1.3.0-beta.2",
				candidate: "1.4.0",
				minFrom: "1.3.0",
				taken: false,
			},
			{
				running: "1.3.1-nightly.202701010300.gabc1234",
				highest: "1.3.1-nightly.202701010300.gabc1234",
				candidate: "1.4.0",
				minFrom: "1.3.0",
				taken: true,
			},
			{
				running: "1.4.1-nightly.202701150300.g1a2b3c4",
				migrations: 90,
				highest: "1.4.1-nightly.202701150300.g1a2b3c4",
				candidate: "1.4.1-rc.1",
				candidateMigrations: 88,
				taken: false,
			},
		];
		for (const row of rows) {
			const label = `${row.running} -> ${row.candidate}`;
			rmSync(path("root/staged.json"), { force: true });
			installKey(key);
			installRunning(row.running, row.migrations ?? 28);
			setHighest(row.highest);
			put(
				build({
					version: row.candidate,
					minFrom: row.minFrom ?? "0.0.0",
					migrations: row.candidateMigrations ?? 30,
				}),
			);
			const { ops } = make();
			if (row.taken) {
				await expect(ops["neo.update.stage"]({}), label).resolves.toBeDefined();
				const info = NeoStagedFile.parse(
					JSON.parse(readFileSync(path("root/staged.json"), "utf8")),
				);
				expect(info.highestAfter, label).toBe(
					row.highestAfter ?? row.candidate,
				);
			} else
				await expect(ops["neo.update.stage"]({}), label).rejects.toMatchObject({
					code: "INVALID",
				});
			rmSync(path(`releases/${row.running}`), { recursive: true });
		}
	});

	test("a tarball that is not the manifest's (hash or size) is refused before a header is read", async () => {
		const good = build();
		const { ops } = ready(good);
		// another tarball, same name: the size differs
		writeFileSync(
			path("uploads/pending.tar.gz"),
			releaseTarGz({ version: "1.1.0", migrations: 31 }),
			{ mode: 0o600 },
		);
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		// same size, one byte changed: the hash differs
		const changed = Buffer.from(good.tarball);
		changed[changed.length - 20] = (changed[changed.length - 20] ?? 0) ^ 0x01;
		writeFileSync(path("uploads/pending.tar.gz"), changed, { mode: 0o600 });
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not match its manifest"),
		});
		// longer than the manifest says
		writeFileSync(
			path("uploads/pending.tar.gz"),
			Buffer.concat([good.tarball, Buffer.alloc(100)]),
			{ mode: 0o600 },
		);
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		stagedNothing();
		expect(rootFiles()).toEqual([]);
	});

	test("what the manifest says about the archive must be what is in it", async () => {
		const { ops } = ready();
		for (const [tar, text] of [
			[{ version: "1.1.9" }, "version"],
			[{ arch: "arm64" as const }, "architecture"],
			[{ migrations: 31 }, "migrations"],
		] as const) {
			put(build({ tar }));
			await expect(ops["neo.update.stage"]({}), text).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringContaining(text),
			});
		}
		put(build({ manifest: { unpackedBytes: 10 } }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			message: expect.stringContaining("unpacks to more"),
		});
		expect(rootFiles()).toEqual([]);
	});

	test("a hostile archive with a good signature is refused before anything is unpacked", async () => {
		const tarball = gz(
			tarBytes([
				...releaseEntries({ version: "1.1.0" }),
				{ name: "neo/web/escape", type: "2", linkname: "../../../../etc" },
				{ name: "neo/web/escape/passwd", content: "x" },
			]),
		);
		const { ops } = ready(build({ tarball }));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(vi.mocked(extractTarGz)).not.toHaveBeenCalled();
		expect(rootFiles()).toEqual([]);
	});

	test("not gzip at all, with a good signature, leaves nothing", async () => {
		const { ops } = ready(
			build({ tarball: Buffer.from("this is not a release") }),
		);
		await expect(ops["neo.update.stage"]({})).rejects.toBeTruthy();
		expect(rootFiles()).toEqual([]);
	});

	test("the tarball must be a regular file of neod's that nobody else can write", async () => {
		const { ops } = ready();
		chmodSync(path("uploads/pending.tar.gz"), 0o666);
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		chmodSync(path("uploads/pending.tar.gz"), 0o600);
		rmSync(path("uploads/pending.tar.gz"));
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		writeFileSync(path("elsewhere"), build().tarball);
		symlinkSync(path("elsewhere"), path("uploads/pending.tar.gz"));
		await expect(ops["neo.update.stage"]({})).rejects.toBeTruthy();
		rmSync(path("uploads/pending.tar.gz"));
		mkdirSync(path("uploads/pending.tar.gz"));
		await expect(ops["neo.update.stage"]({})).rejects.toBeTruthy();
		expect(rootFiles()).toEqual([]);
	});

	test("a tarball over the limit is refused", async () => {
		ready();
		await expect(
			make({ maxBytes: 100 }).ops["neo.update.stage"]({}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("without room on the disk nothing is copied", async () => {
		const { ops } = ready();
		freeBytes = 1_000_000;
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("free disk space"),
		});
		stagedNothing();
		expect(rootFiles()).toEqual([]);
	});

	test("root's folder must exist and be root's alone", async () => {
		ready();
		rmSync(path("root"), { recursive: true });
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		mkdirSync(path("root"));
		chmodSync(path("root"), 0o777);
		await expect(make().ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		chmodSync(path("root"), 0o755);
		const foreign = make({ rootUid: uid() + 1 });
		await expect(foreign.ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("while the installer runs, nothing is staged over it", async () => {
		const { ops } = ready();
		unitActive = true;
		await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		stagedNothing();
	});

	test.each(["activating", "deactivating"])(
		"a unit that is still %s counts as running: stage is refused",
		async (state) => {
			const { ops } = ready();
			unitState = `${state}\n`;
			await expect(ops["neo.update.stage"]({})).rejects.toMatchObject({
				code: "CONFLICT",
			});
			stagedNothing();
		},
	);

	test("a unit that is failed or inactive does not block staging", async () => {
		const { ops } = ready();
		unitState = "failed\n";
		await expect(ops["neo.update.stage"]({})).resolves.toBeDefined();
	});

	test("the old { sha256 } call is refused by the protocol", async () => {
		const { deps } = ready();
		const handlers = createNeoUpdateModule(deps).ops as Handlers;
		await expect(
			runOp(handlers, "neo.update.stage", { sha256: sha("x") }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			runOp(handlers, "neo.update.stage", { path: "/tmp/x" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("two stages at once: the second is refused", async () => {
		const { ops } = ready();
		const results = await Promise.allSettled([
			ops["neo.update.stage"]({}),
			ops["neo.update.stage"]({}),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		const rejected = results.find(
			(r) => r.status === "rejected",
		) as PromiseRejectedResult;
		expect(rejected.reason).toMatchObject({ code: "CONFLICT" });
	});
});

describe("neo.update.apply", () => {
	async function staged(version = "1.1.0") {
		const made = ready(build({ version }));
		await made.ops["neo.update.stage"]({});
		return made;
	}

	test("starts the unit with a fixed command line and writes the status first, with what run.sh needs", async () => {
		const { ops } = await staged();
		const result = await ops["neo.update.apply"]({});
		expect(result).toEqual({ runId: "0123456789abcdef" });
		const run = calls.find((c) => c.file.endsWith("systemd-run"));
		expect(run?.args).toEqual([
			"--no-ask-password",
			"--quiet",
			"--unit=neo-update",
			"--description=neod update to 1.1.0",
			"--collect",
			"--no-block",
			`--property=StandardOutput=file:${path("root/install.log")}`,
			"--property=StandardError=inherit",
			"--",
			path("scripts/run.sh"),
			"0123456789abcdef",
		]);
		const status = JSON.parse(readFileSync(path("root/status.json"), "utf8"));
		expect(status).toEqual({
			runId: "0123456789abcdef",
			kind: "update",
			state: "starting",
			exitCode: null,
			version: "1.1.0",
			message: null,
			at: 1_700_000_000_000,
			from: "1.0.0",
			fromMigrations: 28,
			toMigrations: 30,
			channel: "release",
			keyId: key.keyId,
		});
		expect(statSync(path("root/status.json")).mode & 0o777).toBe(0o644);
	});

	test("nothing staged, or no staged.json: refused, nothing started", async () => {
		await expect(ready().ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const { ops } = await staged();
		rmSync(path("root/staged.json"));
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("the version rules are checked again: a release installed by hand since the stage, or a higher highest.json, refuses the apply", async () => {
		const { ops } = await staged("1.1.0");
		setHighest("2.0.0");
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("older than one that was installed"),
		});
		rmSync(path("root/highest.json"));
		writeFileSync(path("current/VERSION"), "1.2.0\n");
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("not newer"),
		});
		writeFileSync(path("current/VERSION"), "1.1.0\n");
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("not newer"),
		});
		writeFileSync(path("root/highest.json"), "not json");
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
		expect(existsSync(path("root/status.json"))).toBe(false);
	});

	test("a staged.json of another version, a damaged one and a writable one are refused", async () => {
		const { ops } = await staged();
		const text = readFileSync(path("root/staged.json"), "utf8");
		writeFileSync(
			path("root/staged.json"),
			text.replace('"version":"1.1.0"', '"version":"1.1.1"'),
		);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		writeFileSync(path("root/staged.json"), "{}");
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		writeFileSync(path("root/staged.json"), text);
		chmodSync(path("root/staged.json"), 0o666);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a staged tree that was touched is refused", async () => {
		const { ops } = await staged();
		chmodSync(path("root/staged/neo/install/install.sh"), 0o775);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		chmodSync(path("root/staged/neo/install/install.sh"), 0o755);
		rmSync(path("root/staged/neo/install/install.sh"));
		symlinkSync("/bin/sh", path("root/staged/neo/install/install.sh"));
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a staged tree owned by somebody else is refused", async () => {
		const { deps } = await staged();
		const other = createNeoUpdateModule({ ...deps, rootUid: uid() + 1 });
		await expect(
			other.ops["neo.update.apply"]?.({} as never),
		).rejects.toBeTruthy();
	});

	test("the update scripts must be installed, root's, and executable", async () => {
		const { ops } = await staged();
		chmodSync(path("scripts/run.sh"), 0o666);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		chmodSync(path("scripts/run.sh"), 0o644);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		rmSync(path("scripts/run.sh"));
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a run that is still going is not started over, and its status is left alone", async () => {
		const { ops } = await staged();
		writeFileSync(path("root/status.json"), '{"runId":"aaaaaaaaaaaaaaaa"}');
		unitActive = true;
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(path("root/status.json"), "utf8")).toBe(
			'{"runId":"aaaaaaaaaaaaaaaa"}',
		);
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a package update that runs or starts (any of the five apt units) blocks the update and leaves the status alone", async () => {
		const { ops } = await staged();
		writeFileSync(path("root/status.json"), '{"runId":"aaaaaaaaaaaaaaaa"}');
		for (const [active, sub] of [
			["activating", "start"],
			["active", "running"],
			["deactivating", "stop-sigterm"],
			["reloading", "reload"],
		]) {
			aptShow = `${APT_IDLE}\n${aptBlock("neo-apt-simulate.service", active as string, sub as string)}`;
			await expect(
				ops["neo.update.apply"]({}),
				`${active}/${sub}`,
			).rejects.toMatchObject({ code: "CONFLICT" });
		}
		expect(readFileSync(path("root/status.json"), "utf8")).toBe(
			'{"runId":"aaaaaaaaaaaaaaaa"}',
		);
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("an apt unit that finished (active, exited) or is not installed does not block; systemd not answering does", async () => {
		const { ops } = await staged();
		aptShow = `${APT_IDLE}\n${aptBlock("neo-apt-upgrade.service", "inactive", "dead", "not-found")}`;
		await expect(ops["neo.update.apply"]({})).resolves.toBeDefined();
		showCode = 1;
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a unit that cannot be started leaves a failed status and an error", async () => {
		const { ops } = await staged();
		systemdRunCode = 1;
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(
			JSON.parse(readFileSync(path("root/status.json"), "utf8")),
		).toMatchObject({ state: "failed" });
	});

	test("takes no arguments: anything else is refused by the schema", async () => {
		const { deps } = await staged();
		const handlers = createNeoUpdateModule(deps).ops as Handlers;
		await expect(
			runOp(handlers, "neo.update.apply", { dir: "/tmp" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("neo.update.kept", () => {
	const names = (v: string, arch: "amd64" | "arm64" = "amd64") => [
		tarballName(v, arch),
		manifestName(v, arch),
		signatureName(v, arch),
	];
	function keep(v: string, files = names(v), mode = 0o644) {
		const folder = path(`root/kept/${v}`);
		mkdirSync(folder, { recursive: true, mode: 0o755 });
		chmodSync(folder, 0o755);
		for (const name of files) {
			writeFileSync(join(folder, name), `data of ${name}`, { mode });
			chmodSync(join(folder, name), mode);
		}
	}
	beforeEach(() => {
		mkdirSync(path("root/kept"), { mode: 0o755 });
		chmodSync(path("root/kept"), 0o755);
	});

	test("lists the whole builds, with file names and sizes", async () => {
		keep("1.0.0");
		keep("1.1.0");
		const list = await make().ops["neo.update.kept"]({});
		expect(list.map((b) => b.version).sort()).toEqual(["1.0.0", "1.1.0"]);
		const first = list.find((b) => b.version === "1.0.0");
		expect(first?.files).toEqual({
			tarball: tarballName("1.0.0", "amd64"),
			manifest: manifestName("1.0.0", "amd64"),
			signature: signatureName("1.0.0", "amd64"),
		});
		expect(first?.sizes.tarball).toBe(
			`data of ${tarballName("1.0.0", "amd64")}`.length,
		);
	});

	test("leaves out what is not whole, not regular, not root's or not safe", async () => {
		keep("1.0.0", names("1.0.0").slice(0, 2));
		keep("1.1.0", names("1.1.0"), 0o666);
		keep("1.2.0");
		rmSync(path(`root/kept/1.2.0/${tarballName("1.2.0", "amd64")}`));
		symlinkSync(
			"/bin/sh",
			path(`root/kept/1.2.0/${tarballName("1.2.0", "amd64")}`),
		);
		mkdirSync(path("root/kept/not-a-version!"));
		keep("1.3.0");
		const foreign = make({ rootUid: uid() + 1 });
		expect(await foreign.ops["neo.update.kept"]({})).toEqual([]);
		const list = await make().ops["neo.update.kept"]({});
		expect(list.map((b) => b.version)).toEqual(["1.3.0"]);
	});

	test("no kept folder is an empty list; the op takes no arguments", async () => {
		rmSync(path("root/kept"), { recursive: true });
		const { deps, ops } = make();
		expect(await ops["neo.update.kept"]({})).toEqual([]);
		const handlers = createNeoUpdateModule(deps).ops as Handlers;
		await expect(
			runOp(handlers, "neo.update.kept", { version: "1.0.0" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("the second box", () => {
	test("the three kept files, put into the upload slot of another host with its own keys, stage there", async () => {
		// box 1 stages the build; its run.sh would move staged-files to kept/<version>/
		const b = build({ version: "1.1.0" });
		const first = ready(b);
		await first.ops["neo.update.stage"]({});
		const folder = path("root/kept/1.1.0");
		mkdirSync(path("root/kept"), { mode: 0o755 });
		renameSync(path("root/staged-files"), folder);
		chmodSync(folder, 0o755);
		const list = await first.ops["neo.update.kept"]({});
		expect(list).toHaveLength(1);
		const sent = list[0] as NonNullable<(typeof list)[number]>;
		// box 2: its own folders, its own copy of the key, an older release
		const dir2 = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-box2-")));
		try {
			layout(dir2);
			installKey(key, "keys", dir2);
			installRunning("1.0.0", 28, dir2);
			for (const [from, to] of [
				[sent.files.tarball, "pending.tar.gz"],
				[sent.files.manifest, "pending.manifest.json"],
				[sent.files.signature, "pending.manifest.json.minisig2"],
			] as const) {
				writeFileSync(
					join(dir2, "uploads", to),
					readFileSync(join(folder, from)),
					{ mode: 0o600 },
				);
			}
			const second = make({}, dir2);
			await expect(second.ops["neo.update.stage"]({})).resolves.toMatchObject({
				version: "1.1.0",
				keyId: key.keyId,
			});
			// another host that does not trust the key refuses the same files
			const dir3 = realpathSync(
				mkdtempSync(join(tmpdir(), "neo-helper-box3-")),
			);
			try {
				layout(dir3);
				installKey(other, "keys", dir3);
				installRunning("1.0.0", 28, dir3);
				for (const name of readdirSync(join(dir2, "uploads")))
					writeFileSync(
						join(dir3, "uploads", name),
						readFileSync(join(dir2, "uploads", name)),
						{ mode: 0o600 },
					);
				await expect(
					make({}, dir3).ops["neo.update.stage"]({}),
				).rejects.toMatchObject({ code: "INVALID" });
			} finally {
				rmSync(dir3, { recursive: true, force: true });
			}
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	});
});

describe("neo.update.rollback", () => {
	function releases(names: string[], active: string) {
		for (const name of names)
			mkdirSync(path(`releases/${name}`), { mode: 0o755 });
		symlinkSync(`releases/${active}`, path("current"));
	}

	test("switches to another installed release with a fixed command line", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		const { ops } = make();
		const result = await ops["neo.update.rollback"]({
			release: "0.0.0-old0001",
			restoreDatabase: false,
		});
		expect(result).toEqual({ runId: "0123456789abcdef" });
		const run = calls.find((c) => c.file.endsWith("systemd-run"));
		expect(run?.args.slice(-4)).toEqual([
			path("scripts/rollback.sh"),
			"0123456789abcdef",
			"0.0.0-old0001",
			"no-db",
		]);
		expect(
			JSON.parse(readFileSync(path("root/status.json"), "utf8")),
		).toMatchObject({ kind: "rollback", version: "0.0.0-old0001" });
	});

	test("refuses the running release, an unknown one, and a name that is a hidden folder", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		mkdirSync(path("releases/.0.0.0-x.new"));
		const { ops } = make();
		await expect(
			ops["neo.update.rollback"]({
				release: "0.0.0-new0002",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			ops["neo.update.rollback"]({
				release: "9.9.9-nope000",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			ops["neo.update.rollback"]({
				release: ".0.0.0-x.new",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a path, not a version, is refused by the schema", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		const { deps } = make();
		const handlers = createNeoUpdateModule(deps).ops as Handlers;
		for (const release of [
			"../../etc",
			"/opt/neo/releases/0.0.0-old0001",
			"a b",
			"",
		])
			await expect(
				runOp(handlers, "neo.update.rollback", {
					release,
					restoreDatabase: false,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("with the database copy: the copy must exist and be a regular file of neod's", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		const { ops } = make();
		await expect(
			ops["neo.update.rollback"]({
				release: "0.0.0-old0001",
				restoreDatabase: true,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		writeFileSync(path("backups/pre-update-0.0.0-old0001.db"), "db", {
			mode: 0o600,
		});
		const result = await ops["neo.update.rollback"]({
			release: "0.0.0-old0001",
			restoreDatabase: true,
		});
		expect(result.runId).toBe("0123456789abcdef");
		expect(calls.find((c) => c.file.endsWith("systemd-run"))?.args.at(-1)).toBe(
			"with-db",
		);
	});

	test("a rollback while a package update runs is refused", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		aptShow = `${APT_IDLE}\n${aptBlock("neo-apt-upgrade.service", "activating", "start")}`;
		await expect(
			make().ops["neo.update.rollback"]({
				release: "0.0.0-old0001",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a rollback while a run is going is refused", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		unitActive = true;
		await expect(
			make().ops["neo.update.rollback"]({
				release: "0.0.0-old0001",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
