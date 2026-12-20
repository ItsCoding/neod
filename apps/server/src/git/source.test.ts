import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { stackGit } from "../db/schema.js";
import { generateEd25519 } from "../secrets/sshkey.js";
import { SecretStore } from "../secrets/store.js";
import { fingerprintsInFile, listKnownHosts } from "../vault/knownhosts.js";
import { DeployKeys } from "./deploy-key.js";
import { type GitExec, gitEnv } from "./git.js";
import {
	assertComposeInside,
	checkoutEnv,
	fixTrackedModes,
	GitSource,
	linkProblem,
	type ModeOps,
	O_PATH,
	parseTree,
	pickRef,
	restoreCheckout,
	useModeOps,
} from "./source.js";
import { git, TestRepo } from "./test-repo.js";

const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);

const hasProc = existsSync("/proc/self/fd");
/**
 * What Linux does with `O_PATH` and `/proc/self/fd`, for a system without them (macOS dev): the descriptor is a
 * plain read-only one (non-blocking, so a FIFO cannot hang), and its path is what the opened path resolves to now.
 */
const emulated = (
	opened: { path: string; flags: number }[] = [],
	beforeOpen: (path: string) => void = () => {},
): ModeOps => {
	const at = new Map<number, string>();
	return {
		available: true,
		realpath: (p) => realpathSync(p),
		open: (path, flags) => {
			beforeOpen(path);
			opened.push({ path, flags });
			const fd = openSync(path, (flags & ~O_PATH) | constants.O_NONBLOCK);
			at.set(fd, path);
			return fd;
		},
		fdPath: (fd) => realpathSync(at.get(fd) ?? ""),
		chmod: (fd, mode) => fchmodSync(fd, mode),
	};
};
let undoModeOps: (() => void) | undefined;
beforeEach(() => {
	if (!hasProc) undoModeOps = useModeOps(emulated());
});
afterEach(() => {
	undoModeOps?.();
	undoModeOps = undefined;
});

interface Call {
	argv: string[];
	env: Record<string, string>;
	cwd?: string;
	/** What the key and known_hosts files looked like while the call ran. */
	keyFile?: string;
	keyMode?: number;
	knownHosts?: string;
}

let db: Db;
let secrets: SecretStore;
let keys: DeployKeys;
let tmp: string;
let work: string;
let calls: Call[];
let remote: { branch: string; head: string; refs?: string };
let hostKey: string;

const sub = (argv: string[]) =>
	argv.find((a) =>
		[
			"ls-remote",
			"init",
			"fetch",
			"checkout",
			"rev-parse",
			"cat-file",
			"ls-tree",
		].includes(a),
	);

/** A git that never touches the network: it keeps a fake repository in `remote` and the folder the job passed. */
const fakeExec: GitExec = async (argv, opts) => {
	const call: Call = { argv, env: opts.env, cwd: opts.cwd };
	const ssh = opts.env.GIT_SSH_COMMAND;
	const key = ssh ? /'-i' '([^']+)'/.exec(ssh)?.[1] : undefined;
	if (key) {
		call.keyFile = key;
		call.keyMode = existsSync(key) ? 0 : undefined;
	}
	const kh = ssh ? /'UserKnownHostsFile=([^']+)'/.exec(ssh)?.[1] : undefined;
	if (kh && existsSync(kh)) call.knownHosts = readFileSync(kh, "utf8");
	calls.push(call);
	const op = sub(argv);
	if (op === "ls-remote")
		return {
			code: 0,
			stdout: remote.refs ?? `${remote.head}\trefs/heads/${remote.branch}\n`,
			stderr: "",
		};
	if (op === "init") {
		const gitDir = opts.env.GIT_DIR as string;
		mkdirSync(gitDir, { recursive: true });
		writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
		return { code: 0, stdout: "", stderr: "" };
	}
	if (op === "checkout") {
		writeFileSync(
			join(opts.env.GIT_WORK_TREE as string, "compose.yaml"),
			"services: {}\n",
		);
		return { code: 0, stdout: "", stderr: "" };
	}
	if (op === "rev-parse" && argv.includes("--show-object-format"))
		return { code: 0, stdout: "sha1\n", stderr: "" };
	if (op === "rev-parse")
		return {
			code: 0,
			stdout: `${argv.at(-1)?.includes("neo/target") ? remote.head : HEAD1}\n`,
			stderr: "",
		};
	return { code: 0, stdout: "", stderr: "" };
};

const ctx = () => ({ log: () => {}, signal: new AbortController().signal });

function source(over: { pin?: string[]; scan?: string } = {}): GitSource {
	return new GitSource({
		db,
		secrets,
		keys,
		clock: () => 1_800_000_000_000,
		tmpDir: () => tmp,
		exec: fakeExec,
		scan: async () => over.scan ?? "",
		pin: { resolve: async () => over.pin ?? ["203.0.113.9"], own: [] },
	});
}

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32));
	tmp = mkdtempSync(join(tmpdir(), "neo-src-test-"));
	work = mkdtempSync(join(tmpdir(), "neo-src-work-"));
	keys = new DeployKeys(
		db,
		secrets,
		() => 1_800_000_000_000,
		() => tmp,
	);
	db.insert(stackGit)
		.values({ stackId: "s1", hookId: "h".repeat(22) })
		.run();
	keys.forStack("s1", "neo-app@neo");
	calls = [];
	remote = { branch: "main", head: HEAD1 };
	hostKey = generateEd25519("host@test").publicKey;
});
afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
});

const sshSpec = {
	url: "ssh://git@git.example.com/me/app.git",
	branch: "main",
	auth: "deployKey" as const,
	allowLan: false,
	owner: { kind: "stack" as const, stackId: "s1" },
};
const scanOf = (ip = "203.0.113.9") =>
	`# ${ip}:22 SSH-2.0-OpenSSH\n${ip} ${hostKey}\n`;
/** The owner's confirmation: trust the host and name the fingerprints the first answer showed. */
const confirmed = (scan = scanOf()) => ({
	trustHost: true,
	trustFingerprints: fingerprintsInFile(scan),
});

describe("pickRef", () => {
	test("a branch wins over a tag; a tag gives its peeled commit", () => {
		const out = `${HEAD1}\trefs/heads/v1\n${HEAD2}\trefs/tags/v1\n`;
		expect(pickRef(out, "v1")).toEqual({
			sha: HEAD1,
			fullRef: "refs/heads/v1",
		});
		const tag = `${HEAD2}\trefs/tags/v1\n${HEAD1}\trefs/tags/v1^{}\n`;
		expect(pickRef(tag, "v1")).toEqual({ sha: HEAD1, fullRef: "refs/tags/v1" });
		expect(pickRef("garbage\n", "v1")).toBeNull();
		expect(pickRef(`${HEAD1}\trefs/heads/other\n`, "v1")).toBeNull();
	});
});

