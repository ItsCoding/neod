import type { JobView } from "@neo/shared";
import { afterEach, expect, test } from "vitest";
import type { DataMoveNote } from "../stacks/data/move.js";
import { APP, type DataRig, dataRig, fill } from "../stacks/data/rig.js";
import { promisedByDataMoves } from "./data-move-rooms.js";

let rig: DataRig | undefined;
afterEach(async () => {
	await rig?.dispose();
	rig = undefined;
});

test("a move of an app's data says what it still has to write from before the app stops until its copy is there", async () => {
	const r = await dataRig();
	rig = r;
	await r.deploy();
	fill(r, { [`${APP}_data`]: "x".repeat(50) });
	const seen: [string, number][] = [];
	const server = r.again(async (name, next) => {
		for (const p of promisedByDataMoves(server.moves.notes.list(), (id) =>
			server.h.jobs.get(id),
		)) {
			expect(p.dir).toBe("/srv/disks/disk1");
			seen.push([name, p.bytes]);
		}
		return next();
	});
	const job = await r.move({}, server);
	expect(job?.state).toBe("succeeded");
	// the app is stopped with the room held already
	expect(seen[0]).toEqual(["compose.action", 50_000]);
	expect(seen.at(-1)?.[1]).toBe(0);
	expect(
		promisedByDataMoves(server.moves.notes.list(), (id) =>
			server.h.jobs.get(id),
		),
	).toEqual([]);
});

const note = (over: Partial<DataMoveNote> = {}) =>
	({
		jobId: "j1",
		to: "disk1",
		phase: "copy",
		items: [{ bytes: 60 }, { bytes: 40 }],
		...over,
	}) as DataMoveNote;
const job = (over: Partial<JobView> = {}) =>
	({
		state: "running",
		progress: 25,
		steps: [
			{ label: "Look at the data", state: "done" },
			{ label: "Copy the data to Media", state: "running" },
			{ label: "Check the copy", state: "pending" },
		],
		...over,
	}) as JobView;

test("less with every byte; nothing once the job is over, is gone or has switched", () => {
	const left = (n: DataMoveNote, j: JobView | null) =>
		promisedByDataMoves([n], () => j).map((p) => [p.dir, p.bytes]);
	expect(left(note(), job())).toEqual([["/srv/disks/disk1", 75]]);
	expect(left(note({ to: "system" }), job({ progress: null }))).toEqual([
		["/var/lib/docker", 100],
	]);
	expect(left(note(), job({ state: "failed" }))).toEqual([]);
	expect(left(note(), null)).toEqual([]);
	expect(left(note({ phase: "switch" }), job())).toEqual([]);
});
