import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

// Line checks over .github/workflows/{release,nightly,build-release}.yml and .github/actions/sign-release (no YAML dependency).
// The workflows are never run by a test (only the shell of the step "The notes" is): the owner's dry run after the merge is the
// first real run (docs/releasing.md).
const REPO = join(import.meta.dirname, "..", "..");
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

const FILES = {
	release: ".github/workflows/release.yml",
	nightly: ".github/workflows/nightly.yml",
	build: ".github/workflows/build-release.yml",
	action: ".github/actions/sign-release/action.yml",
	ci: ".github/workflows/ci.yml",
} as const;
const text = Object.fromEntries(
	Object.entries(FILES).map(([k, p]) => [k, read(p)]),
) as Record<keyof typeof FILES, string>;
const lines = (name: keyof typeof FILES): string[] => text[name].split("\n");
const code = (name: keyof typeof FILES): string[] =>
	lines(name).filter((l) => !l.trimStart().startsWith("#"));
const WORKFLOWS = ["release", "nightly", "build"] as const;

/** The lines of one job (`  <name>:` under `jobs:`), up to the next job. */
function job(name: keyof typeof FILES, id: string): string[] {
	const all = lines(name);
	const start = all.indexOf(`  ${id}:`);
	expect(start, `${name} has a job ${id}`).toBeGreaterThan(-1);
	let end = all.length;
	for (let i = start + 1; i < all.length; i++) {
		if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(all[i] ?? "")) {
			end = i;
			break;
		}
	}
	return all.slice(start, end);
}

/** The shell lines of every `run:` block (and the one-line forms). */
function runLines(name: keyof typeof FILES): string[] {
	const all = lines(name);
	const out: string[] = [];
	for (let i = 0; i < all.length; i++) {
		const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(all[i] ?? "");
		if (!m) continue;
		const indent = (m[1] ?? "").length;
		if (m[2] && m[2] !== "|" && m[2] !== ">") out.push(m[2]);
		for (let j = i + 1; j < all.length; j++) {
			const l = all[j] ?? "";
			if (l.trim() !== "" && l.length - l.trimStart().length <= indent) break;
			out.push(l);
		}
	}
	return out;
}

describe("triggers and permissions", () => {
	test("no pull_request or pull_request_target anywhere in the release workflows or the action", () => {
		for (const name of [...WORKFLOWS, "action"] as const) {
			expect(code(name).join(" "), name).not.toMatch(/pull_request/);
		}
	});

	test("every workflow starts with permissions: {} at the top", () => {
		for (const name of WORKFLOWS) {
			expect(code(name), name).toContain("permissions: {}");
		}
	});

	test("release.yml: tags v* and a manual dry run", () => {
		const l = code("release");
		expect(l).toContain('    tags: ["v*"]');
		expect(l).toContain("  workflow_dispatch:");
		expect(l.some((x) => /^\s*schedule:/.test(x))).toBe(false);
	});

	test("nightly.yml: started by hand only, no schedule", () => {
		const l = code("nightly");
		expect(l).toContain("  workflow_dispatch:");
		expect(l.some((x) => /^\s*schedule:|cron:/.test(x))).toBe(false);
	});

	test("build-release.yml is a reusable workflow with read-only contents and no secrets", () => {
		expect(code("build")).toContain("  workflow_call:");
		expect(text.build).not.toMatch(/secrets\./);
		expect(text.build).not.toMatch(/contents: write|id-token|attestations/);
		expect(text.build).toContain("contents: read");
	});

	test("every job that is not a publish job or the cleanup is read-only", () => {
		for (const [name, id] of [
			["release", "check"],
			["release", "build"],
			["nightly", "check"],
			["nightly", "build"],
		] as const) {
			const j = job(name, id).join("\n");
			expect(j, `${name}/${id}`).not.toMatch(/: write/);
			expect(j, `${name}/${id}`).not.toMatch(/environment:/);
		}
	});
});

