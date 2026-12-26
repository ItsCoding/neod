import { randomBytes } from "node:crypto";
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	candidateVerdict,
	highestAfter,
	manifestName,
	NeoError,
	type NeoRunStatusFile,
	type NeoUpdateKeyInfo,
	PROJECT,
	releaseArchOf,
	signatureName,
	tarballName,
} from "@neo/shared";
import { createReleaseFeed, type ReleaseFeed } from "./feed.js";
import { createMockSigner, type MockSigner } from "./mock-signing.js";
import { scanRelease } from "./release.js";
import { releaseCheckMessage, verifyRelease } from "./release-check.js";
import type { RunningRelease } from "./releases.js";
import { parsePublicKey, type ReleaseKey } from "./signature.js";
import { type SignedBuild, signedBuild } from "./signed-fixtures.js";
import { PENDING_FILE, PENDING_MANIFEST, PENDING_SIGNATURE } from "./upload.js";

// The mock host's update path (NEO_HOST=mock with NEO_MOCK_RELEASE_FEED=1): the real feed code reads an in-process "GitHub" that
// offers one build per channel and two older releases (what an update skips), signed with a key made in memory at the start and
// trusted by nothing else; a mock helper does what the root helper does without unpacking or installing anything (it checks the
// signature and the version rules for real, and a pretend install moves the reported running version). Only main.ts loads this
// file, and only on the mock host: nothing on a real host can reach it.

export type MockUpdateFail = "install" | "health" | "signature";

export interface MockUpdateOptions {
	clock: () => number;
	/** The release the server reports as running; a pretend install changes it. */
	running: RunningRelease;
	/** Where the finished upload is (`pending.*`) and where `status.json` goes. */
	dir: string;
	rootDir: string;
	/** Makes one step fail: the installer, the health check after the switch, or the signature of every build. */
	fail?: MockUpdateFail;
	/** How long the pretend install takes (default 3 s). */
	installMs?: number;
	/**
	 * For the e2e specs: a folder that gets the three files of a build signed with the mock key on the `local` channel (what the
	 * owner's machine makes), to try the upload of a build file. They are written once, at start; nothing else reads them.
	 */
	fixturesDir?: string;
	signer?: MockSigner;
}

export interface MockUpdate {
	signer: MockSigner;
	keys: () => Promise<ReleaseKey[]>;
	keyInfo: () => Promise<NeoUpdateKeyInfo[]>;
	highest: () => Promise<string | null>;
	feed: (deps: {
		keys: () => Promise<ReleaseKey[]>;
		channel: () => "release" | "beta" | "nightly";
		running: () => { version: string; migrations: number };
		highest: () => Promise<string | null>;
	}) => ReleaseFeed;
	/** `base` with the three update operations answered by the mock; every other operation goes to `base`. */
	helper: (base: HelperClient) => HelperClient;
	/** Versions on offer, for the specs and the docs. */
	versions: {
		release: string;
		beta: string;
		nightly: string;
		/** The build written to `fixturesDir`. */
		local: string;
	};
}

const REPO_DOWNLOADS = `https://github.com/${PROJECT.repo}/releases/download`;
const LIST_URL = `https://api.github.com/repos/${PROJECT.repo}/releases?per_page=30`;

/** One bit of the signature changed: the base64 line is decoded, its last byte flipped and encoded again. */
function flipSignature(text: string): string {
	const lines = text.split("\n");
	const raw = Buffer.from(lines[1] ?? "", "base64");
	raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0x01;
	lines[1] = raw.toString("base64");
	return lines.join("\n");
}

