import type { HostExec } from "@neo/host";
import { NeoError } from "@neo/shared";
import {
	osGap,
	osRecognised,
	readTrivyReport,
	readTrivyVersion,
	type TrivyReport,
} from "./trivy-json.js";

// Runs the pinned Trivy binary as neo (spec 6.1). One argv, never a shell, a clean environment, and one process at a time.
// There is no `nice` and no `ionice`: neo.service's syscall filter drops them (@resources), and the owner chose to keep the
// unit as it is. The load is limited by Trivy's own `--parallel 1` and by never running two scans together.

export const TRIVY_BIN = "/usr/local/lib/neo/trivy";
export const TRIVY_CACHE = "/var/lib/neo/trivy";
export const NOT_INSTALLED = "Scanner not installed; run the installer";
const PER_TARGET_TIMEOUT_MS = 10 * 60 * 1000;
const DB_TIMEOUT_MS = 20 * 60 * 1000;
const SAFE_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

export interface TrivyDeps {
	exec: HostExec;
	bin?: string;
	cacheDir?: string;
	/** `TMPDIR` of the scanner: where it unpacks image layers. */
	tmpDir?: string;
	/** `HOME` of the scanner. */
	home?: string;
	/** What the scanner may inherit: only `DOCKER_HOST` and `DOCKER_CONFIG` are taken (to reach the Docker socket). */
	inheritEnv?: Record<string, string | undefined>;
	timeoutMs?: number;
	dbTimeoutMs?: number;
}

export interface Trivy {
	/** The pinned binary's version and the build date of its database (null without a database). */
	version(): Promise<ReturnType<typeof readTrivyVersion>>;
	/** A local image by its id (`sha256:...`), through the Docker socket. Offline. Fails when the scanner could not judge its OS (`osGap`). */
	scanImage(imageId: string, signal?: AbortSignal): Promise<TrivyReport>;
	/** The three-file folder of `rootfs.ts`. Offline. Fails when Trivy does not recognise a Debian in it. */
	scanRootfs(dir: string, signal?: AbortSignal): Promise<TrivyReport>;
	/** An image straight from its registry, at a digest. Needs the network; no database update. Never fails for a gap: the caller reads `osGap`. */
	scanRemote(
		ref: string,
		digest: string,
		signal?: AbortSignal,
	): Promise<TrivyReport>;
	/** The vulnerability database and the Java database. Needs the network. */
	updateDb(signal?: AbortSignal): Promise<void>;
}