describe("actions", () => {
	test("every uses: is a local path or pinned to a full commit SHA", () => {
		for (const name of [...WORKFLOWS, "action"] as const) {
			const uses = code(name)
				.map((l) => /^\s*(?:- )?uses:\s*(\S+)/.exec(l)?.[1])
				.filter((u): u is string => u !== undefined);
			expect(uses.length, name).toBeGreaterThan(0);
			for (const u of uses) {
				expect(
					u.startsWith("./") ||
						/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/.test(u),
					`${name}: ${u}`,
				).toBe(true);
			}
		}
	});

	test("only GitHub's own actions and the ones ci.yml already uses", () => {
		const allowed =
			/^(\.\/|actions\/(checkout|setup-node|upload-artifact|download-artifact|attest-build-provenance)@|pnpm\/action-setup@)/;
		for (const name of [...WORKFLOWS, "action"] as const) {
			for (const l of code(name)) {
				const u = /^\s*(?:- )?uses:\s*(\S+)/.exec(l)?.[1];
				if (u) expect(allowed.test(u), `${name}: ${u}`).toBe(true);
			}
		}
	});

	test("the pins of checkout and setup-node are those of ci.yml", () => {
		const pin = (s: string, action: string) =>
			new RegExp(`${action}@([0-9a-f]{40})`).exec(s)?.[1];
		for (const action of ["actions/checkout", "actions/setup-node"]) {
			const expected = pin(
				text.ci + read(".github/actions/setup/action.yml"),
				action,
			);
			expect(expected).toBeDefined();
			for (const name of ["release", "nightly", "build"] as const) {
				const used = code(name)
					.map((l) => pin(l, action))
					.filter(Boolean);
				for (const sha of used) expect(sha, `${name} ${action}`).toBe(expected);
			}
		}
	});
});

describe("expressions never reach a shell", () => {
	test("no workflow expression inside a run: block", () => {
		for (const name of [...WORKFLOWS, "action"] as const) {
			for (const l of runLines(name))
				expect(l, `${name}: ${l}`).not.toContain("${{");
		}
	});
});

describe("publish jobs", () => {
	test("release.yml: environment release, only for a pushed tag, no pnpm, no build", () => {
		const j = job("release", "publish").join("\n");
		expect(j).toContain("environment: release");
		expect(j).toContain(
			"if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
		);
		expect(j).not.toMatch(/pnpm/);
		expect(j).not.toContain("./.github/actions/setup");
		expect(j).not.toContain("build.sh");
	});

	test("nightly.yml: environment nightly, no pnpm, no build, nothing without the secrets", () => {
		const j = job("nightly", "publish").join("\n");
		expect(j).toContain("environment: nightly");
		expect(j).not.toMatch(/pnpm/);
		expect(j).not.toContain("./.github/actions/setup");
		expect(j).not.toContain("build.sh");
		// the secrets test is the first step and every later step depends on it
		expect(j).toContain("secrets.MINISIGN_NIGHTLY_SECRET_KEY != ''");
		expect(j).toContain("secrets.MINISIGN_NIGHTLY_PASSWORD != ''");
		const steps = j.split(/\n {6}- /).slice(1);
		expect(steps.length).toBeGreaterThan(3);
		for (const step of steps.slice(1)) {
			expect(step, step.split("\n")[0]).toContain(
				"if: steps.keys.outputs.have == 'true'",
			);
		}
	});

	test("the sign-release action holds no pnpm and the publish jobs never set the workspace up", () => {
		expect(code("action").join(" ")).not.toMatch(/pnpm/);
	});

	test("the secrets of one workflow never appear in the other", () => {
		expect(text.release).not.toMatch(/MINISIGN_NIGHTLY/);
		expect(text.nightly).not.toMatch(/MINISIGN_SECRET_KEY|MINISIGN_PASSWORD/);
		expect(text.build).not.toMatch(/MINISIGN/);
		for (const name of ["release", "nightly"] as const) {
			const secrets = code(name).filter((l) => l.includes("secrets."));
			expect(secrets.length, name).toBeGreaterThan(0);
		}
		// the release key only in the publish job of release.yml
		const releaseSecretLines = code("release").filter((l) =>
			l.includes("secrets."),
		);
		const publish = job("release", "publish").join("\n");
		for (const l of releaseSecretLines) expect(publish).toContain(l);
	});

	test("the right channels and keys for each key", () => {
		expect(job("release", "publish").join("\n")).toContain(
			"channels: release beta",
		);
		expect(job("release", "publish").join("\n")).toContain(
			"public-key: install/update/keys/release-1.pub",
		);
		expect(job("nightly", "publish").join("\n")).toContain("channels: nightly");
		expect(job("nightly", "publish").join("\n")).toContain(
			"public-key: install/update/keys/nightly/nightly-1.pub",
		);
		for (const key of [
			"install/update/keys/release-1.pub",
			"install/update/keys/nightly/nightly-1.pub",
		]) {
			expect(existsSync(join(REPO, key)), key).toBe(true);
		}
	});

	test("the dry run builds and never publishes: the check job is the only one that handles workflow_dispatch", () => {
		expect(job("release", "publish").join("\n")).toContain(
			"github.event_name == 'push'",
		);
		expect(text.release).toContain(
			"require_notes: ${{ github.event_name == 'push' }}",
		);
	});
});

