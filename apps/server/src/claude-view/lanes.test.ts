import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeReadResult } from "@neo/host";
import { beforeAll, describe, expect, it } from "vitest";
import {
	NESTED_AGENT,
	PLAIN_AGENT,
	SCOUT_SESSION,
	TEAM_PROJECT,
	TEAM_SESSION,
	teamHome,
} from "./fixtures/team.js";
import { LaneFollower, type LaneMessage } from "./lanes.js";
import { MESSAGE_BYTES } from "./wire.js";

let home: string;
beforeAll(async () => {
	home = await teamHome();
});

const project = `.claude/projects/${TEAM_PROJECT}`;
const subPath = (id: string) =>
	`${project}/${TEAM_SESSION}/subagents/agent-${id}.jsonl`;
const matePath = `${project}/${SCOUT_SESSION}.jsonl`;

/** A `read` over real files under `root`, like the machine's reader: byte ranges, the inode, null for a missing file. */
function readOver(root: string, onRead?: () => void) {
	let swapped = 0;
	return {
		swap: () => {
			swapped += 1;
		},
		read: async (options: {
			path: string;
			from: number;
			maxBytes: number;
			fromEnd?: boolean;
		}): Promise<ClaudeReadResult | null> => {
			onRead?.();
			const file = join(root, options.path);
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(file);
			} catch {
				return null;
			}
			const size = stat.size;
			const start = options.fromEnd
				? Math.max(0, size - options.maxBytes)
				: options.from;
			const bytes = readFileSync(file).subarray(
				start,
				Math.min(size, start + options.maxBytes),
			);
			return { ino: `${stat.ino}-${swapped}`, size, start, bytes };
		},
	};
}

const collect = (lane: LaneFollower) => {
	const got: LaneMessage[] = [];
	lane.onMessage((m) => got.push(m));
	return got;
};

const assistantLine = (id: string, lane: string, text: string) =>
	`${JSON.stringify({
		type: "assistant",
		uuid: id,
		isSidechain: true,
		agentId: lane,
		sessionId: TEAM_SESSION,
		timestamp: "2026-01-02T11:00:00.000Z",
		message: {
			role: "assistant",
			id: `msg-${id}`,
			content: [{ type: "text", text }],
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	})}\n`;