describe("testAccess", () => {
	test("a private address is refused before any connection (no git, no scan)", async () => {
		let scanned = false;
		const s = new GitSource({
			db,
			secrets,
			keys,
			clock: () => 0,
			tmpDir: () => tmp,
			exec: fakeExec,
			scan: async () => {
				scanned = true;
				return "";
			},
			pin: { resolve: async () => ["192.168.1.9"], own: [] },
		});
		const result = await s.testAccess(sshSpec);
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/private or local/);
		expect(calls).toEqual([]);
		expect(scanned).toBe(false);
	});

	test("the first contact with an ssh host returns the fingerprint and connects to nothing until it is confirmed", async () => {
		const result = await source({ scan: scanOf() }).testAccess(sshSpec);
		expect(result).toMatchObject({
			ok: false,
			head: null,
			hostKey: { known: false, fingerprint: expect.stringMatching(/^SHA256:/) },
		});
		expect(result.error).toContain("Confirm the host key");
		expect(calls).toEqual([]);
		expect(listKnownHosts(db)).toEqual([]);
	});

	describe("NG: trustHost records only the fingerprints the owner saw", () => {
		const scanWith = (...keys: string[]) =>
			keys.map((k) => `203.0.113.9 ${k}\n`).join("");

		test("a key swapped between the two scans is refused and nothing is recorded", async () => {
			const seen = fingerprintsInFile(scanOf());
			const evil = generateEd25519("evil@test").publicKey;
			const result = await source({ scan: scanWith(evil) }).testAccess({
				...sshSpec,
				trustHost: true,
				trustFingerprints: seen,
			});
			expect(result.ok).toBe(false);
			expect(result.error).toBe(
				"The host key changed since you looked; test again",
			);
			expect(result.hostKey).toMatchObject({
				known: false,
				changedSinceSeen: true,
			});
			expect(result.hostKey?.fingerprints).not.toContain(seen[0]);
			expect(listKnownHosts(db)).toEqual([]);
			expect(calls).toEqual([]);
		});

		test("an extra key next to a seen one is refused too", async () => {
			const seen = fingerprintsInFile(scanOf());
			const evil = generateEd25519("evil@test").publicKey;
			const result = await source({
				scan: scanWith(hostKey, evil),
			}).testAccess({ ...sshSpec, trustHost: true, trustFingerprints: seen });
			expect(result.error).toMatch(/changed since you looked/);
			expect(listKnownHosts(db)).toEqual([]);
		});

		test("the matching key is recorded, and a second scan offering fewer of the seen keys is fine", async () => {
			const second = generateEd25519("host2@test").publicKey;
			const seen = fingerprintsInFile(scanWith(hostKey, second));
			const result = await source({ scan: scanWith(hostKey) }).testAccess({
				...sshSpec,
				trustHost: true,
				trustFingerprints: seen,
			});
			expect(result).toMatchObject({ ok: true, hostKey: { known: true } });
			expect(listKnownHosts(db)).toHaveLength(1);
		});

		test("trustHost without fingerprints trusts nothing", async () => {
			for (const extra of [{}, { trustFingerprints: [] }]) {
				const result = await source({ scan: scanOf() }).testAccess({
					...sshSpec,
					trustHost: true,
					...extra,
				});
				expect(result.ok).toBe(false);
				expect(result.error).toContain("Confirm the host key");
				expect(result.hostKey?.known).toBe(false);
				expect(listKnownHosts(db)).toEqual([]);
				expect(calls).toEqual([]);
			}
		});

		test("fingerprints without trustHost trust nothing either", async () => {
			const result = await source({ scan: scanOf() }).testAccess({
				...sshSpec,
				trustFingerprints: fingerprintsInFile(scanOf()),
			});
			expect(result.hostKey?.known).toBe(false);
			expect(listKnownHosts(db)).toEqual([]);
		});
	});

	test("NG: the unknown host key answer names the host and every offered fingerprint; trustHost false or absent never records one", async () => {
		const second = generateEd25519("host2@test").publicKey;
		const scan = `${scanOf()}203.0.113.9 ${second}\n`;
		for (const trust of [undefined, false]) {
			const result = await source({ scan }).testAccess({
				...sshSpec,
				...(trust === undefined ? {} : { trustHost: trust }),
			});
			expect(result.ok).toBe(false);
			expect(result.hostKey).toMatchObject({
				known: false,
				host: "git.example.com",
			});
			const offered = result.hostKey?.fingerprints ?? [];
			expect(offered).toHaveLength(2);
			expect(offered[0]).toBe(result.hostKey?.fingerprint);
			for (const fp of offered) expect(result.error).toContain(fp);
			expect(listKnownHosts(db)).toEqual([]);
			expect(calls).toEqual([]);
		}
	});

	test("with trustHost the key is stored, the head is read, and the next call needs no confirmation", async () => {
		const s = source({ scan: scanOf() });
		const first = await s.testAccess({ ...sshSpec, ...confirmed() });
		expect(first).toMatchObject({
			ok: true,
			head: HEAD1,
			hostKey: { known: true, recorded: true },
		});
		expect(listKnownHosts(db)).toHaveLength(1);
		const call = calls[0] as Call;
		// ssh checks the key of the NAME while it connects to the pinned address
		expect(call.env.GIT_SSH_COMMAND).toContain("'HostName=203.0.113.9'");
		expect(call.env.GIT_SSH_COMMAND).toContain("'StrictHostKeyChecking=yes'");
		expect(call.knownHosts).toContain(hostKey.split(" ")[1]);
		expect(call.knownHosts).toMatch(/^git\.example\.com ssh-ed25519 /);
		const second = await s.testAccess(sshSpec);
		expect(second).toMatchObject({ ok: true, hostKey: { known: true } });
		// the key was on file already: this call recorded nothing
		expect(second.hostKey?.recorded).toBeUndefined();
	});

	test("the key file existed during the call and is gone afterwards", async () => {
		await source({ scan: scanOf() }).testAccess({
			...sshSpec,
			...confirmed(),
		});
		const call = calls[0] as Call;
		expect(call.keyFile).toMatch(/neo-key-/);
		expect(call.keyFile && existsSync(call.keyFile)).toBe(false);
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("without a deploy key it says so and starts nothing", async () => {
		const result = await source({ scan: scanOf() }).testAccess({
			...sshSpec,
			owner: null,
			...confirmed(),
		});
		expect(result).toMatchObject({ ok: false });
		expect(result.error).toMatch(/deploy key/);
		expect(calls).toEqual([]);
	});

	test("a missing branch is a clear answer, not an exception", async () => {
		remote.refs = "";
		const result = await source({ scan: scanOf() }).testAccess({
			...sshSpec,
			...confirmed(),
		});
		expect(result).toMatchObject({ ok: false, head: null });
		expect(result.error).toMatch(/does not exist/);
		// the key was recorded before ls-remote failed, and the answer says so (the router audits it)
		expect(result.hostKey).toMatchObject({ known: true, recorded: true });
		expect(listKnownHosts(db)).toHaveLength(1);
	});

	test("a failure after the key was recorded still reports it; with no deploy key it does too", async () => {
		const result = await source({ scan: scanOf() }).testAccess({
			...sshSpec,
			owner: null,
			...confirmed(),
		});
		expect(result.ok).toBe(false);
		expect(result.hostKey).toMatchObject({ known: true, recorded: true });
	});

	test("a git url with a hostile form is an answer, never a git call", async () => {
		const result = await source().testAccess({
			...sshSpec,
			url: "ext::sh -c touch /tmp/x",
		});
		expect(result.ok).toBe(false);
		expect(calls).toEqual([]);
	});

	test("an https public repository is pinned with curloptResolve and needs no key", async () => {
		const result = await source({ pin: ["140.82.121.3"] }).testAccess({
			url: "https://github.com/me/app",
			branch: "main",
			auth: "none",
			allowLan: false,
			owner: null,
		});
		expect(result.ok).toBe(true);
		expect(result.hostKey).toBeUndefined();
		expect((calls[0] as Call).argv).toContain(
			"http.curloptResolve=github.com:443:140.82.121.3",
		);
		expect((calls[0] as Call).env.GIT_SSH_COMMAND).toBeUndefined();
	});
});

describe("token auth", () => {
	const spec = {
		url: "https://github.com/me/app",
		branch: "main",
		auth: "token" as const,
		allowLan: false,
		owner: { kind: "stack" as const, stackId: "s1" },
	};

	test("the token reaches git through GIT_ASKPASS and the child's environment only, never argv or the server's env", async () => {
		secrets.put("stack/s1/git-token", "ghp_TOKEN_VALUE_123");
		const before = JSON.stringify(process.env);
		let askpass = "";
		let content = "";
		const exec: GitExec = async (argv, opts) => {
			calls.push({ argv, env: opts.env });
			askpass = opts.env.GIT_ASKPASS ?? "";
			content = readFileSync(askpass, "utf8");
			return { code: 0, stdout: `${HEAD1}\trefs/heads/main\n`, stderr: "" };
		};
		const s = new GitSource({
			db,
			secrets,
			keys,
			clock: () => 0,
			tmpDir: () => tmp,
			exec,
			pin: { resolve: async () => ["140.82.121.3"], own: [] },
		});
		const result = await s.testAccess(spec);
		expect(result.ok).toBe(true);
		const call = calls[0] as Call;
		expect(call.env.GIT_TOKEN_VALUE).toBe("ghp_TOKEN_VALUE_123");
		expect(call.argv.join(" ")).not.toContain("ghp_TOKEN");
		expect(content).not.toContain("ghp_TOKEN");
		expect(content).toContain("$GIT_TOKEN_VALUE");
		expect(existsSync(askpass)).toBe(false);
		expect(JSON.stringify(process.env)).toBe(before);
		expect(JSON.stringify(process.env)).not.toContain("ghp_TOKEN");
	});

	test("a token with an ssh url is refused; a stack without a stored token is NOT_FOUND", async () => {
		const bad = await source().testAccess({
			...spec,
			url: "ssh://git@h.example.com/r",
		});
		expect(bad.ok).toBe(false);
		expect(bad.error).toMatch(/https/);
		const none = await source({ pin: ["140.82.121.3"] }).testAccess(spec);
		expect(none.ok).toBe(false);
		expect(none.error).toMatch(/token/);
	});
});

describe("prepare", () => {
	const dir = () => join(work, "app");
	const input = () => ({
		...sshSpec,
		allowLan: false,
		stackId: "s1",
		projectDir: dir(),
		gitDir: gitDir(),
		composeFile: join(dir(), "compose.yaml"),
	});
	const gitDir = () => join(work, "state", "git");
	const trusted = async () => {
		await source({ scan: scanOf() }).testAccess({
			...sshSpec,
			...confirmed(),
		});
		calls = [];
	};
	const existingRepo = () => {
		mkdirSync(gitDir(), { recursive: true });
		writeFileSync(join(gitDir(), "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(dir(), { recursive: true });
		writeFileSync(join(dir(), "compose.yaml"), "services: {}\n");
	};

	test("the first deploy makes the git folder in neod's state, fetches the head and checks it out", async () => {
		await trusted();
		mkdirSync(dir());
		const out = await source().prepare(input(), ctx(), {});
		expect(out).toEqual({ commit: HEAD1 });
		const ops = calls.map((c) => sub(c.argv));
		// m-25: the head first, its id says the object format of the new git folder
		expect(ops).toEqual([
			"ls-remote",
			"init",
			"fetch",
			"rev-parse",
			"cat-file",
			"ls-tree",
			"checkout",
			// G-PERM: the tracked files are listed again to set their modes
			"ls-tree",
		]);
		// G1-6b: every call names the git folder and the work tree; nothing git-owned is in the project folder
		for (const c of calls.filter((c) => sub(c.argv) !== "ls-remote"))
			expect(c.env).toMatchObject({ GIT_DIR: gitDir(), GIT_WORK_TREE: dir() });
		expect(readdirSync(dir())).toEqual(["compose.yaml"]);
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("a later deploy fetches the branch ref and checks out what it found", async () => {
		await trusted();
		existingRepo();
		remote.head = HEAD2;
		const out = await source().prepare(input(), ctx(), {});
		expect(out.commit).toBe(HEAD2);
		expect(calls.map((c) => sub(c.argv))).toEqual([
			"ls-remote",
			"rev-parse",
			"fetch",
			"rev-parse",
			"cat-file",
			"ls-tree",
			"checkout",
			"ls-tree",
		]);
		const fetch = (calls[2] as Call).argv;
		expect(fetch.at(-1)).toBe("+refs/heads/main:refs/neo/target");
		const co = (calls.at(-2) as Call).argv;
		expect(co).toContain(HEAD2);
		expect((calls.at(-2) as Call).cwd).toBe(dir());
	});

	test("a named commit (rollback, approval) is checked out as it is, without asking the server for the head", async () => {
		await trusted();
		existingRepo();
		const out = await source().prepare(input(), ctx(), { commit: HEAD1 });
		expect(out.commit).toBe(HEAD1);
		expect(calls.map((c) => sub(c.argv))).toEqual([
			"rev-parse",
			"cat-file",
			"ls-tree",
			"checkout",
			"ls-tree",
		]);
	});

	test("m-25: a SHA-256 repository gets a SHA-256 git folder; a folder of the other format is refused", async () => {
		await trusted();
		mkdirSync(dir());
		const long = "3".repeat(64);
		remote.head = long;
		await source().prepare(input(), ctx(), {});
		const init = calls.find((c) => sub(c.argv) === "init")?.argv ?? [];
		expect(init).toContain("--object-format=sha256");
		// the git folder made above answers sha1 (the fake): a 64 character commit no longer fits it
		calls = [];
		await expect(
			source().prepare(input(), ctx(), { commit: long }),
		).rejects.toThrow(/sha256 commit ids and the checkout sha1/);
	});

	test("a hostile commit id is refused", async () => {
		await trusted();
		for (const commit of [
			"main",
			"--upload-pack=x",
			`${HEAD1}\n`,
			"a".repeat(41),
		])
			await expect(
				source().prepare(input(), ctx(), { commit }),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
	});

	test("m-26: a folder with files but no git folder (a restored stack folder) is adopted, its files stay", async () => {
		await trusted();
		mkdirSync(dir());
		writeFileSync(join(dir(), "mine.txt"), "x");
		expect(await source().prepare(input(), ctx(), {})).toEqual({
			commit: HEAD1,
		});
		expect(readFileSync(join(dir(), "mine.txt"), "utf8")).toBe("x");
		expect(existsSync(join(gitDir(), "HEAD"))).toBe(true);
	});

	test("a host key that was never trusted stops the deploy before git runs", async () => {
		mkdirSync(dir());
		await expect(source().prepare(input(), ctx(), {})).rejects.toThrow(
			/not trusted yet/,
		);
		expect(calls).toEqual([]);
		expect(readdirSync(tmp)).toEqual([]);
	});
});

describe("assertComposeInside", () => {
	test("a compose file that is a symlink out of the repository is refused, also through a linked folder", () => {
		const repo = join(work, "repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		const outside = join(work, "outside.yaml");
		writeFileSync(outside, "services: {}\n");
		writeFileSync(join(repo, "ok.yaml"), "services: {}\n");
		symlinkSync(outside, join(repo, "link.yaml"));
		symlinkSync(work, join(repo, "dir"));
		symlinkSync(join(repo, ".git", "config"), join(repo, "ingit.yaml"));
		writeFileSync(join(repo, ".git", "config"), "x");
		expect(() =>
			assertComposeInside(repo, join(repo, "ok.yaml")),
		).not.toThrow();
		expect(() => assertComposeInside(repo, join(repo, "link.yaml"))).toThrow(
			/leaves the repository/,
		);
		expect(() =>
			assertComposeInside(repo, join(repo, "dir", "outside.yaml")),
		).toThrow(/leaves the repository/);
		expect(() => assertComposeInside(repo, join(repo, "ingit.yaml"))).toThrow();
		expect(() => assertComposeInside(repo, join(repo, "missing.yaml"))).toThrow(
			/not in the repository/,
		);
	});
});

describe("G1-6 C-5: links of a commit (linkProblem)", () => {
	const T = (oid = "a".repeat(40)) => ({ mode: "040000", type: "tree", oid });
	const B = { mode: "100644", type: "blob", oid: "b".repeat(40) };
	const L = { mode: "120000", type: "blob", oid: "c".repeat(40) };
	const judge = (
		links: Record<string, string>,
		extra: Record<string, typeof B> = {},
		onDisk?: (p: string) => "link" | "other",
	) => {
		const tree = new Map<string, typeof B>(Object.entries(extra));
		for (const path of Object.keys(links)) tree.set(path, L);
		const targets = new Map(Object.entries(links));
		return Object.fromEntries(
			Object.keys(links).map((p) => [p, linkProblem(tree, targets, p, onDisk)]),
		);
	};

	test("absolute targets, targets above the repository and into .git are refused", () => {
		const out = judge(
			{
				app: "/etc",
				inside: "/srv/stacks/x/app",
				up: "..",
				deep: "sub/../../x",
				"sub/up2": "../../etc",
				git: ".git",
				gitcfg: "./sub/../.git/config",
				empty: "",
			},
			{ sub: T() },
		);
		expect(out.app).toMatch(/absolute/);
		expect(out.inside).toMatch(/absolute/);
		expect(out.up).toMatch(/above the repository/);
		expect(out.deep).toMatch(/above the repository/);
		expect(out["sub/up2"]).toMatch(/above the repository/);
		expect(out.git).toMatch(/into .git/);
		expect(out.gitcfg).toMatch(/into .git/);
		expect(out.empty).toMatch(/empty/);
	});

	test("a chain whose every link looks harmless on its own is followed like the kernel does", () => {
		// sub/d -> .. is the repository itself; sub/k -> d/../.. then goes two folders above it
		const out = judge(
			{ "sub/d": "..", "sub/k": "d/../..", "a/b": "../c", c: "/etc" },
			{ sub: T(), a: T() },
		);
		expect(out["sub/d"]).toBeNull();
		expect(out["sub/k"]).toMatch(/above the repository/);
		expect(out["a/b"]).toMatch(/passes through c, a link to an absolute path/);
	});

	test("a loop of links is refused; links that stay inside are fine", () => {
		const out = judge(
			{ x: "y", y: "x", app: "sub", "sub/self": ".", "sub/back": "../sub" },
			{ sub: T() },
		);
		expect(out.x).toMatch(/loop/);
		expect(out.app).toBeNull();
		expect(out["sub/self"]).toBeNull();
		expect(out["sub/back"]).toBeNull();
	});

	test("what the commit does not have is looked at in the folder: a link there, or .. after it, is refused", () => {
		const disk = (p: string) => (p === "data" ? "link" : "other");
		const out = judge(
			{
				app: "data/x",
				other: "made/..",
				file: "README/..",
				ok: "made/y",
			},
			{ README: B },
			disk,
		);
		expect(out.app).toMatch(/a link in the folder that is not in the commit/);
		expect(out.other).toMatch(/not a folder of the commit/);
		expect(out.file).toMatch(/not a folder of the commit/);
		expect(out.ok).toBeNull();
	});

	test("G1-8 C-8: a NUL or another control character in a target is refused (git and the kernel cut at the NUL)", () => {
		// checked out, x -> .., z -> x/.., w -> z/..: v leads three folders above the repository
		const out = judge({
			x: "..\0",
			z: "x/..\0",
			w: "z/..\0",
			v: "w/etc",
			tab: "a\tb",
		});
		for (const p of ["x", "z", "w", "tab"])
			expect(out[p]).toMatch(/control character/);
		expect(out.v).not.toBeNull();
	});

	test("parseTree reads the -z listing and refuses what it cannot read", () => {
		const out = parseTree(
			`040000 tree ${"a".repeat(40)}\tsub\x00120000 blob ${"c".repeat(40)}\tsub/a b\n\x00`,
		);
		expect(out.get("sub/a b\n")).toMatchObject({ mode: "120000" });
		expect(() => parseTree("garbage\x00")).toThrow(/cannot read/);
	});
});

describe("G1-6 C-5: a real git checkout (local repository standing in for the server)", () => {
	let repo: TestRepo;
	const dir = () => join(work, "proj");
	const spec = {
		url: "https://git.example.com/me/app",
		branch: "main",
		auth: "none" as const,
		allowLan: false,
		owner: { kind: "stack" as const, stackId: "s1" },
		stackId: "s1",
		projectDir: "",
		composeFile: "",
	};
	const real = () =>
		new GitSource({
			db,
			secrets,
			keys,
			clock: () => 1_800_000_000_000,
			tmpDir: () => tmp,
			exec: repo.exec(),
			pin: { resolve: async () => ["203.0.113.9"], own: [] },
		});
	const gitDir = () => join(work, "state", "git");
	const prepare = (target: { commit?: string } = {}) =>
		real().prepare(
			{
				...spec,
				projectDir: dir(),
				gitDir: gitDir(),
				composeFile: join(dir(), "compose.yaml"),
			},
			ctx(),
			target,
		);
	const head = () => git(dir(), `--git-dir=${gitDir()}`, "rev-parse", "HEAD");
	const index = () => readFileSync(join(dir(), "app", "index.html"), "utf8");
	const isDir = (p: string) => lstatSync(join(dir(), p)).isDirectory();
	const lines: string[] = [];
	const restore = (commit: string | null) =>
		restoreCheckout(repo.exec(), dir(), gitDir(), commit, (l) => lines.push(l));

	beforeEach(() => {
		repo = new TestRepo(join(work, "server"));
		mkdirSync(dir());
		lines.length = 0;
	});

	test("a new commit that turns ./app into a link to /etc is refused and the folder keeps the old commit", async () => {
		const c1 = repo.commit({
			"compose.yaml": "services: {}\n",
			"app/index.html": "one",
		});
		expect(await prepare()).toEqual({ commit: c1 });
		expect(isDir("app")).toBe(true);
		for (const target of ["/etc", "../../../../etc", "sub/../.."]) {
			repo.commit({ app: { link: target }, sub: null });
			await expect(prepare()).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringMatching(/link app -> .* leaves the repository/),
			});
			expect(isDir("app")).toBe(true);
			expect(index()).toBe("one");
			expect(head()).toBe(c1);
		}
		// a link that stays inside is checked out
		const c3 = repo.commit({ app: { link: "www" }, "www/index.html": "two" });
		expect(await prepare()).toEqual({ commit: c3 });
		expect(lstatSync(join(dir(), "app")).isSymbolicLink()).toBe(true);
		expect(index()).toBe("two");
	});

	test("the first fetch does not check out a commit with a link out of the repository", async () => {
		repo.commit({ "compose.yaml": "services: {}\n", data: { link: "/root" } });
		await expect(prepare()).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(dir())).toEqual([]);
		expect(existsSync(join(gitDir(), "HEAD"))).toBe(true);
	});

	test("a link through a link the folder has but the commit does not is refused", async () => {
		repo.commit({ "compose.yaml": "services: {}\n" });
		await prepare();
		// what a container with a writable bind of the project folder could leave there
		symlinkSync("/etc", join(dir(), "made"));
		repo.commit({ app: { link: "made" } });
		await expect(prepare()).rejects.toThrow(
			/a link in the folder that is not in the commit/,
		);
		expect(existsSync(join(dir(), "app"))).toBe(false);
	});

	test("restoreCheckout goes back to the deployed commit, or to no files, and keeps what containers wrote", async () => {
		const c1 = repo.commit({
			"compose.yaml": "services: {}\n",
			"app/index.html": "one",
		});
		await prepare();
		const c2 = repo.commit({ "app/index.html": "two", "new.txt": "n" });
		await prepare();
		expect(index()).toBe("two");
		writeFileSync(join(dir(), "app", "written-by-a-container"), "x");
		await restore(c1);
		expect(head()).toBe(c1);
		expect(index()).toBe("one");
		expect(existsSync(join(dir(), "new.txt"))).toBe(false);
		expect(existsSync(join(dir(), "app", "written-by-a-container"))).toBe(true);
		expect(lines.at(-1)).toMatch(/back at/);
		// the deploy stopped before its checkout: a tracked file a container changed stays as it is
		writeFileSync(join(dir(), "app", "index.html"), "changed in the container");
		await restore(c1);
		expect(index()).toBe("changed in the container");
		// nothing was deployed yet: no tracked file is left
		await prepare({ commit: c2 });
		await restore(null);
		expect(readdirSync(dir()).sort()).toEqual(["app"]);
		expect(readdirSync(join(dir(), "app"))).toEqual(["written-by-a-container"]);
		// G1-7 I-16: a deployed commit that is not in the object store: the folder is left as it is, never emptied
		await prepare({ commit: c2 });
		await expect(restore("f".repeat(40))).rejects.toThrow(
			/not in the checkout any more; the project folder was left as it is/,
		);
		expect(readFileSync(join(dir(), "compose.yaml"), "utf8")).toBe(
			"services: {}\n",
		);
	});

	describe("G-PERM: the tracked content of a checkout gets normal modes", () => {
		const modeOf = (p: string) => lstatSync(join(dir(), p)).mode & 0o777;
		const tracked = [
			"compose.yaml",
			"app/index.html",
			"deep/a/b/file.txt",
			"bin/run.sh",
		];
		const folders = ["app", "deep", "deep/a", "deep/a/b", "bin"];
		const author = () => join(work, "server", "author");
		/** What `UMask=0077` leaves: every tracked file 0600 and every folder (the root too) 0700. */
		const restrict = () => {
			for (const p of tracked) chmodSync(join(dir(), p), 0o600);
			for (const p of folders) chmodSync(join(dir(), p), 0o700);
			chmodSync(dir(), 0o700);
		};
		const commitWithScript = () => {
			repo.commit({
				"compose.yaml": "services: {}\n",
				"app/index.html": "one",
				"deep/a/b/file.txt": "f",
				"bin/run.sh": "#!/bin/sh\n",
				data: { link: "cache" },
			});
			chmodSync(join(author(), "bin", "run.sh"), 0o755);
			return repo.commit({}, "run.sh is executable");
		};
		const untracked = () => {
			mkdirSync(join(dir(), "cache"), { mode: 0o700 });
			chmodSync(join(dir(), "cache"), 0o700);
			writeFileSync(join(dir(), "cache", "db"), "x", { mode: 0o600 });
			chmodSync(join(dir(), "cache", "db"), 0o600);
			writeFileSync(join(dir(), "note.txt"), "x", { mode: 0o600 });
			chmodSync(join(dir(), "note.txt"), 0o600);
		};

		test("prepare sets 0644 / 0755 on tracked files, 0755 on their folders, and leaves the root, untracked data and links alone", async () => {
			commitWithScript();
			await prepare();
			untracked();
			restrict();
			// the content did not change, so git rewrites nothing: only the explicit modes repair it
			await prepare();
			for (const p of ["compose.yaml", "app/index.html", "deep/a/b/file.txt"])
				expect(modeOf(p)).toBe(0o644);
			expect(modeOf("bin/run.sh")).toBe(0o755);
			for (const p of folders) expect(modeOf(p)).toBe(0o755);
			expect(modeOf(".")).toBe(0o700);
			expect(modeOf("cache")).toBe(0o700);
			expect(modeOf("cache/db")).toBe(0o600);
			expect(modeOf("note.txt")).toBe(0o600);
			// the tracked link was not followed (its target `cache` keeps its mode) and is still a link
			expect(lstatSync(join(dir(), "data")).isSymbolicLink()).toBe(true);
		});

		test("restoreCheckout sets the modes too", async () => {
			const c1 = commitWithScript();
			repo.commit({ "app/index.html": "two" });
			await prepare();
			restrict();
			await restore(c1);
			expect(index()).toBe("one");
			expect(modeOf("compose.yaml")).toBe(0o644);
			expect(modeOf("app/index.html")).toBe(0o644);
			expect(modeOf("bin/run.sh")).toBe(0o755);
			for (const p of folders) expect(modeOf(p)).toBe(0o755);
			expect(modeOf(".")).toBe(0o700);
		});

		test("a folder that is a link in the project folder is skipped, and so is what is behind it; a missing file is logged, not thrown", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			// a container swapped a tracked folder for a link to a folder outside the project, and removed a tracked file
			const outside = join(work, "outside");
			mkdirSync(join(outside, "a", "b"), { recursive: true });
			writeFileSync(join(outside, "a", "b", "file.txt"), "secret", {
				mode: 0o600,
			});
			chmodSync(join(outside, "a"), 0o700);
			rmSync(join(dir(), "deep"), { recursive: true });
			symlinkSync(outside, join(dir(), "deep"));
			rmSync(join(dir(), "bin", "run.sh"));
			const logged: string[] = [];
			await fixTrackedModes(
				repo.exec(),
				c1,
				dir(),
				checkoutEnv(gitEnv(), gitDir(), dir()),
				(l) => logged.push(l),
			);
			expect(lstatSync(join(outside, "a")).mode & 0o777).toBe(0o700);
			expect(lstatSync(join(outside, "a", "b", "file.txt")).mode & 0o777).toBe(
				0o600,
			);
			expect(modeOf("app/index.html")).toBe(0o644);
			expect(logged.join("\n")).toMatch(/run\.sh/);
		});

		const fix = (c: string, ops?: ModeOps) => {
			const logged: string[] = [];
			return fixTrackedModes(
				repo.exec(),
				c,
				dir(),
				checkoutEnv(gitEnv(), gitDir(), dir()),
				(l) => logged.push(l),
				undefined,
				ops,
			).then(() => logged);
		};
		const makeOutside = () => {
			const outside = join(work, "outside");
			mkdirSync(join(outside, "a", "b"), { recursive: true });
			writeFileSync(join(outside, "a", "b", "file.txt"), "secret", {
				mode: 0o600,
			});
			chmodSync(join(outside, "a"), 0o700);
			chmodSync(join(outside, "a", "b"), 0o700);
			return outside;
		};

		test("a tracked folder swapped for a link to a folder outside while the modes are being set: nothing outside is changed", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			const outside = makeOutside();
			let swapped = false;
			// the swap happens after `deep` was checked and before `deep/a` is opened (a container with a writable bind)
			const ops = emulated([], (path) => {
				if (swapped || !path.endsWith(join("proj", "deep", "a"))) return;
				swapped = true;
				rmSync(join(dir(), "deep"), { recursive: true });
				symlinkSync(outside, join(dir(), "deep"));
			});
			const logged = await fix(c1, ops);
			expect(swapped).toBe(true);
			expect(lstatSync(join(outside, "a")).mode & 0o777).toBe(0o700);
			expect(lstatSync(join(outside, "a", "b")).mode & 0o777).toBe(0o700);
			expect(lstatSync(join(outside, "a", "b", "file.txt")).mode & 0o777).toBe(
				0o600,
			);
			expect(logged.join("\n")).toMatch(/deep\/a \(not inside the project/);
			expect(modeOf("app/index.html")).toBe(0o644);
		});

		test("an entry whose descriptor is not at <project folder>/<path> is not changed, and is logged", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			const base = emulated();
			const logged = await fix(c1, {
				...base,
				fdPath: () => join(work, "outside", "x"),
			});
			for (const p of tracked) expect(modeOf(p)).toBe(0o600);
			for (const p of folders) expect(modeOf(p)).toBe(0o700);
			expect(logged.join("\n")).toMatch(
				/could not be set: .*\(not inside the project folder\)/,
			);
			// the same ops with the true path set the modes
			await fix(c1, base);
			expect(modeOf("app/index.html")).toBe(0o644);
		});

		test("a FIFO where a tracked file is: opened only with O_PATH | O_NOFOLLOW, skipped, mode unchanged", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			rmSync(join(dir(), "app", "index.html"));
			execFileSync("mkfifo", ["-m", "0600", join(dir(), "app", "index.html")]);
			const opened: { path: string; flags: number }[] = [];
			await fix(c1, emulated(opened));
			expect(opened.length).toBeGreaterThan(0);
			for (const o of opened) {
				expect(o.flags & O_PATH).toBe(O_PATH);
				expect(o.flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
				expect(o.flags & constants.O_NONBLOCK).toBe(0);
			}
			expect(opened.some((o) => o.path.endsWith("index.html"))).toBe(true);
			const st = lstatSync(join(dir(), "app", "index.html"));
			expect(st.isFIFO()).toBe(true);
			expect(st.mode & 0o777).toBe(0o600);
			expect(modeOf("compose.yaml")).toBe(0o644);
		});

		test.runIf(hasProc)(
			"on Linux (real /proc and O_PATH): a FIFO at a tracked path is skipped without hanging, the rest is set",
			async () => {
				const c1 = commitWithScript();
				await prepare();
				restrict();
				rmSync(join(dir(), "app", "index.html"));
				execFileSync("mkfifo", [
					"-m",
					"0600",
					join(dir(), "app", "index.html"),
				]);
				await fix(c1);
				expect(lstatSync(join(dir(), "app", "index.html")).isFIFO()).toBe(true);
				expect(modeOf("app/index.html")).toBe(0o600);
				expect(modeOf("compose.yaml")).toBe(0o644);
				expect(modeOf("deep/a/b")).toBe(0o755);
			},
		);

		test.runIf(hasProc)(
			"on Linux: a folder swapped for a link to a folder outside is skipped",
			async () => {
				const c1 = commitWithScript();
				await prepare();
				restrict();
				const outside = makeOutside();
				rmSync(join(dir(), "deep"), { recursive: true });
				symlinkSync(outside, join(dir(), "deep"));
				await fix(c1);
				expect(lstatSync(join(outside, "a")).mode & 0o777).toBe(0o700);
				expect(
					lstatSync(join(outside, "a", "b", "file.txt")).mode & 0o777,
				).toBe(0o600);
			},
		);

		test("without /proc nothing is changed and one line says so", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			const logged = await fix(c1, { ...emulated(), available: false });
			for (const p of tracked) expect(modeOf(p)).toBe(0o600);
			expect(logged).toHaveLength(1);
			expect(logged[0]).toMatch(/no \/proc/);
		});

		test("setgid folders get plain 0755: no chmod ever asks for a setuid/setgid bit (the deploy job's RestrictSUIDSGID refuses them)", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			// the stacks root is setgid, so every folder git creates below it is too
			for (const p of folders) chmodSync(join(dir(), p), 0o2700);
			const requested: { mode: number; folder: boolean }[] = [];
			const base = emulated();
			const logged = await fix(c1, {
				...base,
				// what the seccomp filter does: EPERM for any requested mode with a 0o6000 bit
				chmod: (fd, mode) => {
					requested.push({ mode, folder: fstatSync(fd).isDirectory() });
					if (mode & 0o6000)
						throw Object.assign(new Error("EPERM"), { code: "EPERM" });
					base.chmod(fd, mode);
				},
			});
			expect(requested.length).toBeGreaterThan(0);
			for (const r of requested) expect(r.mode & 0o6000).toBe(0);
			const folderModes = requested.filter((r) => r.folder).map((r) => r.mode);
			expect(folderModes).toHaveLength(folders.length);
			for (const m of folderModes) expect(m).toBe(0o755);
			// the setgid bit is gone, the folders below a setgid one were reached, and nothing failed
			for (const p of folders)
				expect(lstatSync(join(dir(), p)).mode & 0o7777).toBe(0o755);
			expect(modeOf("deep/a/b/file.txt")).toBe(0o644);
			expect(logged).toEqual([]);
		});

		test("an entry that was removed or renamed inside the project while the modes were set is logged as that, not as outside", async () => {
			const c1 = commitWithScript();
			await prepare();
			restrict();
			const root = realpathSync(dir());
			const logged = await fix(c1, {
				...emulated(),
				fdPath: () => `${root}/gone (deleted)`,
			});
			expect(logged.join("\n")).toMatch(/\(moved while the modes were set\)/);
			expect(logged.join("\n")).not.toMatch(/not inside the project folder/);
			for (const p of tracked) expect(modeOf(p)).toBe(0o600);
		});

		test("entry paths with an empty, . or .. part or a .git part are never opened", async () => {
			const oid = "a".repeat(40);
			const victim = join(work, "victim");
			writeFileSync(victim, "x", { mode: 0o600 });
			const bad = [
				["040000 tree", ".."],
				["100644 blob", "../victim"],
				["100644 blob", "ok/../../victim"],
				["100644 blob", "./app/index.html"],
				["100644 blob", "ok//f"],
				["040000 tree", ".git"],
				["100644 blob", ".git/config"],
				["100644 blob", "x/.GIT/hooks"],
			];
			const good = [
				["040000 tree", "ok"],
				["100644 blob", "ok/f"],
			];
			mkdirSync(join(dir(), "ok"));
			writeFileSync(join(dir(), "ok", "f"), "x", { mode: 0o600 });
			chmodSync(join(dir(), "ok"), 0o700);
			const stdout = [...bad, ...good]
				.map(([head, path]) => `${head} ${oid}\t${path}\0`)
				.join("");
			const opened: { path: string; flags: number }[] = [];
			const logged: string[] = [];
			await fixTrackedModes(
				async () => ({ code: 0, stdout, stderr: "" }),
				"c".repeat(40),
				dir(),
				{},
				(l) => logged.push(l),
				undefined,
				emulated(opened),
			);
			expect(opened.map((o) => o.path)).toEqual([
				join(dir(), "ok"),
				join(dir(), "ok", "f"),
			]);
			expect(modeOf("ok")).toBe(0o755);
			expect(modeOf("ok/f")).toBe(0o644);
			expect(lstatSync(victim).mode & 0o777).toBe(0o600);
			expect(logged.join("\n")).toMatch(/8 paths could not be set/);
		});
	});

	test("G1-7 I-16: after the migration only the head is fetched; the deployed commit (more than 50 behind) is fetched by id first, and a stop puts it back", async () => {
		const deployed = repo.commit({
			"compose.yaml": "services: {}\n",
			"app/index.html": "deployed",
		});
		for (let i = 0; i < 55; i++) repo.commit({ [`n/${i}`]: String(i) });
		const head = repo.commit({ "app/index.html": "new" });
		// the stack runs `deployed`; then its git folder is new (a migration, or a state folder lost)
		expect(await prepare({ commit: deployed })).toEqual({ commit: deployed });
		rmSync(gitDir(), { recursive: true, force: true });
		const out = await real().prepare(
			{
				...spec,
				projectDir: dir(),
				gitDir: gitDir(),
				composeFile: join(dir(), "compose.yaml"),
			},
			ctx(),
			{ keep: deployed },
		);
		expect(out).toEqual({ commit: head });
		expect(index()).toBe("new");
		// the deploy stops at the gate
		await restore(deployed);
		expect(index()).toBe("deployed");
		expect(
			git(dir(), `--git-dir=${gitDir()}`, "rev-parse", "refs/neo/keep"),
		).toBe(deployed);
	}, 30_000); // 57 commits, each a few git processes

	test("G1-7 I-16: a deployed commit the server no longer has stops the deploy before the checkout", async () => {
		repo.commit({ "compose.yaml": "services: {}\n", "app/index.html": "one" });
		await prepare();
		repo.commit({ "app/index.html": "two" });
		await expect(
			real().prepare(
				{
					...spec,
					projectDir: dir(),
					gitDir: gitDir(),
					composeFile: join(dir(), "compose.yaml"),
				},
				ctx(),
				{ keep: "e".repeat(40) },
			),
		).rejects.toThrow(
			/nothing was changed in the project folder\. Delete the stack and create it again/,
		);
		expect(index()).toBe("one");
	});

	test("G1-7 C-6: names that are not valid UTF-8 refuse the commit (two of them would collide and hide a link)", async () => {
		repo.commit({ "compose.yaml": "services: {}\n" });
		await prepare();
		// bytes 0xFE and 0xFF both decode to U+FFFD: 0xFE is a link to /, 0xFF a folder that, read as text, would
		// overwrite it in the listing; `app -> <0xFE>/etc` then looks like a link into that folder
		const sub = repo.tree([
			{
				mode: "100644",
				type: "blob",
				oid: repo.blob("x"),
				name: Buffer.from("etc"),
			},
		]);
		const tree = repo.tree([
			{
				mode: "100644",
				type: "blob",
				oid: repo.blob("services: {}\n"),
				name: Buffer.from("compose.yaml"),
			},
			{
				mode: "120000",
				type: "blob",
				oid: repo.blob(Buffer.from([0xfe, 0x2f, 0x65, 0x74, 0x63])),
				name: Buffer.from("app"),
			},
			{
				mode: "120000",
				type: "blob",
				oid: repo.blob("/"),
				name: Buffer.from([0xfe]),
			},
			{ mode: "040000", type: "tree", oid: sub, name: Buffer.from([0xff]) },
		]);
		repo.commitTree(tree);
		await expect(prepare()).rejects.toThrow(/not valid UTF-8/);
		expect(existsSync(join(dir(), "app"))).toBe(false);
	});

	/** A commit of compose.yaml and one link `app` whose target is the raw bytes given. */
	function linkCommit(target: Buffer): void {
		repo.commitTree(
			repo.tree([
				{
					mode: "100644",
					type: "blob",
					oid: repo.blob("services: {}\n"),
					name: Buffer.from("compose.yaml"),
				},
				{
					mode: "120000",
					type: "blob",
					oid: repo.blob(target),
					name: Buffer.from("app"),
				},
			]),
		);
	}

	test("G1-8 m-31: a link target that is not valid UTF-8, with no name colliding, is refused", async () => {
		repo.commit({ "compose.yaml": "services: {}\n" });
		await prepare();
		linkCommit(Buffer.from([0x73, 0x75, 0x62, 0xff]));
		await expect(prepare()).rejects.toThrow(/not valid UTF-8/);
		expect(existsSync(join(dir(), "app"))).toBe(false);
	});

	test("G1-8 C-8: a link target with a NUL byte (checked out as ..) is refused before the checkout", async () => {
		repo.commit({ "compose.yaml": "services: {}\n" });
		await prepare();
		linkCommit(Buffer.from("..\0"));
		await expect(prepare()).rejects.toThrow(/control character/);
		expect(existsSync(join(dir(), "app"))).toBe(false);
	});

	test("G1-7 m-20: a link into a submodule folder is refused", async () => {
		const other = new TestRepo(join(work, "other2"));
		const sub = other.commit({ x: "s" });
		repo.commit({
			"compose.yaml": "services: {}\n",
			mod: { gitlink: sub },
			app: { link: "mod/x" },
		});
		await expect(prepare()).rejects.toThrow(/submodule folder/);
	});

	/** What a container with a writable bind of the project folder can leave there: git's config, hooks, filters. */
	function plantGit(where: string, marker: string): void {
		mkdirSync(join(where, "hooks"), { recursive: true });
		writeFileSync(
			join(where, "config"),
			[
				"[core]",
				"\trepositoryformatversion = 0",
				"\tbare = false",
				`\tfsmonitor = touch ${marker}-fsmonitor`,
				`\tsshCommand = touch ${marker}-ssh`,
				`\thooksPath = ${join(where, "hooks")}`,
				'[filter "evil"]',
				`\tsmudge = touch ${marker}-smudge; cat`,
				`\tprocess = touch ${marker}-process`,
				'[diff "evil"]',
				`\ttextconv = touch ${marker}-diff`,
				'[url "/nonexistent/"]',
				"\tinsteadOf = https://",
				"[credential]",
				`\thelper = !touch ${marker}-cred`,
				"",
			].join("\n"),
		);
		for (const hook of [
			"post-checkout",
			"reference-transaction",
			"pre-auto-gc",
		]) {
			const file = join(where, "hooks", hook);
			writeFileSync(file, `#!/bin/sh\ntouch ${marker}-${hook}\n`);
			chmodSync(file, 0o755);
		}
	}
	const markers = (marker: string) =>
		readdirSync(dirname(marker)).filter((f) => f.startsWith(basename(marker)));

	test("G1-6b: a git config, hooks and filters a container planted in the project folder never run", async () => {
		const marker = join(work, "pwned");
		repo.commit({ "compose.yaml": "services: {}\n", "app/index.html": "one" });
		await prepare();
		expect(existsSync(join(dir(), ".git"))).toBe(false);
		plantGit(join(dir(), ".git"), marker);
		// the pusher's half: attributes that name the planted drivers
		const c2 = repo.commit({
			".gitattributes": "* filter=evil diff=evil\n",
			"app/index.html": "two",
		});
		expect(await prepare()).toEqual({ commit: c2 });
		await restore(c2);
		expect(markers(marker)).toEqual([]);
		expect(index()).toBe("two");
		expect(head()).toBe(c2);
		// control: the same filter in the git folder git really reads does run (so the test above can fail)
		appendFileSync(
			join(gitDir(), "config"),
			`[filter "evil"]\n\tsmudge = touch ${marker}-control-smudge; cat\n`,
		);
		repo.commit({ "app/index.html": "three" });
		await prepare();
		expect(markers(marker)).toContain("pwned-control-smudge");
	});

	test("G1-6b: a checkout from before keeps its .git in the project folder: it is removed unused, never run", async () => {
		const marker = join(work, "legacy");
		const c1 = repo.commit({
			"compose.yaml": "services: {}\n",
			"app/index.html": "one",
		});
		// the old layout: a clone in the project folder, its config rewritten by a container
		git(work, "clone", "-q", repo.bare, dir());
		plantGit(join(dir(), ".git"), marker);
		writeFileSync(join(dir(), "app", "data-of-a-container"), "keep");
		expect(await prepare()).toEqual({ commit: c1 });
		expect(markers(marker)).toEqual([]);
		expect(existsSync(join(dir(), ".git"))).toBe(false);
		expect(head()).toBe(c1);
		expect(index()).toBe("one");
		expect(
			readFileSync(join(dir(), "app", "data-of-a-container"), "utf8"),
		).toBe("keep");
	});

	test("G1-6b: a submodule is never fetched or checked out: its path stays an empty folder", async () => {
		const other = new TestRepo(join(work, "other"));
		const sub = other.commit({ "x/secret": "s" });
		const c1 = repo.commit({
			"compose.yaml": "services: {}\n",
			".gitmodules": `[submodule "s"]\n\tpath = mod\n\turl = ${other.bare}\n`,
			mod: { gitlink: sub },
		});
		expect(await prepare()).toEqual({ commit: c1 });
		expect(readdirSync(join(dir(), "mod"))).toEqual([]);
		expect(existsSync(join(gitDir(), "modules"))).toBe(false);
	});
});
