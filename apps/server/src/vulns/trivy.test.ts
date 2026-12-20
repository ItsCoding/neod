import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileResult } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTrivy, NOT_INSTALLED, repositoryOf } from "./trivy.js";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-trivy-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for the binary: logs argv and the environment, then does what `mode` says. */
function fakeBin(mode: string, report = "{}") {
	const bin = join(dir, "trivy");
	writeFileSync(join(dir, "report.json"), report);
	writeFileSync(join(dir, "mode"), mode);
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			`echo "$*" >> ${dir}/args.log`,
			`env | sort > ${dir}/env.log`,
			`echo "start $$" >> ${dir}/order.log`,
			`mode=$(cat ${dir}/mode)`,
			'case "$mode" in',
			`  ok) if [ -f ${dir}/stderr.txt ]; then cat ${dir}/stderr.txt >&2; fi; cat ${dir}/report.json ;;`,
			"  fail) echo 'progress...' >&2; echo '2026-11-22T00:00:00Z\tFATAL\tFatal error\trun error: boom' >&2; exit 1 ;;",
			"  slow) sleep 5 ;;",
			`  pause) sleep 0.3; cat ${dir}/report.json ;;`,
			"esac",
			`echo "end $$" >> ${dir}/order.log`,
			"",
		].join("\n"),
	);
	chmodSync(bin, 0o755);
	return bin;
}
const argLines = () =>
	readFileSync(join(dir, "args.log"), "utf8").split("\n").filter(Boolean);

const make = (
	bin: string,
	extra: Partial<Parameters<typeof createTrivy>[0]> = {},
) =>
	createTrivy({
		exec: execFileResult,
		bin,
		cacheDir: "/cache/trivy",
		tmpDir: "/scratch",
		home: "/home/neo",
		...extra,
	});

const DIGEST = `sha256:${"a".repeat(64)}`;