describe("signing", () => {
	test("minisign 2.0.1 from the release tarball, checked by its pinned SHA-256, never from apt", () => {
		expect(text.action).toContain(
			"https://github.com/jedisct1/minisign/releases/download/2.0.1/minisign-2.0.1-linux.tar.gz",
		);
		expect(text.action).toMatch(
			/echo "a6e6f0eb5affcd13b730fcd04acc0537c9260ef03eee0b510af2c35255c4273d {2}minisign-2\.0\.1-linux\.tar\.gz" \| sha256sum -c -/,
		);
		for (const name of [...WORKFLOWS, "action"] as const) {
			expect(text[name], name).not.toMatch(/apt(-get)? +install[^\n]*minisign/);
			expect(text[name], name).not.toMatch(/brew install/);
		}
	});

	test("the key is written with umask 077 and removed by a step that always runs", () => {
		const action = lines("action");
		const write = action.findIndex((l) =>
			l.includes("name: Write the signing key"),
		);
		expect(write).toBeGreaterThan(-1);
		expect(action.slice(write, write + 14).join("\n")).toContain("umask 077");
		const remove = action.findIndex((l) =>
			l.includes("name: Remove the signing key"),
		);
		expect(remove).toBeGreaterThan(write);
		const block = action.slice(remove, remove + 6).join("\n");
		expect(block).toContain("if: always()");
		expect(block).toContain('rm -f "$RUNNER_TEMP/signing.key"');
	});

	test("the password comes in through stdin from the printf builtin and nowhere else", () => {
		const uses = code("action").filter((l) => l.includes("MINISIGN_PASSWORD"));
		expect(uses.length).toBe(2); // the env: line and the printf
		expect(
			uses.some((l) =>
				l.includes('printf \'%s\\n\' "$MINISIGN_PASSWORD" | "$MINISIGN" -S '),
			),
		).toBe(true);
		expect(text.action).not.toMatch(/--password|-P \S|echo[^\n]*PASSWORD/);
	});

	test("the signature is written as .minisig2 with the trusted comment of the manifest", () => {
		expect(text.action).toContain('-x "$manifest.minisig2" -t "$comment"');
		expect(text.action).toContain("release-tools.mts comment --manifest");
		for (const name of [...WORKFLOWS, "action"] as const) {
			expect(text[name], name).not.toMatch(/\.minisig(?!2)/);
		}
		expect(text.release).toContain('"$prefix.manifest.json.minisig2"');
		expect(text.nightly).toContain('"$prefix.manifest.json.minisig2"');
	});

	test("minisign -V and neod's verifier both run before the provenance and before any release is created", () => {
		const a = code("action").join("\n");
		const sign = a.indexOf('-S -s "$RUNNER_TEMP/signing.key"');
		const check = a.indexOf('"$MINISIGN" -V -p "$PUBLIC_KEY"');
		const verifier = a.indexOf(
			"node scripts/verify-release.mts --keys install/update/keys",
		);
		const attest = a.indexOf("actions/attest-build-provenance");
		expect(sign).toBeGreaterThan(-1);
		expect(check).toBeGreaterThan(sign);
		expect(verifier).toBeGreaterThan(check);
		expect(attest).toBeGreaterThan(verifier);
		for (const name of ["release", "nightly"] as const) {
			const j = job(name, "publish").join("\n");
			const used = j.indexOf("./.github/actions/sign-release");
			const create = j.indexOf("gh release create");
			expect(used, name).toBeGreaterThan(-1);
			expect(create, name).toBeGreaterThan(used);
			expect(
				j.indexOf("gh release create", create + 1),
				"one release per job",
			).toBe(-1);
		}
	});

	test("a manifest of a channel the key may not sign is refused before signing", () => {
		const a = code("action").join("\n");
		expect(
			a.indexOf("This key may not sign a build of the channel"),
		).toBeGreaterThan(-1);
		expect(
			a.indexOf("This key may not sign a build of the channel"),
		).toBeLessThan(a.indexOf("-S -s"));
	});

	test("the manifest's version and channel are those the check job found, before signing (M6 minor m1)", () => {
		const a = code("action").join("\n");
		const sign = a.indexOf("-S -s");
		for (const sentence of [
			"The manifest is for another version than the one the tag names.",
			"The manifest is for another channel than the one the tag names.",
		]) {
			expect(a.indexOf(sentence), sentence).toBeGreaterThan(-1);
			expect(a.indexOf(sentence), sentence).toBeLessThan(sign);
		}
		// both callers hand the action the channel their own check found, never a constant of the other workflow
		expect(code("release").join("\n")).toContain(
			"channel: ${{ needs.check.outputs.channel }}",
		);
		expect(code("nightly").join("\n")).toContain("channel: nightly");
	});

	test("the release is created at the tagged commit (M6 minor m2)", () => {
		const r = code("release").join("\n");
		expect(r).toContain('--verify-tag --target "$SHA"');
		expect(r).toContain("SHA: ${{ github.sha }}");
	});

	test("the build is re-checked against its manifest first", () => {
		const a = code("action").join("\n");
		expect(a).toContain("sha256sum");
		expect(a.indexOf("The tarball does not match the SHA-256")).toBeLessThan(
			a.indexOf("-S -s"),
		);
	});
});

