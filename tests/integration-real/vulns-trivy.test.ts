import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareDebianVersions } from "../../apps/server/src/vulns/debver.js";
import { withRootfs } from "../../apps/server/src/vulns/rootfs.js";
import { createTrivy } from "../../apps/server/src/vulns/trivy.js";
import {
	osGap,
	readTrivyReport,
	SCANNER_WARNINGS,
	type TrivyReport,
} from "../../apps/server/src/vulns/trivy-json.js";
import {
	execFileResult,
	type HostExec,
} from "../../packages/host/src/index.js";
import { stageRelease } from "./docker-install.js";
import { container, ok, run, sh, skipRealHost } from "./helpers.js";

// Trivy (Maintenance M2) against the real binary on the dev target, run the way neo runs it: as the `neo` account, offline,
// with the folder of rootfs.ts. The stage installs the pinned release (and checks its digest), the database is the real one.
// Checked here: the three-file folder reports the same OS packages and findings as scanning the whole host; the same scan
// works under neo.service's syscall filter; a folder Trivy cannot place in a distribution is a failed scan; `--` before the
// target; an image straight from its registry; debver against the live dpkg; the uninstaller takes the scanner away.
// Not covered: `--image-src docker` (the target has no Docker); its report has the shape of the `--input` one the fixture holds.

const MINUTES = 60_000;
const remote = `/var/tmp/neo-trivy-stage-${process.pid}`;
const FIXTURES = fileURLToPath(new URL("./fixtures/vulns", import.meta.url));
const VULNS = fileURLToPath(
	new URL("../../apps/server/src/vulns/fixtures", import.meta.url),
);
const TRIVY = "/usr/local/lib/neo/trivy";
const CACHE = "/var/lib/neo/trivy";
const SCRATCH = "/var/lib/neo/tmp";
const ENGINE_FLAGS = [
	"--skip-version-check",
	"--disable-telemetry",
	"--cache-dir",
	CACHE,
	"--skip-db-update",
	"--skip-java-db-update",
	"--offline-scan",
	"--quiet",
	"--format",
	"json",
	"--scanners",
	"vuln",
	"--parallel",
	"1",
];

let SCRIPTS = "";
const localBase = mkdtempSync(join(tmpdir(), "neo-vulns-real-"));

/** neo's wrapper of Trivy, with the binary run inside the target as the `neo` account. A scanned folder is copied in first. */
const inTarget: HostExec = async (file, args, opts) => {
	const target = args.at(-1) ?? "";
	const mirrored = args[0] === "rootfs" && target.startsWith(localBase);
	if (mirrored) mirrorIn(target);
	try {
		const env = Object.entries(opts?.env ?? {}).flatMap(([k, v]) => [
			"--env",
			`${k}=${v}`,
		]);
		return await execFileResult(
			"docker",
			["exec", "-u", "neo", ...env, container, file, ...args],
			{
				timeoutMs: opts?.timeoutMs ?? 5 * MINUTES,
				...(opts?.signal ? { signal: opts.signal } : {}),
			},
		);
	} finally {
		if (mirrored) run(["rm", "-rf", target]);
	}
};

function mirrorIn(dir: string) {
	ok(["mkdir", "-p", dir]);
	// tar through `docker exec`, not `docker cp`: cp does not see the target's tmpfs mounts (the target has /tmp as one), and on a
	// Linux host the temp folder IS /tmp (on macOS it is under /var/folders, which is not a mount). COPYFILE_DISABLE keeps
	// macOS's tar from adding `._` files.
	const archive = execFileSync("tar", ["-C", dir, "-cf", "-", "."], {
		env: { ...process.env, COPYFILE_DISABLE: "1" },
		maxBuffer: 256 * 1024 * 1024,
	});
	execFileSync(
		"docker",
		["exec", "-i", container, "tar", "-xf", "-", "-C", dir],
		{ input: archive, maxBuffer: 16 * 1024 * 1024 },
	);
	ok(["chown", "-R", "neo:neo", dir]);
}

const trivy = createTrivy({
	exec: inTarget,
	bin: TRIVY,
	cacheDir: CACHE,
	tmpDir: SCRATCH,
	home: "/var/lib/neo",
	timeoutMs: 8 * MINUTES,
	dbTimeoutMs: 15 * MINUTES,
});

/** What Trivy 0.76.2 logs at debug level when both flags are set (`pkg/notification/notice.go`): no request is made. */
const NO_PHONE_HOME =
	"Version check and telemetry are disabled, skipping request";