describe("the command lines", () => {
	test("an image scan: offline, no progress bar, log kept, one goroutine, JSON, by id, nothing wrapped around it", async () => {
		const trivy = make(fakeBin("ok", fixture("trivy-image-alpine.json")));
		const r = await trivy.scanImage(`sha256:${"b".repeat(64)}`);
		expect(r.findings.length).toBeGreaterThan(0);
		expect(argLines()).toEqual([
			`image --skip-version-check --disable-telemetry --cache-dir /cache/trivy --no-progress --format json --scanners vuln --parallel 1 --timeout 10m --skip-db-update --skip-java-db-update --offline-scan --image-src docker --list-all-pkgs=false -- sha256:${"b".repeat(64)}`,
		]);
	});

	test("a rootfs scan: offline, OS packages, the package list", async () => {
		const trivy = make(fakeBin("ok", fixture("trivy-rootfs-debian13.json")));
		const r = await trivy.scanRootfs("/var/lib/neo/tmp/scan-0123456789abcdef");
		expect(r.packages).toBe(12);
		expect(argLines()).toEqual([
			"rootfs --skip-version-check --disable-telemetry --cache-dir /cache/trivy --no-progress --format json --scanners vuln --parallel 1 --timeout 10m --skip-db-update --skip-java-db-update --offline-scan --pkg-types os --list-all-pkgs -- /var/lib/neo/tmp/scan-0123456789abcdef",
		]);
	});

	test("a remote check: by repository and digest, with the network, without a database update", async () => {
		const trivy = make(fakeBin("ok", fixture("trivy-image-alpine.json")));
		await trivy.scanRemote("registry.example:5000/app/web:1.25", DIGEST);
		const line = argLines()[0] ?? "";
		expect(
			line.startsWith("image --skip-version-check --disable-telemetry "),
		).toBe(true);
		expect(line).toContain("--image-src remote");
		expect(line).toContain("--skip-db-update --skip-java-db-update");
		expect(line).not.toContain("--offline-scan");
		expect(line.endsWith(`-- registry.example:5000/app/web@${DIGEST}`)).toBe(
			true,
		);
	});

	test("the database update downloads both databases, one after the other", async () => {
		const trivy = make(fakeBin("ok"));
		await trivy.updateDb();
		expect(argLines()).toEqual([
			"image --download-db-only --skip-version-check --disable-telemetry --quiet --cache-dir /cache/trivy --timeout 20m",
			"image --download-java-db-only --skip-version-check --disable-telemetry --quiet --cache-dir /cache/trivy --timeout 20m",
		]);
	});

	// Trivy 0.76.2 (`pkg/notification/notice.go`) calls check.trivy.dev on every run, with a fingerprint of the machine, unless
	// both flags are set. `--quiet` and `--offline-scan` do not stop it (spec 6.1: a scan makes no network calls).
	// `--version` takes neither flag ("unknown flag") and runs no check, so it is the one run without them.
	test("every scan and database download turns off the version check and telemetry, both", async () => {
		const trivy = make(fakeBin("ok", fixture("trivy-image-alpine.json")));
		await trivy.scanImage("0123456789ab");
		await trivy.scanRemote("registry.example/app/web:1", DIGEST);
		writeFileSync(
			join(dir, "report.json"),
			fixture("trivy-rootfs-debian13.json"),
		);
		await trivy.scanRootfs("/var/lib/neo/tmp/scan-0123456789abcdef");
		await trivy.updateDb();
		const lines = argLines();
		expect(lines).toHaveLength(5);
		for (const line of lines) {
			const args = line.split(" ");
			const end = args.indexOf("--");
			const options = end === -1 ? args : args.slice(0, end);
			expect(options, line).toContain("--skip-version-check");
			expect(options, line).toContain("--disable-telemetry");
		}
	});

	test("no nice, no ionice, no shell", async () => {
		const bin = fakeBin("ok", fixture("trivy-image-alpine.json"));
		const called: Array<{ file: string; args: string[] }> = [];
		const trivy = make(bin, {
			exec: (file, args, opts) => {
				called.push({ file, args });
				return execFileResult(file, args, opts);
			},
		});
		await trivy.scanImage("0123456789ab");
		expect(called).toHaveLength(1);
		expect(called[0]?.file).toBe(bin);
		expect(called[0]?.args.join(" ")).not.toMatch(/\b(nice|ionice|sh|bash)\b/);
	});
});

describe("the environment", () => {
	test("is clean: only what the scanner needs, and no TRIVY_ or proxy setting of the server", async () => {
		const before = { ...process.env };
		process.env.TRIVY_INSECURE = "true";
		process.env.HTTPS_PROXY = "http://evil.example";
		process.env.NEO_SECRET = "s3cret";
		try {
			const trivy = make(fakeBin("ok", fixture("trivy-image-alpine.json")), {
				inheritEnv: {
					DOCKER_HOST: "unix:///var/run/docker.sock",
					DOCKER_CONFIG: "/var/lib/neo/docker",
					NEO_SECRET: "s3cret",
					TRIVY_INSECURE: "true",
				},
			});
			await trivy.scanImage("0123456789ab");
		} finally {
			process.env = before;
		}
		const env = readFileSync(join(dir, "env.log"), "utf8");
		const names = env
			.split("\n")
			.filter(Boolean)
			.map((l) => l.split("=")[0])
			.filter((n) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(n ?? ""))
			.sort();
		expect(names).toEqual([
			"DOCKER_CONFIG",
			"DOCKER_HOST",
			"HOME",
			"LANG",
			"PATH",
			"TMPDIR",
		]);
		expect(env).toContain("HOME=/home/neo");
		expect(env).toContain("TMPDIR=/scratch");
		expect(env).not.toContain("s3cret");
	});

	test("without a Docker socket setting the scanner gets none", async () => {
		const trivy = make(fakeBin("ok", fixture("trivy-image-alpine.json")));
		await trivy.scanImage("0123456789ab");
		expect(readFileSync(join(dir, "env.log"), "utf8")).not.toContain("DOCKER");
	});
});