describe("LaneFollower", () => {
	it("snapshots a teammate's lane in its own lane id, with its todos", async () => {
		const io = readOver(home);
		const lane = new LaneFollower(
			io.read,
			TEAM_SESSION,
			SCOUT_SESSION,
			matePath,
		);
		await lane.open();
		const snap = lane.snapshot();
		expect(snap).toMatchObject({
			type: "lane-snapshot",
			sessionId: TEAM_SESSION,
			agentId: SCOUT_SESSION,
			cutBefore: false,
		});
		expect(snap.items.length).toBeGreaterThan(3);
		expect(new Set(snap.items.map((i) => i.lane))).toEqual(
			new Set([SCOUT_SESSION]),
		);
		expect(snap.todos.length).toBeGreaterThan(0);
	});

	it("snapshots a subagent's lane from its agent file", async () => {
		const lane = new LaneFollower(
			readOver(home).read,
			TEAM_SESSION,
			PLAIN_AGENT,
			subPath(PLAIN_AGENT),
		);
		await lane.open();
		expect(lane.snapshot().items.map((i) => i.kind)).toContain("tool-call");
	});

	it("streams appended lines as lane patches", async () => {
		const lane = new LaneFollower(
			readOver(home).read,
			TEAM_SESSION,
			PLAIN_AGENT,
			subPath(PLAIN_AGENT),
		);
		await lane.open();
		const got = collect(lane);
		await lane.pollOnce();
		expect(got).toEqual([]);
		appendFileSync(
			join(home, subPath(PLAIN_AGENT)),
			assistantLine("x1", PLAIN_AGENT, "more work"),
		);
		await lane.pollOnce();
		expect(got).toHaveLength(1);
		expect(got[0]).toMatchObject({
			type: "lane-patches",
			agentId: PLAIN_AGENT,
			patches: expect.arrayContaining([
				{
					op: "append",
					lane: PLAIN_AGENT,
					item: expect.objectContaining({ id: "x1#0", text: "more work" }),
				},
			]),
		});
	});

	it("says when the beginning is not shown", async () => {
		const path = `${project}/${TEAM_SESSION}/subagents/agent-abig.jsonl`;
		const line = assistantLine("b", "abig", "x".repeat(2_000));
		const lines = Array.from({ length: 3_000 }, (_, i) =>
			line
				.replace('"uuid":"b"', `"uuid":"b${i}"`)
				.replace("msg-b", `msg-b${i}`),
		);
		writeFileSync(join(home, path), lines.join(""));
		expect(statSync(join(home, path)).size).toBeGreaterThan(5 * 1024 * 1024);
		const lane = new LaneFollower(
			readOver(home).read,
			TEAM_SESSION,
			"abig",
			path,
		);
		await lane.open();
		const snap = lane.snapshot();
		expect(snap.cutBefore).toBe(true);
		expect(snap.items.length).toBeLessThanOrEqual(300);
		expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(
			MESSAGE_BYTES,
		);
	});

	it("starts over on a replaced file and closes when the file is gone", async () => {
		const path = `${project}/${TEAM_SESSION}/subagents/agent-areplace.jsonl`;
		writeFileSync(join(home, path), assistantLine("r1", "areplace", "first"));
		const io = readOver(home);
		const lane = new LaneFollower(io.read, TEAM_SESSION, "areplace", path);
		await lane.open();
		const got = collect(lane);
		io.swap();
		writeFileSync(join(home, path), assistantLine("r2", "areplace", "second"));
		await lane.pollOnce();
		expect(got).toHaveLength(1);
		expect(got[0]).toMatchObject({ type: "lane-snapshot" });
		expect(
			(got[0] as { items: { id: string }[] }).items.map((i) => i.id),
		).toEqual(["r2#0"]);
		writeFileSync(join(home, path), "");
		// now delete it: two misses in a row close the lane once
		const gone = new LaneFollower(
			async () => null,
			TEAM_SESSION,
			"agone",
			subPath("agone"),
		);
		const goneGot = collect(gone);
		await gone.pollOnce();
		expect(gone.closed).toBe(false);
		await gone.pollOnce();
		expect(goneGot).toEqual([
			{
				type: "lane-closed",
				sessionId: TEAM_SESSION,
				agentId: "agone",
				reason: "gone",
			},
		]);
		expect(gone.closed).toBe(true);
		await gone.pollOnce();
		expect(goneGot).toHaveLength(1);
	});

	it("records a nested agent in the lane's summary, and a second link says nothing", async () => {
		const lane = new LaneFollower(
			readOver(home).read,
			TEAM_SESSION,
			PLAIN_AGENT,
			subPath(PLAIN_AGENT),
		);
		await lane.open();
		const got = collect(lane);
		const meta = {
			toolUseId: "toolu_nested1",
			spawnDepth: 2,
			parentAgentId: PLAIN_AGENT,
		};
		lane.link(NESTED_AGENT, meta);
		expect(got).toHaveLength(1);
		const patches = (
			got[0] as { patches: { op: string; id?: string; changes?: unknown }[] }
		).patches;
		expect(patches).toContainEqual(
			expect.objectContaining({
				op: "summary",
				changes: {
					agents: {
						[NESTED_AGENT]: expect.objectContaining({
							agentId: NESTED_AGENT,
							toolCallId: "toolu_nested1",
							spawnDepth: 2,
						}),
					},
				},
			}),
		);
		lane.link(NESTED_AGENT, meta);
		expect(got).toHaveLength(1);
	});

	it("a failing read marks the lane failing and recovers, and calls never overlap", async () => {
		let fail = true;
		let running = 0;
		let overlap = false;
		const io = readOver(home);
		const lane = new LaneFollower(
			async (o) => {
				running += 1;
				if (running > 1) overlap = true;
				await new Promise((r) => setTimeout(r, 5));
				running -= 1;
				if (fail) throw new Error("ssh: reset");
				return io.read(o);
			},
			TEAM_SESSION,
			PLAIN_AGENT,
			subPath(PLAIN_AGENT),
		);
		await Promise.all([lane.pollOnce(), lane.pollOnce(), lane.pollOnce()]);
		expect(lane.failing).toBe(true);
		expect(overlap).toBe(false);
		fail = false;
		await lane.pollOnce();
		expect(lane.failing).toBe(false);
		expect(lane.snapshot().items.length).toBeGreaterThan(0);
	});

	it("close says why once and stops reading", async () => {
		let reads = 0;
		const lane = new LaneFollower(
			readOver(home, () => {
				reads += 1;
			}).read,
			TEAM_SESSION,
			PLAIN_AGENT,
			subPath(PLAIN_AGENT),
		);
		await lane.open();
		const got = collect(lane);
		lane.close("session-changed");
		lane.close("watch-closed");
		expect(got).toEqual([
			{
				type: "lane-closed",
				sessionId: TEAM_SESSION,
				agentId: PLAIN_AGENT,
				reason: "session-changed",
			},
		]);
		const before = reads;
		await lane.pollOnce();
		expect(reads).toBe(before);
	});
});
