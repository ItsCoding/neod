import type { HeldFile, ProcSampleResult } from "@neo/shared";
import { describe, expect, it, test } from "vitest";
import type { ProcessChange } from "./ended.js";
import { type AssembleInput, assemble, eventOf, identify } from "./overview.js";
import {
	type FilesLook,
	processId,
	RollingWindows,
	type SamplerEntry,
} from "./windows.js";

const MIB = 1024 * 1024;

const sampleOf = (pids: number[]): ProcSampleResult => ({
	sampledAt: 0,
	monotonicMs: 0,
	cpuCount: 4,
	memTotalBytes: 0,
	totalProcesses: pids.length,
	truncated: false,
	processes: pids.map((pid) => ({
		pid,
		startTime: 1,
		ppid: 1,
		name: `p${pid}`,
		ticks: 0,
		rssBytes: 1,
		kernel: false,
		faults: 0,
		childFaults: 0,
		ended: false,
		io: { readBytes: 0, writeBytes: 0 },
	})),
	details: [],
});

const change = (pid: number, readBytes: number): ProcessChange => ({
	pid,
	startTime: 1,
	readBytes,
	writeBytes: 0,
	ofChildren: false,
	ticks: 0,
	isNew: false,
	unknownBytes: false,
});

/** One open file on the share `photos`, and how far it moved. */
const held = (pid: number, moved: number, jumped = 0): FilesLook => {
	const file: HeldFile & { device: string } = {
		fd: 3,
		mountPoint: "/mnt/neo/photos",
		below: "/a.jpg",
		kind: "file",
		access: "read",
		append: false,
		pos: moved,
		deleted: false,
		source: "192.168.1.10:/volume1/photos",
		device: "0:41",
	};
	// a second file, where the position jumped far
	const other = { ...file, fd: 4, below: "/b.db", pos: jumped };
	const second = jumped > 0 ? [other] : [];
	return {
		at: 3000,
		holders: [
			{
				pid,
				startTime: 1,
				share: "photos",
				held: [file, ...second],
				moved: [
					{ ...file, movedBytes: moved },
					...second.map((f) => ({ ...f, movedBytes: jumped })),
				],
				seen: new Set(),
				more: 0,
			},
		],
		shares: [
			{
				name: "photos" as never,
				device: "0:41",
				source: "192.168.1.10:/volume1/photos",
			},
		],
		truncated: false,
	};
};

const entry = (
	at: number,
	changes: ProcessChange[],
	files: FilesLook | null,
): SamplerEntry => ({
	from: at - 3000,
	at,
	procMs: 3000,
	sharesMs: 3000,
	gap: false,
	shares: new Map([
		[
			"photos",
			{
				readBytes: 30 * MIB,
				writeBytes: 0,
				dataOps: 30,
				listOps: 0,
				checkOps: 0,
			},
		],
	]),
	changes,
	truncated: false,
	files,
	failed: false,
});

function input(
	pids: number[],
	entries: SamplerEntry[],
	files: FilesLook | null,
): AssembleInput {
	const windows = new RollingWindows();
	for (const e of entries) windows.add(e);
	return {
		at: 1_800_000_000_000,
		groups: [{ label: "photos", members: ["photos" as never], device: "0:41" }],
		tablesRead: true,
		windows,
		identify: (pid, startTime) =>
			identify(
				{ pid, startTime, name: `p${pid}`, kernel: false },
				undefined,
				() => undefined,
			),
		sample: sampleOf(pids),
		message: "",
		details: () => undefined,
		container: () => undefined,
		network: new Map(),
		files,
		before: null,
	};
}

describe("assemble", () => {
	it("asks who a process is once per look, however long the window", () => {
		const pids = [10, 11, 12];
		const files = held(10, 30 * MIB);
		const one = input(
			pids,
			[1, 2, 3, 4].map((n) =>
				entry(
					n * 3000,
					pids.map((pid) => change(pid, 1000)),
					files,
				),
			),
			files,
		);
		const asked: string[] = [];
		assemble({
			...one,
			identify: (pid, startTime) => {
				asked.push(processId(pid, startTime));
				return one.identify(pid, startTime);
			},
		});
		expect(asked.sort()).toEqual(["10:1", "11:1", "12:1"]);
	});
});

describe("the file the answer names", () => {
	const answered = (moved: number, jumped = 0) => {
		const files = held(10, moved, jumped);
		return assemble(
			input([10], [entry(3000, [change(10, 30 * MIB)], files)], files),
		).answer;
	};

	it("is the one that moved as far as the program's own bytes allow", () => {
		expect(answered(30 * MIB)).toMatchObject({
			who: { certainty: "likely", names: ["p10"] },
			file: "/a.jpg",
		});
	});

	it("is not one that jumped further than that: it was sought, not read", () => {
		// named for the file it read; the one it sought in moved further and is not the answer's
		expect(answered(30 * MIB, 900 * MIB)).toMatchObject({
			who: { names: ["p10"] },
			file: "/a.jpg",
		});
	});
});

test("a message holds at most 2,000 rows and says that it was cut", () => {
	const pids = Array.from({ length: 2001 }, (_, i) => i + 1);
	const event = eventOf(assemble(input(pids, [], null)), "processes");
	if (event.kind !== "sample") throw new Error(event.kind);
	expect(event.processes).toHaveLength(2000);
	expect(event).toMatchObject({ truncated: true, totalProcesses: 2001 });
});
