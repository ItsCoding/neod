import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DockerDriver, RunOnceSpec } from "@neo/host";
import { runOnceHostFlags } from "@neo/host";
import { MOVE_MODES, playMove } from "../../storage/move-mock.js";
import { ICLOUD_LABEL } from "./jobs.js";
import { accountDigest } from "./paths.js";

// The mock host has no Docker and no Apple: this plays the worker, so that the panel and the e2e spec can walk through the
// whole flow. It speaks the protocol of `apps/server/icloud` over the same mounted folders.
//
// Passwords with a meaning: `wrong-password`, `web-access-off`, `no-network`, `one-bad-item`, `leaky` (says the owner's details in every way), `chatty` and `chatty-error` (hundreds of lines, then a crash or an error), `many-skipped` (5000 odd items), `slow-copy` (stops half way
// through the photos and waits for a Stop), `big-summary` (a large library in the summary of what was saved). The code `000000` is wrong.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function play(spec: RunOnceSpec): Promise<number> {
	const source = (target: string) =>
		spec.mounts.find((m) => m.target === target)?.source;
	const job = source("/job") as string;
	const archive = source("/archive");
	// an account with a folder for Drive and one for Photos: each is mounted by itself
	const driveRoot = source("/drive");
	const photosRoot = source("/photos");
	const input = JSON.parse(readFileSync(join(job, "input.json"), "utf8"));
	rmSync(join(job, "input.json"));
	// moving a folder (iCloud's Move..., the move tool): no Apple, no network, only the mounted folders
	if (MOVE_MODES.includes(input.mode)) return playMove(spec, input);
	const say = (event: string, fields: Record<string, unknown> = {}) =>
		spec.onLine(JSON.stringify({ event, ...fields }));
	const fail = (code: string) => {
		say("error", { code, detail: "mock" });
		return 1;
	};

	if (input.mode === "immich" || input.mode === "immich-test") {
		say("stage", { name: "immich" });
		if (input.mode === "immich") say("immich-done", { pending: 0 });
		say("done");
		return 0;
	}
	say("stage", { name: "signin" });
	if (input.password === "wrong-password") return fail("invalid_credentials");
	if (input.password === "chatty") {
		// a crash after hundreds of lines of noise: the closing traceback is what the owner needs
		for (let i = 0; i < 400; i += 1) spec.onLine(`noise ${i}`);
		spec.onLine("\u0000");
		spec.onLine("Traceback: the closing line");
		return 1;
	}
	if (input.password === "chatty-error") {
		// noise, a stage, more noise, the traceback, then the error: the log keeps that order
		for (let i = 0; i < 300; i += 1) spec.onLine(`noise ${i}`);
		say("stage", { name: "counting" });
		for (let i = 0; i < 50; i += 1) spec.onLine(`more ${i}`);
		spec.onLine("Traceback: the closing line");
		return fail("internal");
	}
	if (input.password === "leaky") {
		// what a library says to stderr, and a worker log that carries the owner's details
		say("log", { message: "warning for ME@EXAMPLE.COM" });
		spec.onLine(
			"Traceback: GET https://p1.icloud.com/x?dsid=123456789 for me@example.com",
		);
		spec.onLine("scnt=ABCD1234 other.person@mail.org from 17.253.144.10");
		say("error", {
			code: "internal",
			detail: "boom for Me@Example.com dsid=999",
		});
		return 1;
	}
	if (input.password === "web-access-off") return fail("web_access_disabled");
	if (input.password === "no-network") return fail("network");

	const session = join(job, "session", "mock.session");
	if (!existsSync(session)) {
		if (!input.interactive) return fail("mfa_required");
		for (let left = 3; ; left -= 1) {
			if (left === 0) return fail("mfa_rejected");
			say("code", { method: "trusted_device", left });
			const file = join(job, "code");
			for (let waited = 0; !existsSync(file); waited += 100) {
				if (spec.signal?.aborted) return fail("stopped");
				if (waited > 120_000) return fail("mfa_timeout");
				await pause(100);
			}
			const code = readFileSync(file, "utf8").trim();
			rmSync(file);
			if (code !== "000000") break;
			say("code-rejected", { resent: false, left: left - 1 });
		}
		writeFileSync(session, "signed-in");
	}
	say("signed-in");

	if (input.mode === "test") {
		if (input.content.drive)
			say("drive-folders", {
				names:
					input.password === "many-folders"
						? [
								"2024.03.09 Harvest Fair x Meadow Hall",
								"Blue Notebook",
								...Array.from({ length: 12 }, (_, i) => `Folder ${i + 1}`),
							]
						: ["Documents", "Work"],
			});
		if (input.content.photos)
			say("probe", { sharedLibrary: true, sharedAlbums: 2 });
		say("done");
		return 0;
	}

	const mark = JSON.stringify(accountDigest(input.email));
	if (archive) {
		writeFileSync(join(archive, ".neo-account"), mark);
		say("archive", { initialised: true });
	}
	for (const [part, folder] of [
		["drive", driveRoot],
		["photos", photosRoot],
	] as const) {
		if (!folder) continue;
		mkdirSync(join(folder, ".neo"), { recursive: true });
		writeFileSync(join(folder, ".neo", "account"), mark);
		say("archive", { initialised: true, part });
	}
	const totals = {
		checked: 0,
		downloaded: 0,
		bytes: 0,
		skipped: 0,
		items: 0,
	};
	// the legacy folder has `Drive/` and `Photos/`; a folder of its own has the part's files directly in it
	const put = (part: "Drive" | "Photos", folder: string, name: string) => {
		const root =
			archive ?? ((part === "Drive" ? driveRoot : photosRoot) as string);
		const below = archive ? join(part, folder) : folder;
		mkdirSync(join(root, below), { recursive: true });
		totals.checked += 1;
		const path = join(root, below, name);
		if (existsSync(path)) return;
		writeFileSync(path, "mock");
		totals.downloaded += 1;
		totals.bytes += 4;
	};
	if (input.content.drive) {
		say("stage", { name: "drive" });
		put("Drive", "Documents", "note.txt");
	}
	if (input.content.photos) {
		say("stage", { name: "counting" });
		say("stage", { name: "library" });
		put("Photos", "2026/12", "picture.jpg");
		totals.items = 1;
	}
	if (input.password === "slow-copy") {
		say("progress", { ...totals, items: 2, total: 4, where: "2026-03" });
		say("log", { message: "Half of the photos are copied" });
		while (!spec.signal?.aborted) await pause(50);
		return fail("stopped");
	}
	if (input.password === "many-skipped") {
		// a Drive of thousands of items the worker does not know: a log line and a `skipped` for each
		for (let i = 0; i < 5000; i += 1) {
			say("log", {
				message: `Drive item of a kind neod does not know: odd${i}`,
			});
			say("skipped", { path: `Drive/odd${i}`, reason: "unknown_type" });
		}
		totals.skipped = 5000;
	}
	if (input.password === "one-bad-item") {
		totals.skipped = 1;
		say("skipped", { path: "Drive/odd", reason: "unknown_type" });
	}
	say("progress", { ...totals, total: 1, where: "2026-12" });
	say("done", {
		totals,
		versionsBytes: 0,
		notes: [],
		summary: summaryOf(input, totals.downloaded > 0),
	});
	return 0;
}