describe("what goes wrong", () => {
	const message = async (p: Promise<unknown>) => {
		try {
			await p;
		} catch (e) {
			expect(e).toBeInstanceOf(NeoError);
			return (e as NeoError).message;
		}
		throw new Error("did not fail");
	};

	test("a missing binary says to run the installer", async () => {
		const trivy = make(join(dir, "nope"));
		expect(await message(trivy.scanImage("0123456789ab"))).toBe(NOT_INSTALLED);
		expect(await message(trivy.updateDb())).toBe(NOT_INSTALLED);
		expect(await message(trivy.version())).toBe(NOT_INSTALLED);
	});

	test("a failed run reports the scanner's own last error line, not the progress", async () => {
		const trivy = make(fakeBin("fail"));
		expect(await message(trivy.scanImage("0123456789ab"))).toBe(
			"The scanner failed (exit 1): 2026-11-22T00:00:00Z FATAL Fatal error run error: boom",
		);
	});

	test("a run that takes too long is stopped and says so", async () => {
		const trivy = make(fakeBin("slow"), { timeoutMs: 300 });
		expect(await message(trivy.scanImage("0123456789ab"))).toMatch(
			/did not finish in/,
		);
	});

	test("a cancelled scan says so", async () => {
		const trivy = make(fakeBin("slow"));
		const controller = new AbortController();
		const p = trivy.scanImage("0123456789ab", controller.signal);
		setTimeout(() => controller.abort(), 100);
		expect(await message(p)).toBe("The scan was cancelled");
	});

	test("a report that is not JSON, or not a report, fails the scan instead of reading as clean", async () => {
		for (const out of ["<html>nope</html>", "[]", '{"Results": 5}', ""]) {
			const trivy = make(fakeBin("ok", out));
			expect(
				(await message(trivy.scanImage("0123456789ab"))).length,
			).toBeGreaterThan(5);
		}
	});

	test("a rootfs report without a recognised OS is a failed scan, never a clean one", async () => {
		const none = JSON.stringify({
			SchemaVersion: 2,
			Metadata: { OS: { Family: "none", Name: "" } },
		});
		const trivy = make(fakeBin("ok", none));
		expect(await message(trivy.scanRootfs("/x/scan-0123456789abcdef"))).toBe(
			"The scanner did not recognise the operating system, so the scan says nothing about it",
		);
		const bare = make(fakeBin("ok", "{}"));
		expect(await message(bare.scanRootfs("/x/scan-0123456789abcdef"))).toMatch(
			/did not recognise the operating system/,
		);
	});

	test("a rootfs report for another family is a failed scan", async () => {
		const alpine = JSON.stringify({
			Metadata: { OS: { Family: "alpine", Name: "3.20" } },
		});
		const trivy = make(fakeBin("ok", alpine));
		expect(await message(trivy.scanRootfs("/x/scan-0123456789abcdef"))).toMatch(
			/not Debian/,
		);
	});

	test("an image with no recognised OS is fine (a distroless image has none)", async () => {
		const none = JSON.stringify({
			Metadata: { OS: { Family: "none" } },
			Results: [],
		});
		const trivy = make(fakeBin("ok", none));
		await expect(trivy.scanImage("0123456789ab")).resolves.toMatchObject({
			findings: [],
		});
	});

	// What Trivy 0.76.2 logs when it cannot judge an OS and still exits 0 with no findings for it.
	const warnLines = {
		"This OS version is not on the EOL list": `2026-11-22T00:00:00Z\tWARN\tThis OS version is not on the EOL list\tfamily="alpine" version="3.25"`,
		"Unsupported os": `2026-11-22T00:00:00Z\tWARN\t[os] Unsupported os\tfamily="wolfi"`,
		"No OS package is detected": `2026-11-22T00:00:00Z\tWARN\tNo OS package is detected. Make sure you haven't deleted any files that contain information about the installed packages.`,
		"Mixing Alpine versions is unsupported": `2026-11-22T00:00:00Z\tWARN\t[alpine] Mixing Alpine versions is unsupported\tos="3.24" repository="3.25"`,
	};
	const alpineReport = fixture("trivy-image-alpine.json");

	test.each(Object.entries(warnLines))(
		"an image scan that logged %j is a failed scan, never a clean one",
		async (_needle, line) => {
			writeFileSync(join(dir, "stderr.txt"), `${line}\n`);
			const trivy = make(fakeBin("ok", alpineReport));
			expect(await message(trivy.scanImage("0123456789ab"))).toMatch(
				/^The scan of this image says nothing reliable: /,
			);
		},
	);

	test.each(Object.entries(warnLines))(
		"a rootfs scan that logged %j is a failed scan, never a clean one",
		async (_needle, line) => {
			writeFileSync(join(dir, "stderr.txt"), `${line}\n`);
			const trivy = make(fakeBin("ok", fixture("trivy-rootfs-debian13.json")));
			expect(
				await message(trivy.scanRootfs("/x/scan-0123456789abcdef")),
			).toMatch(/^The scan of this system says nothing reliable: /);
		},
	);

	test("an image scan whose OS is recognised but has no os-pkgs result is a failed scan", async () => {
		const noOsResult = JSON.stringify({
			Metadata: { OS: { Family: "alpine", Name: "3.24.3" } },
			Results: [{ Target: "app/package-lock.json", Class: "lang-pkgs" }],
		});
		const trivy = make(fakeBin("ok", noOsResult));
		expect(await message(trivy.scanImage("0123456789ab"))).toContain(
			"no operating-system packages for alpine 3.24.3",
		);
		const rootfs = make(
			fakeBin(
				"ok",
				JSON.stringify({
					Metadata: { OS: { Family: "debian", Name: "13.2" } },
					Results: [],
				}),
			),
		);
		expect(
			await message(rootfs.scanRootfs("/x/scan-0123456789abcdef")),
		).toContain("no operating-system packages for debian 13.2");
	});

	test("an ActiveState image has no os-pkgs result by design: its language packages make a good scan", async () => {
		// Trivy 0.76.2: `OSType.HasOSPackages()` is false only for activestate, so no os-pkgs result and no warning.
		const activeState = JSON.stringify({
			Metadata: { OS: { Family: "ActiveState", Name: "" } },
			Results: [{ Target: "Python", Class: "lang-pkgs" }],
		});
		const trivy = make(fakeBin("ok", activeState));
		await expect(trivy.scanImage("0123456789ab")).resolves.toMatchObject({
			osPkgsResult: false,
			warnings: [],
		});
		// a warning still counts for it
		writeFileSync(
			join(dir, "stderr.txt"),
			`${warnLines["No OS package is detected"]}\n`,
		);
		expect(await message(trivy.scanImage("0123456789ab"))).toMatch(
			/^The scan of this image says nothing reliable: /,
		);
	});

	test("a remote scan reports the warnings and the result class instead of failing: the caller decides", async () => {
		const noise = [
			"2026-11-22T00:00:00Z\tINFO\tVulnerability scanning is enabled",
			warnLines["This OS version is not on the EOL list"],
			`2026-11-22T00:00:00Z\tWARN\tsomething else`,
			warnLines["Unsupported os"],
		].join("\n");
		writeFileSync(join(dir, "stderr.txt"), `${noise}\n`);
		const trivy = make(fakeBin("ok", alpineReport));
		const r = await trivy.scanRemote("registry.example/app/web:1", DIGEST);
		expect(r.osPkgsResult).toBe(true);
		expect(r.warnings).toEqual([
			warnLines["This OS version is not on the EOL list"],
			warnLines["Unsupported os"],
		]);
	});

	test("the warnings kept are capped in count and length, and only the four messages are kept", async () => {
		const long = `x ${"Unsupported os".padEnd(2000, "y")}`;
		const many = Array.from(
			{ length: 30 },
			() => warnLines["Unsupported os"],
		).join("\n");
		writeFileSync(join(dir, "stderr.txt"), `${long}\n${many}\n`);
		const trivy = make(fakeBin("ok", alpineReport));
		const r = await trivy.scanRemote("registry.example/app/web:1", DIGEST);
		expect(r.warnings).toHaveLength(8);
		expect(r.warnings[0]?.length).toBe(300);
	});

	test("a log without those messages changes nothing", async () => {
		writeFileSync(
			join(dir, "stderr.txt"),
			'2026-11-22T00:00:00Z\tINFO\tDetected OS\tfamily="alpine"\n',
		);
		const trivy = make(fakeBin("ok", alpineReport));
		await expect(trivy.scanImage("0123456789ab")).resolves.toMatchObject({
			warnings: [],
			osPkgsResult: true,
		});
	});

	test.each([
		["--evil"],
		["sha256:zz"],
		[""],
		["abc def"],
		[`sha256:${"a".repeat(65)}`],
	])("an image id %j is refused before anything runs", (id) => {
		const trivy = make(join(dir, "never"));
		expect(() => trivy.scanImage(id)).toThrow(NeoError);
	});

	test.each([
		["--version", DIGEST],
		["-x:latest", DIGEST],
		["Upper/Case", DIGEST],
		["ok/ref", "sha256:short"],
		["ok/ref", "latest"],
		["ok/ref;rm -rf /", DIGEST],
		["ok/ref", `${DIGEST}\n--evil`],
	])(
		"a remote check of %j at %j is refused before anything runs",
		(ref, digest) => {
			const trivy = make(join(dir, "never"));
			expect(() => trivy.scanRemote(ref, digest)).toThrow(NeoError);
		},
	);

	test("a rootfs folder must be an absolute path", () => {
		const trivy = make(join(dir, "never"));
		expect(() => trivy.scanRootfs("relative/dir")).toThrow(NeoError);
		expect(() => trivy.scanRootfs("--x")).toThrow(NeoError);
	});
});