const IMAGE_ID = /^(sha256:)?[0-9a-f]{12,64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REGISTRY_REF = /^[a-z0-9][A-Za-z0-9._\-/:@]{0,299}$/;

/** `registry.example/app/web:1.2@sha256:...` and `app/web:1.2` both give the repository without tag or digest. */
export function repositoryOf(ref: string): string {
	const noDigest = ref.split("@")[0] ?? ref;
	const slash = noDigest.lastIndexOf("/");
	const colon = noDigest.indexOf(":", slash + 1);
	return colon === -1 ? noDigest : noDigest.slice(0, colon);
}

const plainLine = (s: string, max: number): string => {
	let out = "";
	for (const ch of s) {
		const c = ch.charCodeAt(0);
		out += c < 0x20 || c === 0x7f ? " " : ch;
	}
	return out.trim().slice(0, max);
};

export function createTrivy(deps: TrivyDeps): Trivy {
	const bin = deps.bin ?? TRIVY_BIN;
	const cache = deps.cacheDir ?? TRIVY_CACHE;
	const timeoutMs = deps.timeoutMs ?? PER_TARGET_TIMEOUT_MS;
	const dbTimeoutMs = deps.dbTimeoutMs ?? DB_TIMEOUT_MS;
	const env: Record<string, string> = {
		PATH: SAFE_PATH,
		HOME: deps.home ?? "/var/lib/neo",
		LANG: "C.UTF-8",
		...(deps.tmpDir ? { TMPDIR: deps.tmpDir } : {}),
	};
	for (const key of ["DOCKER_HOST", "DOCKER_CONFIG"] as const) {
		const value = deps.inheritEnv?.[key];
		if (value) env[key] = value;
	}

	// One scanner process at a time, whoever asks: a queue of promises.
	let tail: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = tail.then(fn, fn);
		tail = run.catch(() => undefined);
		return run;
	};

	async function run(
		args: string[],
		limitMs: number,
		signal: AbortSignal | undefined,
	): Promise<{ stdout: string; stderr: string }> {
		let result: Awaited<ReturnType<HostExec>>;
		try {
			result = await deps.exec(bin, args, {
				env,
				timeoutMs: limitMs,
				...(signal ? { signal } : {}),
			});
		} catch (error) {
			if (error instanceof NeoError && error.code === "UNAVAILABLE") {
				if (error.message.endsWith("is not installed"))
					throw new NeoError("UNAVAILABLE", NOT_INSTALLED);
				if (error.message.endsWith("did not finish in time"))
					throw new NeoError(
						"UNAVAILABLE",
						`The scanner did not finish in ${Math.round(limitMs / 60000)} minutes`,
					);
				if (error.message.endsWith("was cancelled"))
					throw new NeoError("UNAVAILABLE", "The scan was cancelled");
				if (error.message.endsWith("output too large"))
					throw new NeoError(
						"UNAVAILABLE",
						"The scanner's report is too large",
					);
				throw new NeoError(
					"UNAVAILABLE",
					`The scanner could not run: ${plainLine(error.message, 150)}`,
				);
			}
			throw error;
		}
		if (result.code !== 0) {
			const line =
				result.stderr
					.split("\n")
					.map((l) => l.trim())
					.filter((l) => /\b(FATAL|ERROR|error)\b/.test(l))
					.pop() ??
				result.stderr.split("\n").find((l) => l.trim() !== "") ??
				"";
			throw new NeoError(
				"UNAVAILABLE",
				`The scanner failed (exit ${result.code})${line ? `: ${plainLine(line, 200)}` : ""}`,
			);
		}
		return { stdout: result.stdout, stderr: result.stderr };
	}

	// Trivy 0.76.2 calls check.trivy.dev on every scan, sending a fingerprint of the machine, unless both of these are set
	// (`pkg/notification/notice.go`). `--quiet` and `--offline-scan` do not stop it. Spec 6.1: a scan makes no network calls.
	// `image` and `rootfs` take them; the database downloads take them too, though they stop before the check.
	const noPhoneHome = ["--skip-version-check", "--disable-telemetry"];
	const common = [
		...noPhoneHome,
		"--cache-dir",
		cache,
		// Not `--quiet`: that silences the log that says Trivy could not judge an OS. The log goes to stderr, the report to stdout.
		"--no-progress",
		"--format",
		"json",
		"--scanners",
		"vuln",
		"--parallel",
		"1",
		"--timeout",
		`${Math.round(timeoutMs / 60000)}m`,
	];
	const offline = [
		"--skip-db-update",
		"--skip-java-db-update",
		"--offline-scan",
	];

	return {
		async version() {
			const out = await run(
				// `--version` takes neither flag (unknown flag) and runs no update check.
				["--version", "--format", "json", "--cache-dir", cache],
				30_000,
				undefined,
			);
			return readTrivyVersion(out.stdout);
		},
		scanImage(imageId, signal) {
			if (!IMAGE_ID.test(imageId))
				throw new NeoError("INVALID", "not an image id");
			return serial(async () => {
				const out = await run(
					[
						"image",
						...common,
						...offline,
						"--image-src",
						"docker",
						"--list-all-pkgs=false",
						"--",
						imageId,
					],
					timeoutMs,
					signal,
				);
				const report = readTrivyReport(out.stdout, out.stderr);
				// Nothing found is not "clean" when the scanner could not judge the image's OS (spec section 10).
				const gap = osGap(report);
				if (gap)
					throw new NeoError(
						"UNAVAILABLE",
						`The scan of this image says nothing reliable: ${gap}`,
					);
				return report;
			});
		},
		scanRootfs(dir, signal) {
			if (!dir.startsWith("/") || dir.includes("\0"))
				throw new NeoError("INVALID", "not an absolute folder");
			return serial(async () => {
				const out = await run(
					[
						"rootfs",
						...common,
						...offline,
						"--pkg-types",
						"os",
						"--list-all-pkgs",
						"--",
						dir,
					],
					timeoutMs,
					signal,
				);
				const report = readTrivyReport(out.stdout, out.stderr);
				// Without a recognised OS Trivy reports no packages and no findings, and exits 0: that is a failed scan.
				if (!osRecognised(report))
					throw new NeoError(
						"UNAVAILABLE",
						"The scanner did not recognise the operating system, so the scan says nothing about it",
					);
				if (report.os?.family.toLowerCase() !== "debian")
					throw new NeoError(
						"UNAVAILABLE",
						`The scanner took the system for ${plainLine(report.os?.family ?? "", 30)}, not Debian`,
					);
				const gap = osGap(report);
				if (gap)
					throw new NeoError(
						"UNAVAILABLE",
						`The scan of this system says nothing reliable: ${gap}`,
					);
				return report;
			});
		},
		scanRemote(ref, digest, signal) {
			if (!REGISTRY_REF.test(ref))
				throw new NeoError("INVALID", "not an image reference");
			if (!DIGEST.test(digest)) throw new NeoError("INVALID", "not a digest");
			return serial(async () => {
				const out = await run(
					[
						"image",
						...common,
						"--skip-db-update",
						"--skip-java-db-update",
						"--image-src",
						"remote",
						"--list-all-pkgs=false",
						"--",
						`${repositoryOf(ref)}@${digest}`,
					],
					timeoutMs,
					signal,
				);
				// The caller decides what a gap means: the report says what it saw (`warnings`, `osPkgsResult`).
				return readTrivyReport(out.stdout, out.stderr);
			});
		},
		updateDb(signal) {
			return serial(async () => {
				for (const flag of ["--download-db-only", "--download-java-db-only"])
					await run(
						[
							"image",
							flag,
							...noPhoneHome,
							"--quiet",
							"--cache-dir",
							cache,
							"--timeout",
							`${Math.round(dbTimeoutMs / 60000)}m`,
						],
						dbTimeoutMs,
						signal,
					);
			});
		},
	};
}