/** What the real worker counts of the archive (`apps/server/icloud/summary.py`), made up from what was chosen. */
function summaryOf(
	input: {
		password: string;
		content: Record<string, unknown>;
	},
	fresh: boolean,
) {
	const { content } = input;
	const many = input.password === "big-summary";
	const photoPart = (items: number, bytes: number) => ({
		items,
		fresh: fresh ? Math.min(items, 1) : 0,
		bytes,
	});
	const out: Record<string, unknown> = {};
	if (content.photos) {
		out.photos = photoPart(many ? 12_480 : 1, many ? 38_400_000_000 : 4);
		if (content.sharedLibrary) out.sharedLibrary = photoPart(many ? 310 : 1, 4);
		if (content.hidden) out.hidden = photoPart(many ? 42 : 1, 4);
		if (content.sharedAlbums)
			out.sharedAlbums = {
				...photoPart(many ? 128 : 1, 4),
				albums: many ? 6 : 1,
			};
		out.albums = {
			count: many ? 27 : 1,
			names: many
				? [
						"<b>Summer</b> 2026",
						...Array.from({ length: 19 }, (_, i) => `Album ${i + 1}`),
					]
				: ["Trip"],
		};
		out.favorites = many ? 311 : 0;
	}
	if (content.drive)
		out.drive = {
			folders: many ? 240 : 1,
			files: many ? 5_204 : 1,
			fresh: fresh ? 1 : 0,
			bytes: many ? 2_100_000_000 : 4,
			top: many
				? [
						{ name: "Documents", files: 3_100, bytes: 1_400_000_000 },
						{ name: "Work <i>2026</i>", files: 1_200, bytes: 500_000_000 },
						...Array.from({ length: 18 }, (_, i) => ({
							name: `Folder ${i + 1}`,
							files: 10,
							bytes: 1_000_000,
						})),
					]
				: [{ name: "Documents", files: 1, bytes: 4 }],
			topCount: many ? 26 : 1,
		};
	return out;
}

/** Replaces `runOnce` for the worker's image and hands every other call on. */
export function mockICloudRunOnce(
	inner: DockerDriver["runOnce"],
): DockerDriver["runOnce"] {
	return async (spec) => {
		// the worker is run by image ID: its label says what it is
		if (spec.labels?.[ICLOUD_LABEL] !== "1") return inner(spec);
		runOnceHostFlags(spec);
		return { code: await play(spec) };
	};
}