describe("nightly retention", () => {
	test("the only delete is in the cleanup job, keeps 7 and takes its list from nightly-cleanup", () => {
		const deletes = code("nightly").filter((l) =>
			l.includes("gh release delete"),
		);
		expect(deletes).toEqual([
			'            gh release delete "$tag" --cleanup-tag --yes',
		]);
		expect(code("release").some((l) => l.includes("gh release delete"))).toBe(
			false,
		);
		const cleanup = job("nightly", "cleanup").join("\n");
		expect(cleanup).toContain("nightly-cleanup --keep 7");
		expect(cleanup).toContain("needs: publish");
		expect(cleanup).not.toContain("environment:");
		expect(cleanup).not.toContain("secrets.");
		expect(cleanup).not.toContain("sign-release");
	});
});

describe("the build", () => {
	test("strict, without cache, with the clean-Debian check, the manifest, the schema check and the key guard", () => {
		const b = text.build;
		expect(b).toContain('NEO_RELEASE_STRICT: "1"');
		expect(b).toContain('NEO_RELEASE_NO_CACHE: "1"');
		expect(b).toContain("NEO_RELEASE_VERSION: ${{ inputs.version }}");
		expect(b).toContain("verify-tarball.sh --fresh");
		expect(b).toContain("install/release/manifest.mjs");
		expect(b).toContain("scripts/check-release-manifest.mjs");
		expect(b).toContain("install/release/check-shipped-keys.mts");
		expect(b).toContain("actions/upload-artifact@");
		expect(b).toContain("NEO_DEV_TARGET_MIN_FREE_GB");
		// the disk is freed before anything is installed
		expect(b.indexOf("Free disk space")).toBeLessThan(
			b.indexOf("actions/checkout@"),
		);
	});
});

