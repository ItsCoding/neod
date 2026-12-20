import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import type { DockerEvent, SpawnStream } from "../ports.js";
import { createDockerEvents, EVENT_ARGS, parseDockerEvent } from "./events.js";

const START = JSON.stringify({
	status: "start",
	id: "a".repeat(64),
	from: "busybox:1.37",
	Type: "container",
	Action: "start",
	Actor: {
		ID: "a".repeat(64),
		Attributes: {
			name: "blog-web-1",
			"com.docker.compose.project": "blog",
			image: "busybox:1.37",
		},
	},
	scope: "local",
	time: 1_762_244_400,
	timeNano: 0,
	// docker prints the nanoseconds as a 19-digit integer, which a double cannot hold exactly; that is the real input
}).replace('"timeNano":0', '"timeNano":1762244400123456789');

function harness(
	opts: { backoffMs?: number[]; connectedAfterMs?: number } = {},
) {
	const spawned: {
		args: string[];
		out: PassThrough;
		exit(code: number | null): void;
		killed: boolean;
	}[] = [];
	const events: DockerEvent[] = [];
	const open = (args: string[]) => {
		const out = new PassThrough();
		let cb: ((c: number | null) => void) | null = null;
		const entry = {
			args,
			out,
			killed: false,
			exit: (code: number | null) => cb?.(code),
		};
		spawned.push(entry);
		const child: ReturnType<SpawnStream> = {
			stdout: out,
			stderr: new PassThrough(),
			kill() {
				entry.killed = true;
				cb?.(null);
			},
			onExit(f) {
				cb = f;
			},
		};
		return child;
	};
	const handle = createDockerEvents({
		open,
		onEvent: (e) => events.push(e),
		backoffMs: opts.backoffMs ?? [10, 20, 30, 40],
		connectedAfterMs: opts.connectedAfterMs ?? 15,
	});
	return { spawned, events, handle };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("parseDockerEvent", () => {
	test("maps a container start of a compose project", () => {
		expect(parseDockerEvent(JSON.parse(START))).toEqual({
			type: "container",
			action: "start",
			id: "a".repeat(64),
			name: "blog-web-1",
			project: "blog",
			at: 1_762_244_400_123,
		});
	});
	test("other types and missing keys are tolerated", () => {
		expect(parseDockerEvent({ Type: "daemon", Action: "reload" })).toBeNull();
		expect(
			parseDockerEvent({ Type: "volume", Action: "create", time: 5 }),
		).toEqual({
			type: "volume",
			action: "create",
			id: "",
			name: null,
			project: null,
			at: 5000,
		});
	});
});

describe("createDockerEvents", () => {
	test("runs docker events for the four types and delivers events, ignoring bad lines", async () => {
		const h = harness();
		expect(h.spawned[0]?.args).toEqual(EVENT_ARGS);
		expect(EVENT_ARGS.filter((a) => a.startsWith("type="))).toEqual([
			"type=container",
			"type=network",
			"type=volume",
			"type=image",
		]);
		h.spawned[0]?.out.write(`not json\n{"broken\n${START}\n`);
		await sleep(5);
		expect(h.events).toHaveLength(1);
		h.handle.stop();
	});

	test("respawns with growing pauses and sends resync once the new stream is up", async () => {
		const h = harness();
		await sleep(30); // first stream is up (no resync for the first connection)
		expect(h.events).toEqual([]);
		h.spawned[0]?.exit(1);
		await sleep(5);
		expect(h.spawned).toHaveLength(1); // still waiting out the first pause
		await sleep(40);
		expect(h.spawned).toHaveLength(2);
		await sleep(30);
		expect(h.events).toEqual([{ type: "resync" }]);
		h.handle.stop();
	});

	test("a stream that dies at once keeps backing off and sends no resync", async () => {
		const h = harness({ backoffMs: [10, 20, 40], connectedAfterMs: 200 });
		for (let i = 0; i < 3; i++) {
			await sleep(60);
			h.spawned[i]?.exit(1);
		}
		expect(h.spawned.length).toBeGreaterThanOrEqual(3);
		expect(h.events).toEqual([]);
		h.handle.stop();
	});

	test("stop kills the child and no stream is started again", async () => {
		const h = harness();
		h.handle.stop();
		await sleep(80);
		expect(h.spawned[0]?.killed).toBe(true);
		expect(h.spawned).toHaveLength(1);
		h.spawned[0]?.out.write(`${START}\n`);
		await sleep(5);
		expect(h.events).toEqual([]);
	});
});
