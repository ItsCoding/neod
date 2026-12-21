import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DockerDriver, RunOnceSpec } from "@neo/host";
import { runOnceHostFlags } from "@neo/host";
import { MOVE_MODES, playMove } from "../../storage/move-mock.js";
import { TAKEOUT_LABEL } from "./jobs.js";
import { playDuplicates } from "./mock-duplicates.js";
import { playRepair } from "./mock-repair.js";

// The mock host has no Docker and no Takeout: this plays the worker, so that the page and the e2e spec can walk through the
// whole flow. It speaks the protocol of `apps/server/takeout` over the same mounted folders. A file named `slow.txt` in the
// Takeout folder makes the import stop half way and wait for a Stop. Every `.zip` or `.tgz` is one part with three files.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emptyCounts = {
	files: 0,
	occurrences: 0,
	photos: 0,
	videos: 0,
	livePairs: 0,
	motion: 0,
	edited: 0,
	albums: 0,
	withDate: 0,
	withoutDate: 0,
	sidecarMatched: 0,
	sidecarUnmatched: 0,
	ambiguous: 0,
	refused: {},
	otherFiles: 0,
	bytes: 0,
};
const REPAIR_MODES = [
	"plan",
	"apply-files",
	"undo-files",
	"close",
	"immich",
	"immich-undo",
];
const PART = /^takeout-(\d{8}T\d{6}Z)-(\d{3})\.(zip|tgz)$/;

async function play(spec: RunOnceSpec): Promise<number> {
	const source = (target: string) =>
		spec.mounts.find((m) => m.target === target)?.source;
	const job = source("/job") as string;
	const from = source("/source") as string;
	const archive = source("/archive");
	const input = JSON.parse(readFileSync(join(job, "input.json"), "utf8"));
	rmSync(join(job, "input.json"));
	// moving the copy (Move...): the same mover as iCloud's, only the mounted folders
	if (MOVE_MODES.includes(input.mode)) return playMove(spec, input);
	const say = (event: string, fields: Record<string, unknown> = {}) =>
		spec.onLine(JSON.stringify({ event, ...fields }));
	// the audit as the last stages of an import and as a run of its own: the mock's report is a fixed one (`mock-report.ts`)
	const audit = () => {
		if (input.icloud) say("stage", { name: "icloud" });
		say("stage", { name: "audit" });
		return {
			icloud: input.icloud ? "ok" : "none",
			copying: input.icloudCopying === true,
			zoneFallback: false,
		};
	};
	if (input.mode === "duplicates")
		return playDuplicates(input, job, say, Number(input.now) || Date.now());
	if (REPAIR_MODES.includes(input.mode)) return playRepair(input, job, say);
	if (input.mode === "audit") {
		// a file named `slow-audit.txt` in the copy makes the audit wait for a Stop
		if (archive && existsSync(join(archive, "slow-audit.txt"))) {
			say("stage", { name: "audit" });
			while (!spec.signal?.aborted) await pause(50);
			say("error", { code: "stopped", detail: "" });
			return 3;
		}
		const found = audit();
		writeFileSync(
			join(job, "result.json"),
			JSON.stringify({ audit: found, counts: emptyCounts, seconds: 1 }),
		);
		say("done", { result: "result.json" });
		return 0;
	}

	say("stage", { name: input.mode === "survey" ? "survey" : "parts" });
	const parts = readdirSync(from)
		.flatMap((name) => {
			const match = PART.exec(name);
			if (!match) return [];
			const info = statSync(join(from, name));
			return info.isFile()
				? [
						{
							name,
							size: info.size,
							exportId: match[1] ?? null,
							number: Number(match[2]),
							type: match[3] as "zip" | "tgz",
						},
					]
				: [];
		})
		.sort((a, b) => a.name.localeCompare(b.name));
	const survey = {
		at: input.now,
		parts: parts.map((p) => ({
			...p,
			status: "new" as const,
			photosEntries: p.type === "zip" ? 3 : null,
			photosBytes: p.type === "zip" ? 12 : null,
		})),
		missing: [],
		unpacked: false,
		estimateBytes: parts.length * 12,
		skippedLinks: 0,
		capped: false,
		otherFiles: 0,
	};
	if (input.mode === "survey") {
		writeFileSync(join(job, "result.json"), JSON.stringify(survey));
		say("done", { result: "result.json" });
		return 0;
	}

	const root = archive as string;
	let id: string | undefined;
	const marker = join(root, ".neo-takeout");
	if (existsSync(marker)) id = JSON.parse(readFileSync(marker, "utf8")).id;
	if (!id) {
		id = randomBytes(10).toString("hex");
		writeFileSync(marker, JSON.stringify({ id }));
		say("archive", { id });
	}
	say("stage", { name: "unpack" });
	mkdirSync(join(root, "Library", "Photos from 2026"), { recursive: true });
	let n = 0;
	for (const [i, part] of parts.entries()) {
		for (const file of ["a.jpg", "b.jpg", "c.mp4"]) {
			writeFileSync(
				join(root, "Library", "Photos from 2026", `${part.number}-${file}`),
				"mock",
			);
			n += 1;
		}
		say("progress", {
			done: n,
			total: parts.length * 3,
			bytes: n * 4,
			part: i + 1,
			parts: parts.length,
			refused: 0,
		});
		if (existsSync(join(from, "slow.txt")) && i === 0) {
			say("log", { message: "Half of the parts are read" });
			while (!spec.signal?.aborted) await pause(50);
			say("error", { code: "stopped", detail: "" });
			return 3;
		}
	}
	say("stage", { name: "pairing" });
	say("stage", { name: "media" });
	const found = audit();
	say("stage", { name: "finish" });
	const counts = {
		files: n,
		occurrences: n,
		photos: parts.length * 2,
		videos: parts.length,
		livePairs: 0,
		motion: 0,
		edited: 0,
		albums: 0,
		withDate: 0,
		withoutDate: n,
		sidecarMatched: 0,
		sidecarUnmatched: 0,
		ambiguous: 0,
		refused: {},
		otherFiles: 0,
		bytes: n * 4,
	};
	writeFileSync(
		join(job, "result.json"),
		JSON.stringify({
			survey: {
				...survey,
				parts: survey.parts.map((p) => ({ ...p, status: "imported" })),
			},
			counts,
			partsRead: parts.length,
			damagedParts: 0,
			incompleteParts: 0,
			seconds: 1,
			archiveId: id,
			audit: found,
		}),
	);
	say("done", { result: "result.json" });
	return 0;
}

/** Replaces `runOnce` for the worker's image and hands every other call on. */
export function mockTakeoutRunOnce(
	inner: DockerDriver["runOnce"],
): DockerDriver["runOnce"] {
	return async (spec) => {
		// the worker is run by image ID: its label says what it is
		if (spec.labels?.[TAKEOUT_LABEL] !== "1") return inner(spec);
		runOnceHostFlags(spec);
		return { code: await play(spec) };
	};
}