describe("which notes a build takes", () => {
	/** The shell of a step of build-release.yml, as the workflow holds it. */
	function step(name: string): string {
		const all = lines("build");
		const start = all.indexOf(`      - name: ${name}`);
		const run = all.indexOf("        run: |", start);
		expect(start).toBeGreaterThan(-1);
		expect(run).toBeGreaterThan(start);
		const script: string[] = [];
		for (const line of all.slice(run + 1)) {
			if (line.trim() !== "" && !line.startsWith("          ")) break;
			script.push(line.slice(10));
		}
		return script.join("\n");
	}

	/**
	 * Runs the step "The notes" in a folder that holds `files` under docs/releases (a list of names, or names with their
	 * text); git is a stub with one commit subject. With `manifest` the step "Write the manifest" runs after it.
	 */
	function notes(
		version: string,
		channel: "release" | "beta" | "nightly",
		files: string[] | Record<string, string>,
		requireNotes = true,
		manifest = false,
	) {
		const dir = mkdtempSync(join(tmpdir(), "neo-notes-step-"));
		try {
			mkdirSync(join(dir, "docs", "releases"), { recursive: true });
			const held = Array.isArray(files)
				? Object.fromEntries(files.map((name) => [name, `${name}\n`]))
				: files;
			for (const [name, content] of Object.entries(held))
				writeFileSync(join(dir, "docs", "releases", name), content);
			mkdirSync(join(dir, "bin"));
			writeFileSync(
				join(dir, "bin", "git"),
				"#!/bin/sh\necho '- a commit subject'\n",
				{ mode: 0o755 },
			);
			const output = join(dir, "output");
			writeFileSync(output, "");
			const env = {
				PATH: `${join(dir, "bin")}:${process.env.PATH}`,
				VERSION: version,
				CHANNEL: channel,
				REQUIRE_NOTES: String(requireNotes),
				SINCE: "",
				GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
				GITHUB_OUTPUT: output,
				RUNNER_TEMP: dir,
			};
			const run = (name: string, more = {}) =>
				spawnSync("bash", ["-c", step(name)], {
					cwd: dir,
					encoding: "utf8",
					env: { ...env, ...more },
				});
			const r = run("The notes");
			const out = Object.fromEntries(
				readFileSync(output, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => l.split("=", 2) as [string, string]),
			);
			const file = out.file ?? "";
			const result = {
				status: r.status,
				log: `${r.stdout}${r.stderr}`,
				flag: out.flag,
				base: out.base,
				text: file
					? readFileSync(file.startsWith("/") ? file : join(dir, file), "utf8")
					: "",
				written: undefined as
					| { security: boolean; minFrom: string; notes: string }
					| undefined,
			};
			if (!manifest) return result;
			symlinkSync(join(REPO, "install"), join(dir, "install"));
			const meta = join(dir, "apps", "server", "drizzle", "meta");
			mkdirSync(meta, { recursive: true });
			writeFileSync(join(meta, "_journal.json"), '{"entries":[{}]}');
			mkdirSync(join(dir, "dist-release"));
			writeFileSync(
				join(dir, "dist-release", `neo-${version}-linux-amd64.tar.gz`),
				gzipSync(Buffer.alloc(2048, 3)),
			);
			const made = run("Write the manifest", {
				NOTES_FLAG: out.flag,
				NOTES_FILE: out.file,
				NOTES_BASE: out.base ?? "",
			});
			expect(made.status, made.stderr).toBe(0);
			result.log += `${made.stdout}${made.stderr}`;
			result.written = JSON.parse(
				readFileSync(
					join(dir, "dist-release", `neo-${version}-linux-amd64.manifest.json`),
					"utf8",
				),
			);
			return result;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const BETA = "0.1.0-beta.10";

	test("a beta takes the file of its full version before that of its X.Y.Z, without a warning", () => {
		const r = notes(BETA, "beta", [`${BETA}.md`, "0.1.0.md"]);
		expect(r).toMatchObject({
			status: 0,
			flag: "--notes",
			text: `${BETA}.md\n`,
		});
		expect(r.log).not.toContain("::warning::");
	});

	test("a beta without its own file takes that of its X.Y.Z and warns with the missing path", () => {
		const r = notes(BETA, "beta", ["0.1.0.md", "0.1.0-beta.1.md"]);
		expect(r).toMatchObject({ status: 0, flag: "--notes", text: "0.1.0.md\n" });
		expect(r.log).toMatch(
			/^::warning::.*docs\/releases\/0\.1\.0-beta\.10\.md/m,
		);
	});

	test("a beta without any file gets the generated line and the warning", () => {
		const r = notes(BETA, "beta", []);
		expect(r).toMatchObject({
			status: 0,
			flag: "--notes-text",
			text: "Pre-release of 0.1.0 from 0123456789abcdef0123456789abcdef01234567.\n",
		});
		expect(r.log).toContain(`::warning::`);
	});

	/** A notes file with a front matter of `keys`. */
	const fronted = (keys: string, body: string) =>
		`---\n${keys}\n---\n\n${body}\n`;
	const BASE = fronted("security: true\nminFrom: 0.0.9", "of 0.1.0");

	test("the workflow hands the base file to the manifest", () => {
		expect(text.build).toContain("NOTES_BASE: ${{ steps.notes.outputs.base }}");
	});

	test("a beta with only its own file takes the front matter from it, and the defaults", () => {
		const r = notes(
			BETA,
			"beta",
			{ [`${BETA}.md`]: fronted("minFrom: 0.0.8", "of beta 10") },
			true,
			true,
		);
		expect(r.base).toBeUndefined();
		expect(r.written).toMatchObject({
			security: false,
			minFrom: "0.0.8",
			notes: "of beta 10\n",
		});
		expect(r.log).toContain("security: false, the default");
		expect(r.log).toContain(`minFrom: 0.0.8, from docs/releases/${BETA}.md`);
	});

	test("a beta with only the file of its X.Y.Z takes all of it", () => {
		const r = notes(BETA, "beta", { "0.1.0.md": BASE }, true, true);
		expect(r.written).toMatchObject({
			security: true,
			minFrom: "0.0.9",
			notes: "of 0.1.0\n",
		});
		expect(r.log).toContain("security: true, from docs/releases/0.1.0.md");
		expect(r.log).toContain("minFrom: 0.0.9, from docs/releases/0.1.0.md");
	});

	test("a key the beta's own front matter does not hold comes from the file of its X.Y.Z", () => {
		const r = notes(
			BETA,
			"beta",
			{ [`${BETA}.md`]: "of beta 10\n", "0.1.0.md": BASE },
			true,
			true,
		);
		expect(r.written).toMatchObject({
			security: true,
			minFrom: "0.0.9",
			notes: "of beta 10\n",
		});
		expect(r.log).toContain("security: true, from docs/releases/0.1.0.md");
		expect(r.log).toContain("minFrom: 0.0.9, from docs/releases/0.1.0.md");
	});

	test("what the beta's own front matter holds goes before the file of its X.Y.Z", () => {
		const r = notes(
			BETA,
			"beta",
			{
				[`${BETA}.md`]: fronted("security: false", "of beta 10"),
				"0.1.0.md": BASE,
			},
			true,
			true,
		);
		expect(r.written).toMatchObject({ security: false, minFrom: "0.0.9" });
		expect(r.log).toContain(`security: false, from docs/releases/${BETA}.md`);
		expect(r.log).toContain("minFrom: 0.0.9, from docs/releases/0.1.0.md");
	});

	test("a nightly takes neither file", () => {
		const version = "0.1.1-nightly.202701011000.g1234567";
		const r = notes(version, "nightly", [`${version}.md`, "0.1.1.md"], false);
		expect(r).toMatchObject({ status: 0, flag: "--notes-text" });
		expect(r.text).toContain("Nightly build of main at 0123456.");
		expect(r.text).toContain("- a commit subject");
		expect(r.log).not.toContain("::warning::");
	});

	test("a release takes only its own file, and fails without it when notes are required", () => {
		expect(
			notes("0.1.0", "release", ["0.1.0.md", "0.1.0-beta.10.md"]),
		).toMatchObject({ status: 0, flag: "--notes", text: "0.1.0.md\n" });
		const missing = notes("0.1.0", "release", ["0.1.0-beta.10.md"]);
		expect(missing.status).toBe(1);
		expect(missing.log).toContain("A release needs docs/releases/0.1.0.md.");
		// the dry run
		expect(notes("0.1.0", "release", [], false)).toMatchObject({
			status: 0,
			flag: "--notes-text",
		});
	});

	test("the GitHub release is made from the notes of the signed manifest", () => {
		for (const name of ["release", "nightly"] as const) {
			expect(text[name]).toContain(
				'node scripts/release-tools.mts field --manifest "$prefix.manifest.json" --field notes > ',
			);
			expect(text[name]).toContain('--notes-file "$RUNNER_TEMP/notes.');
			expect(text[name]).not.toContain("docs/releases/$core");
		}
	});
});

describe("check-release-manifest.mjs", () => {
	function manifestFor(version: string): {
		dir: string;
		manifest: string;
		tarball: string;
	} {
		const dir = mkdtempSync(join(tmpdir(), "neo-check-manifest-"));
		const tarball = join(dir, `neo-${version}-linux-amd64.tar.gz`);
		writeFileSync(tarball, gzipSync(Buffer.alloc(2048, 3)));
		const journal = join(dir, "j.json");
		writeFileSync(journal, JSON.stringify({ entries: [{}, {}] }));
		const notes = join(dir, "notes.txt");
		writeFileSync(notes, "notes\n");
		const out = join(dir, "out");
		mkdirSync(out);
		const r = spawnSync(
			process.execPath,
			[
				join(REPO, "install", "release", "manifest.mjs"),
				"--channel",
				"beta",
				"--version",
				version,
				"--commit",
				"0123456789abcdef0123456789abcdef01234567",
				"--published",
				"2026-12-20T03:00:00Z",
				"--journal",
				journal,
				"--out-dir",
				dir,
				"--notes-text",
				notes,
				tarball,
			],
			{ encoding: "utf8" },
		);
		expect(r.status, r.stderr).toBe(0);
		return {
			dir,
			manifest: join(dir, `neo-${version}-linux-amd64.manifest.json`),
			tarball,
		};
	}
	const check = (manifest: string) =>
		spawnSync(
			process.execPath,
			[join(REPO, "scripts", "check-release-manifest.mjs"), manifest],
			{ encoding: "utf8" },
		);

	test("accepts a manifest of its tarball and refuses a changed tarball or manifest", () => {
		const made = manifestFor("1.0.0-beta.1");
		try {
			const ok = check(made.manifest);
			expect(ok.status, ok.stderr).toBe(0);
			expect(ok.stdout).toContain("ok beta 1.0.0-beta.1 amd64");
			writeFileSync(made.tarball, gzipSync(Buffer.alloc(2048, 4)));
			expect(check(made.manifest).status).toBe(1);
			const manifest = readFileSync(made.manifest, "utf8");
			writeFileSync(
				made.manifest,
				manifest.replace('"v": 1', '"v": 1,\n  "extra": true'),
			);
			expect(check(made.manifest).status).toBe(1);
		} finally {
			rmSync(made.dir, { recursive: true, force: true });
		}
	});
});