/** What it logs at debug level when it does make the request (seen on 0.76.2 for a scan without the two flags). */
const PHONE_HOME = "Running version check and sending anonymous telemetry";

/** The same wrapper with `--debug` added (and `--quiet`, which drops the log, taken out); it keeps each run's stderr. */
const debugRuns: Array<{ args: string[]; stderr: string }> = [];
const debugged: HostExec = async (file, args, opts) => {
	const withDebug = [
		args[0] ?? "",
		"--debug",
		...args.slice(1).filter((a) => a !== "--quiet"),
	];
	const r = await inTarget(file, withDebug, opts);
	debugRuns.push({ args: withDebug, stderr: r.stderr });
	return r;
};
const debugTrivy = createTrivy({
	exec: debugged,
	bin: TRIVY,
	cacheDir: CACHE,
	tmpDir: SCRATCH,
	home: "/var/lib/neo",
	timeoutMs: 8 * MINUTES,
	dbTimeoutMs: 15 * MINUTES,
});

const parseOsRelease = (text: string): Record<string, string> =>
	Object.fromEntries(
		text
			.split("\n")
			.map((l) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l))
			.filter((m): m is RegExpExecArray => m !== null)
			.map((m) => [m[1], (m[2] ?? "").replace(/^"(.*)"$/, "$1")]),
	);

/** The host's own os-release and dpkg status, read inside the target. */
function hostInput() {
	return {
		osRelease: parseOsRelease(ok(["cat", "/etc/os-release"])),
		dpkgStatus: execFileSync(
			"docker",
			["exec", container, "cat", "/var/lib/dpkg/status"],
			{ maxBuffer: 64 * 1024 * 1024 },
		),
	};
}

const keyOf = (f: TrivyReport["findings"][number]) =>
	[f.pkg, f.installed, f.fixed ?? "", f.cve, f.severity, f.status].join("|");

async function threeFileReport(): Promise<TrivyReport> {
	return withRootfs(hostInput(), localBase, ({ dir }) => trivy.scanRootfs(dir));
}

/** What the registry says the digest of `library/<repo>:<tag>` is (the index, which Trivy resolves for its platform). */
async function dockerHubDigest(repo: string, tag: string): Promise<string> {
	const auth = (await (
		await fetch(
			`https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/${repo}:pull`,
		)
	).json()) as { token: string };
	const res = await fetch(
		`https://registry-1.docker.io/v2/library/${repo}/manifests/${tag}`,
		{
			method: "HEAD",
			headers: {
				Authorization: `Bearer ${auth.token}`,
				Accept:
					"application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
			},
		},
	);
	const digest = res.headers.get("docker-content-digest");
	if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest))
		throw new Error(`no digest for ${repo}:${tag} (${res.status})`);
	return digest;
}