export function createMockUpdate(o: MockUpdateOptions): MockUpdate {
	const signer = o.signer ?? createMockSigner();
	const arch = releaseArchOf(process.arch) ?? "amd64";
	const versions = {
		release: "1.0.0",
		beta: "1.1.0-beta.1",
		nightly: "1.1.0-nightly.202701011000.g1234567",
		local: "1.0.1-local.20270112100411.gabcdef1",
	};
	const migrations = o.running.migrations + 1;
	const offered = [versions.release, versions.beta, versions.nightly].map(
		(version) => ({
			version,
			security: false,
			published: "2027-01-12T10:04:11Z",
			notes: `## What changed\n- A pretend note for ${version}\n- A link shows as text: [the log](https://example.com/log)`,
		}),
	);
	// two releases between the running version and the newest one: what an update skips and still brings along
	const older = [
		{
			version: "0.9.0",
			security: false,
			published: "2027-01-05T09:30:00Z",
			notes:
				"## What changed\n- A pretend note for 0.9.0. The file list remembers how it is sorted. Folders open where you left them.\n- Backups say how long they took\n- A link shows as text: [the log](https://example.com/log)",
		},
		{
			version: "0.8.0",
			security: true,
			published: "2026-12-18T16:00:00Z",
			notes:
				"## What changed\n- A pretend note for 0.8.0. Terminals keep their title after a reload.\n- The machines page loads faster",
		},
	];
	const builds: (SignedBuild & { published: string })[] = [
		...offered,
		...older,
	].map(({ version, security, published, notes }) => {
		const built = signedBuild(signer, {
			version,
			arch,
			migrations,
			security,
			published,
			notes,
		});
		return o.fail === "signature"
			? { ...built, published, signature: flipSignature(built.signature) }
			: { ...built, published };
	});
	if (o.fixturesDir !== undefined) {
		const local = signedBuild(signer, {
			version: versions.local,
			arch,
			migrations,
		});
		mkdirSync(o.fixturesDir, { recursive: true, mode: 0o700 });
		writeFileSync(
			join(o.fixturesDir, tarballName(local.version, arch)),
			local.tarball,
		);
		writeFileSync(
			join(o.fixturesDir, manifestName(local.version, arch)),
			local.manifest,
		);
		writeFileSync(
			join(o.fixturesDir, signatureName(local.version, arch)),
			local.signature,
		);
	}
	let highest: string | null = null;
	const key = parsePublicKey(signer.pubText, "mock", "any");
	const keys = async () => [key];
	let staged: {
		version: string;
		migrations: number;
		channel: string;
		keyId: string;
	} | null = null;

	// ---- the pretend GitHub ----
	const files = new Map<string, Buffer | string>();
	const entries = builds.map((b) => {
		const tag = `v${b.version}`;
		const names = [
			tarballName(b.version, arch),
			manifestName(b.version, arch),
			signatureName(b.version, arch),
		];
		files.set(`${REPO_DOWNLOADS}/${tag}/${names[0]}`, b.tarball);
		files.set(`${REPO_DOWNLOADS}/${tag}/${names[1]}`, b.manifest);
		files.set(`${REPO_DOWNLOADS}/${tag}/${names[2]}`, b.signature);
		return {
			tag_name: tag,
			draft: false,
			prerelease: b.version.includes("-"),
			published_at: b.published,
			assets: names.map((name) => ({
				name,
				browser_download_url: `${REPO_DOWNLOADS}/${tag}/${name}`,
			})),
		};
	});
	const mockFetch = (async (input: string | URL | Request) => {
		const url = String(input);
		if (url === LIST_URL)
			return new Response(JSON.stringify(entries), { status: 200 });
		const body = files.get(url);
		if (body === undefined) return new Response("not found", { status: 404 });
		return new Response(
			typeof body === "string" ? body : new Uint8Array(body),
			{
				status: 200,
			},
		);
	}) as typeof fetch;

	// ---- the pretend root helper ----
	async function stage() {
		let manifestBytes: Buffer;
		let signature: string;
		try {
			manifestBytes = await readFile(join(o.dir, PENDING_MANIFEST));
			signature = await readFile(join(o.dir, PENDING_SIGNATURE), "utf8");
		} catch {
			throw new NeoError("CONFLICT", "There is no release waiting");
		}
		let verified: ReturnType<typeof verifyRelease>;
		try {
			verified = verifyRelease(manifestBytes, signature, await keys());
		} catch (error) {
			const message = releaseCheckMessage(error);
			if (message !== null) throw new NeoError("INVALID", message);
			throw error;
		}
		const { manifest } = verified;
		const verdict = candidateVerdict({
			running: o.running.version,
			runningMigrations: o.running.migrations,
			highest,
			candidate: manifest.version,
			minFrom: manifest.minFrom,
			migrations: manifest.migrations,
		});
		if (verdict !== "ok")
			throw new NeoError(
				"CONFLICT",
				"This build cannot be installed over the release that is running",
			);
		const scan = await scanRelease(createReadStream(join(o.dir, PENDING_FILE)));
		if (
			scan.version !== manifest.version ||
			scan.migrations !== manifest.migrations
		)
			throw new NeoError(
				"INVALID",
				"What is inside the file is not what its manifest says",
			);
		staged = {
			version: manifest.version,
			migrations: manifest.migrations,
			channel: manifest.channel,
			keyId: verified.key.id,
		};
		return { ...scan, channel: manifest.channel, keyId: verified.key.id };
	}

	async function writeStatus(status: NeoRunStatusFile) {
		await mkdir(o.rootDir, { recursive: true });
		await writeFile(join(o.rootDir, "status.json"), JSON.stringify(status));
	}

	async function apply() {
		const chosen = staged;
		if (!chosen) throw new NeoError("CONFLICT", "Nothing is staged");
		const runId = randomBytes(8).toString("hex");
		const base = {
			runId,
			kind: "update" as const,
			version: chosen.version,
			from: o.running.version,
			fromMigrations: o.running.migrations,
			toMigrations: chosen.migrations,
			channel: chosen.channel as "release",
			keyId: chosen.keyId,
		};
		await writeStatus({
			...base,
			state: "running",
			exitCode: null,
			message: null,
			at: o.clock(),
		});
		const timer = setTimeout(() => {
			const done = async () => {
				if (o.fail === "install") {
					await writeStatus({
						...base,
						state: "failed",
						exitCode: 1,
						message: "The installer stopped (mock)",
						at: o.clock(),
					});
				} else if (o.fail === "health") {
					await writeStatus({
						...base,
						state: "rolled-back",
						exitCode: 1,
						message: null,
						reason:
							"The new release did not answer its health check; the previous one was put back (mock)",
						at: o.clock(),
					});
				} else {
					// the pretend install: from now on this server says it runs the new release
					highest = highestAfter(highest, chosen.version);
					o.running.version = chosen.version;
					o.running.migrations = chosen.migrations;
					await writeStatus({
						...base,
						state: "succeeded",
						exitCode: 0,
						message: null,
						at: o.clock(),
					});
				}
				staged = null;
			};
			void done();
		}, o.installMs ?? 3000);
		timer.unref();
		return { runId };
	}

	return {
		signer,
		keys,
		keyInfo: async () => [
			{ id: key.id, name: "mock", scope: "any", where: "host" },
		],
		highest: async () => highest,
		feed: (deps) =>
			createReleaseFeed({
				fetch: mockFetch,
				keys: deps.keys,
				channel: deps.channel,
				running: deps.running,
				highest: deps.highest,
				hostArch: arch,
				clock: o.clock,
			}),
		helper: (base) => ({
			available: () => base.available(),
			call: (async (op: string, args: unknown, opts: unknown) => {
				if (op === "neo.update.stage") return stage();
				if (op === "neo.update.apply") return apply();
				if (op === "neo.update.kept") return [];
				if (op === "neo.update.rollback")
					throw new NeoError(
						"UNAVAILABLE",
						"A rollback is not possible on the mock host",
					);
				return (
					base.call as (a: string, b: unknown, c: unknown) => Promise<unknown>
				)(op, args, opts);
			}) as HelperClient["call"],
		}),
		versions,
	};
}