describe("one process at a time", () => {
	test("three scans started together run one after the other", async () => {
		const trivy = make(fakeBin("pause", fixture("trivy-image-alpine.json")));
		await Promise.all([
			trivy.scanImage("0123456789ab"),
			trivy.scanImage("0123456789ac"),
			trivy.scanImage("0123456789ad"),
		]);
		const order = readFileSync(join(dir, "order.log"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => l.split(" ")[0]);
		expect(order).toEqual(["start", "end", "start", "end", "start", "end"]);
	});

	test("a failed scan does not block the next one", async () => {
		const trivy = make(fakeBin("fail"));
		await expect(trivy.scanImage("0123456789ab")).rejects.toThrow();
		writeFileSync(join(dir, "mode"), "ok");
		writeFileSync(join(dir, "report.json"), fixture("trivy-image-alpine.json"));
		await expect(trivy.scanImage("0123456789ab")).resolves.toBeDefined();
	});
});

describe("version", () => {
	test("reads the version and the database date", async () => {
		const trivy = make(fakeBin("ok", fixture("trivy-version.json")));
		const v = await trivy.version();
		expect(v.version).toBe("0.76.2");
		expect(v.dbDate).toBe(Date.parse("2026-11-22T01:10:45.128389923Z"));
		expect(argLines()[0]).toBe(
			"--version --format json --cache-dir /cache/trivy",
		);
	});
});

describe("repositoryOf", () => {
	test.each([
		["nginx", "nginx"],
		["nginx:1.25", "nginx"],
		["library/nginx:1.25@sha256:abc", "library/nginx"],
		["registry.example:5000/app/web", "registry.example:5000/app/web"],
		["registry.example:5000/app/web:1.2", "registry.example:5000/app/web"],
		["ghcr.io/org/app@sha256:abc", "ghcr.io/org/app"],
	])("%s gives %s", (ref, expected) => {
		expect(repositoryOf(ref)).toBe(expected);
	});
});