describe.skipIf(skipRealHost)("trivy on the dev target", () => {
	beforeAll(() => {
		// a host without the scanner and without a neo account: the stage makes both
		run([
			"bash",
			"-c",
			"rm -rf /usr/local/lib/neo/trivy /var/lib/neo; userdel neo 2>/dev/null; getent group neo >/dev/null && groupdel neo; true",
		]);
		SCRIPTS = stageRelease(remote);
		execFileSync("docker", [
			"cp",
			join(FIXTURES, "stage71.sh"),
			`${container}:${remote}/stage71.sh`,
		]);
		for (const name of ["gen-debver-table.sh", "debver-pairs.txt"])
			execFileSync("docker", [
				"cp",
				join(VULNS, name),
				`${container}:${remote}/${name}`,
			]);
	}, 30 * MINUTES);

	afterAll(() => {
		run(["bash", `${SCRIPTS}/uninstall.sh`, "--purge-data", "--yes"]);
		run([
			"bash",
			"-c",
			"rm -rf /usr/local/lib/neo /var/lib/neo /var/cache/neo-install; userdel neo 2>/dev/null; getent group neo >/dev/null && groupdel neo; true",
		]);
		run(["rm", "-rf", remote]);
		rmSync(localBase, { recursive: true, force: true });
	}, 5 * MINUTES);

	it(
		"stage 71 installs the pinned release for root, gives the scanner's folders to neo, and a second run changes nothing",
		() => {
			const first = run(
				["bash", `${remote}/stage71.sh`, SCRIPTS],
				undefined,
				20 * MINUTES,
			);
			expect(first.status, first.err + first.out).toBe(0);
			const pinned = sh(
				`awk '$1 == "#" && $2 == "version" { print $3 }' ${SCRIPTS}/trivy.sha256`,
			).trim();
			expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
			expect(sh(`${TRIVY} --version`)).toContain(`Version: ${pinned}`);
			expect(sh(`stat -c '%U:%G %a' ${TRIVY}`).trim()).toBe("root:root 755");
			expect(sh(`stat -c '%U:%G %a' ${CACHE}`).trim()).toBe("neo:neo 750");
			expect(sh(`stat -c '%U:%G %a' ${SCRATCH}`).trim()).toBe("neo:neo 700");
			// neo can run it; it cannot change it
			expect(run([TRIVY, "--version"], "neo").status).toBe(0);
			expect(run(["sh", "-c", `echo x >> ${TRIVY}`], "neo").status).not.toBe(0);

			const second = run(["bash", `${remote}/stage71.sh`, SCRIPTS]);
			expect(second.status, second.err).toBe(0);
			expect(second.out).toContain("trivy: no change");
			expect(second.out).not.toContain("downloading Trivy");
		},
		30 * MINUTES,
	);

	it(
		"updateDb downloads the vulnerability database as neo, and the scanner then reports its age",
		async () => {
			// with `--debug`, to see that neither download also asks check.trivy.dev about versions (spec 6.1): the
			// download-only path stops before the check, and the two flags are accepted there
			debugRuns.length = 0;
			await debugTrivy.updateDb();
			expect(debugRuns).toHaveLength(2);
			for (const r of debugRuns) {
				expect(r.stderr, r.args.join(" ")).toContain("DEBUG");
				expect(r.stderr, r.args.join(" ")).not.toContain(PHONE_HOME);
				expect(r.stderr, r.args.join(" ")).not.toContain("[notification]");
			}
			const v = await trivy.version();
			expect(v.version).toMatch(/^\d+\.\d+\.\d+$/);
			expect(v.dbDate).not.toBeNull();
			const ageDays = (Date.now() - (v.dbDate as number)) / 86_400_000;
			expect(ageDays).toBeLessThan(3);
			expect(ageDays).toBeGreaterThanOrEqual(-0.1);
		},
		20 * MINUTES,
	);

	it(
		"the three-file folder reports the same OS packages and findings as scanning the whole host",
		async () => {
			const folder = await threeFileReport();
			expect(folder.os?.family).toBe("debian");
			expect(folder.packages).toBeGreaterThan(50);
			expect(folder.findings.length).toBeGreaterThan(0);

			const whole = readTrivyReport(
				execFileSync(
					"docker",
					[
						"exec",
						container,
						TRIVY,
						"rootfs",
						...ENGINE_FLAGS,
						"--pkg-types",
						"os",
						"--list-all-pkgs",
						"--skip-dirs",
						"/var/lib/neo,/root,/proc,/sys,/dev,/run",
						"/",
					],
					{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
				),
			);
			expect(whole.os?.family).toBe("debian");
			expect(folder.packages).toBe(whole.packages);
			expect(new Set(folder.findings.map(keyOf))).toEqual(
				new Set(whole.findings.map(keyOf)),
			);
			expect(folder.findings.length).toBe(whole.findings.length);
		},
		20 * MINUTES,
	);

	it(
		"a scan makes no request to check.trivy.dev, and its log at debug level still reads as no warning",
		async () => {
			debugRuns.length = 0;
			const report = await withRootfs(hostInput(), localBase, ({ dir }) =>
				debugTrivy.scanRootfs(dir),
			);
			expect(debugRuns).toHaveLength(1);
			const stderr = debugRuns[0]?.stderr ?? "";
			expect(stderr).toContain(NO_PHONE_HOME);
			expect(stderr).not.toContain(PHONE_HOME);
			// the debug log is long and none of its lines is one of the four warnings
			expect(stderr.split("\n").length).toBeGreaterThan(10);
			expect(report.warnings).toEqual([]);
			expect(report.osPkgsResult).toBe(true);
			expect(osGap(report)).toBeNull();
			expect(report.findings.length).toBeGreaterThan(0);

			// `--version` takes neither flag and makes no check
			debugRuns.length = 0;
			const v = await debugTrivy.version();
			expect(v.version).toMatch(/^\d+\.\d+\.\d+$/);
			expect(debugRuns[0]?.stderr).toContain("DEBUG");
			expect(debugRuns[0]?.stderr).not.toContain("[notification]");
		},
		20 * MINUTES,
	);

	it(
		"the same scan works under neo.service's syscall filter and sandbox, as neo",
		async () => {
			const reference = await threeFileReport();
			const sandboxed = await withRootfs(
				hostInput(),
				localBase,
				async ({ dir }) => {
					mirrorIn(dir);
					// The sandbox has PrivateTmp, which hides /tmp (where a Linux host's temp folder is): the folder the scan reads is
					// copied to neo's scratch folder, which the sandbox can see.
					const inside = `${SCRATCH}/sandboxed-${basename(dir)}`;
					ok(["mkdir", "-p", SCRATCH]);
					ok(["cp", "-a", dir, inside]);
					ok(["chown", "-R", "neo:neo", inside]);
					try {
						const out = execFileSync(
							"docker",
							[
								"exec",
								container,
								"systemd-run",
								"--wait",
								"--collect",
								"--pipe",
								"--quiet",
								"-p",
								"User=neo",
								"-p",
								"NoNewPrivileges=yes",
								"-p",
								"ProtectSystem=strict",
								"-p",
								"ProtectHome=yes",
								"-p",
								"PrivateTmp=yes",
								"-p",
								"ReadWritePaths=/var/lib/neo",
								"-p",
								"ProtectKernelTunables=yes",
								"-p",
								"ProtectKernelModules=yes",
								"-p",
								"ProtectControlGroups=yes",
								"-p",
								"ProtectProc=invisible",
								"-p",
								"PrivateDevices=yes",
								"-p",
								"RestrictSUIDSGID=yes",
								"-p",
								"RestrictRealtime=yes",
								"-p",
								"RestrictNamespaces=yes",
								"-p",
								"RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
								"-p",
								"LockPersonality=yes",
								"-p",
								"CapabilityBoundingSet=",
								"-p",
								"SystemCallArchitectures=native",
								"-p",
								"SystemCallFilter=@system-service",
								"-p",
								"SystemCallFilter=~@privileged @resources",
								"-p",
								"SystemCallErrorNumber=EPERM",
								"-p",
								"UMask=0077",
								"-E",
								"HOME=/var/lib/neo",
								"-E",
								"LANG=C.UTF-8",
								"-E",
								`TMPDIR=${SCRATCH}`,
								TRIVY,
								"rootfs",
								...ENGINE_FLAGS,
								"--timeout",
								"8m",
								"--pkg-types",
								"os",
								"--list-all-pkgs",
								"--",
								inside,
							],
							{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
						);
						return readTrivyReport(out);
					} finally {
						run(["rm", "-rf", dir, inside]);
					}
				},
			);
			expect(sandboxed.os?.family).toBe("debian");
			expect(new Set(sandboxed.findings.map(keyOf))).toEqual(
				new Set(reference.findings.map(keyOf)),
			);
		},
		20 * MINUTES,
	);

	it(
		"a folder Trivy cannot place in a distribution is a failed scan, never a clean one",
		async () => {
			// the same folder without etc/debian_version: Trivy answers family `none` with no packages and exit 0
			const twoFile: HostExec = async (file, args, opts) => {
				const dir = args.at(-1) ?? "";
				if (args[0] === "rootfs" && dir.startsWith(localBase)) {
					mirrorIn(dir);
					ok(["rm", `${dir}/etc/debian_version`]);
					try {
						return await execFileResult(
							"docker",
							["exec", "-u", "neo", container, file, ...args],
							{ timeoutMs: 5 * MINUTES },
						);
					} finally {
						run(["rm", "-rf", dir]);
					}
				}
				return inTarget(file, args, opts);
			};
			const weak = createTrivy({
				exec: twoFile,
				bin: TRIVY,
				cacheDir: CACHE,
				tmpDir: SCRATCH,
				home: "/var/lib/neo",
			});
			await expect(
				withRootfs(hostInput(), localBase, ({ dir }) => weak.scanRootfs(dir)),
			).rejects.toThrow(/did not recognise the operating system/);
		},
		10 * MINUTES,
	);

	it(
		"a release newer than the binary logs the warning neo reads: the report lists nothing, and the warning says why",
		async () => {
			// Alpine 3.99.0 is on no release list and no database. The rootfs path runs the same detector as an image scan.
			const fixture = mkdtempSync(join(localBase, "alpine-"));
			mkdirSync(join(fixture, "etc"), { recursive: true });
			mkdirSync(join(fixture, "lib/apk/db"), { recursive: true });
			writeFileSync(join(fixture, "etc/alpine-release"), "3.99.0\n");
			writeFileSync(
				join(fixture, "etc/os-release"),
				'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.99.0\n',
			);
			writeFileSync(
				join(fixture, "lib/apk/db/installed"),
				"C:Q1abcdefghijklmnopqrstuvwxyz=\nP:musl\nV:1.2.5-r10\nA:x86_64\nS:1\nI:1\nT:the musl c library\nU:https://musl.libc.org/\nL:MIT\no:musl\nm:x\nt:1\n\n",
			);
			mirrorIn(fixture);
			let stdout = "";
			let stderr = "";
			try {
				const r = await execFileResult(
					"docker",
					[
						"exec",
						"-u",
						"neo",
						container,
						TRIVY,
						"rootfs",
						...ENGINE_FLAGS.map((f) => (f === "--quiet" ? "--no-progress" : f)),
						"--pkg-types",
						"os",
						"--",
						fixture,
					],
					{ timeoutMs: 5 * MINUTES },
				);
				expect(r.code).toBe(0);
				stdout = r.stdout;
				stderr = r.stderr;
			} finally {
				run(["rm", "-rf", fixture]);
			}
			// the text neo matches on, from the pinned binary itself
			expect(stderr).toContain("This OS version is not on the EOL list");
			const report = readTrivyReport(stdout, stderr);
			expect(report.os?.family).toBe("alpine");
			expect(report.findings).toEqual([]);
			expect(report.warnings.length).toBeGreaterThan(0);
			expect(report.warnings.join("\n")).toContain(
				SCANNER_WARNINGS.unknownRelease,
			);
			expect(osGap(report)).toMatch(/does not know alpine 3\.99/);
		},
		5 * MINUTES,
	);

	it(
		"a recognised release with a package database logs none of the four warnings, and has an os-pkgs result",
		async () => {
			const folder = await threeFileReport();
			expect(folder.warnings).toEqual([]);
			expect(folder.osPkgsResult).toBe(true);
			expect(osGap(folder)).toBeNull();
		},
		10 * MINUTES,
	);

	it("`--` ends the options: a target that looks like a flag is a path, not an option", () => {
		const r = run(
			[TRIVY, "rootfs", ...ENGINE_FLAGS, "--", "--format=table"],
			"neo",
		);
		expect(r.status).not.toBe(0);
		expect(r.err).not.toMatch(/unknown flag/i);
		expect(r.err).toContain("--format=table");
	});

	it(
		"scans an image straight from its registry at a digest",
		async () => {
			const digest = await dockerHubDigest("registry", "3");
			const report = await trivy.scanRemote("registry:3", digest);
			expect(report.os?.family).toBe("alpine");
			expect(report.packages).toBeNull();
			// a current release: nothing the scanner could not judge
			expect(report.osPkgsResult).toBe(true);
			expect(report.warnings).toEqual([]);
			for (const f of report.findings) expect(f.pkg.length).toBeGreaterThan(0);
		},
		15 * MINUTES,
	);

	it("compares versions exactly as the live dpkg does", () => {
		const live = sh(
			`bash ${remote}/gen-debver-table.sh ${remote}/debver-pairs.txt`,
		)
			.trim()
			.split("\n")
			.map((l) => l.split("|") as [string, string, string]);
		expect(live.length).toBeGreaterThanOrEqual(50);
		for (const [a, b, result] of live)
			expect(compareDebianVersions(a, b), `${a} against ${b}`).toBe(
				Number(result),
			);
		// and the table in the repository is what this dpkg says
		const recorded = readFileSync(join(VULNS, "debver-table.txt"), "utf8")
			.trim()
			.split("\n");
		expect(recorded).toEqual(live.map((l) => l.join("|")));
	});

	it("the uninstaller with --purge-data takes the scanner and its data away", () => {
		run(["bash", `${SCRIPTS}/uninstall.sh`, "--purge-data", "--yes"]);
		expect(run(["test", "-e", TRIVY]).status).not.toBe(0);
		expect(run(["test", "-e", CACHE]).status).not.toBe(0);
		expect(run(["test", "-e", SCRATCH]).status).not.toBe(0);
	});
});
