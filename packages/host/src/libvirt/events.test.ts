import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SpawnStream, VmEvent } from "../ports.js";
import { createEventStream, parseEventLine } from "./events.js";

const fixture = readFileSync(
	new URL("../../test/fixtures/libvirt/events-07.txt", import.meta.url),
	"utf8",
);

describe("parseEventLine", () => {
	test("parses the spike transcript lines", () => {
		expect(
			parseEventLine(
				"2026-10-29 22:36:16.410+0000: event 'lifecycle' for domain 's7ev': Started Booted",
			),
		).toEqual({
			at: Date.UTC(2026, 9, 29, 22, 36, 16, 410),
			event: "lifecycle",
			name: "s7ev",
			disk: null,
			detail: "Started Booted",
		});
		expect(
			parseEventLine(
				"2026-10-29 22:36:35.053+0000: event 'tray-change' for domain 's7ev' disk scsi0-0-0-0: opened",
			),
		).toMatchObject({
			event: "tray-change",
			disk: "scsi0-0-0-0",
			detail: "opened",
		});
		expect(
			parseEventLine(
				"2026-10-29 22:36:45.166+0000: event 'graphics' for domain 's7ev': connect local[unix  /run/neo-vnc/s7ev.sock] remote[unix  ] none",
			),
		).toMatchObject({
			event: "graphics",
			detail: "connect local[unix  /run/neo-vnc/s7ev.sock] remote[unix  ] none",
		});
		expect(
			parseEventLine(
				"2026-10-29 22:36:32.527+0000: event 'block-job-2' for domain 's7ev': Active Block Commit for vda ready",
			),
		).toMatchObject({
			event: "block-job-2",
			detail: "Active Block Commit for vda ready",
		});
		expect(
			parseEventLine(
				"2026-10-29 22:36:47.256+0000: event 'reboot' for domain 's7ev'",
			),
		).toMatchObject({ event: "reboot", name: "s7ev", detail: "" });
	});

	test("a domain name with spaces and quotes survives", () => {
		expect(
			parseEventLine(
				"2026-10-29 22:36:14.237+0000: event 'lifecycle' for domain 'Foreign VM_1': Defined Added",
			),
		).toMatchObject({ name: "Foreign VM_1" });
	});

	test("an offset is applied", () => {
		expect(
			parseEventLine(
				"2026-10-29 22:36:14.237+0200: event 'reboot' for domain 'x'",
			)?.at,
		).toBe(Date.UTC(2026, 9, 29, 20, 36, 14, 237));
	});

	test.each([
		"event loop timed out",
		"events received: 17",
		"",
		"\tcontinuation",
		"garbage",
	])("%j is not an event", (line) => {
		expect(parseEventLine(line)).toBeNull();
	});
});

function fakeSpawn() {
	const children: {
		stdout: PassThrough;
		killed: boolean;
		exit(code: number | null): void;
	}[] = [];
	const calls: { file: string; args: string[] }[] = [];
	const spawn: SpawnStream = (file, args) => {
		calls.push({ file, args });
		const stdout = new PassThrough();
		const emitter = new EventEmitter();
		const child = {
			stdout,
			killed: false,
			exit: (code: number | null) => emitter.emit("exit", code),
		};
		children.push(child);
		return {
			stdout,
			kill: () => {
				child.killed = true;
			},
			onExit: (cb) => {
				emitter.on("exit", cb);
			},
		};
	};
	return { spawn, children, calls };
}

describe("createEventStream", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test("spawns virsh event --all --loop --timestamp on the system connection", () => {
		const { spawn, calls } = fakeSpawn();
		createEventStream({ spawn, onEvent: () => {} }).stop();
		expect(calls).toEqual([
			{
				file: "virsh",
				args: [
					"-c",
					"qemu:///system",
					"event",
					"--all",
					"--loop",
					"--timestamp",
				],
			},
		]);
	});

	test("emits domain events for the transcript and ignores the footer", async () => {
		const { spawn, children } = fakeSpawn();
		const events: VmEvent[] = [];
		const stream = createEventStream({ spawn, onEvent: (e) => events.push(e) });
		children[0]?.stdout.write(fixture);
		await vi.advanceTimersByTimeAsync(100);
		stream.stop();
		const domain = events.filter((e) => e.type === "domain");
		expect(domain).toHaveLength(18);
		expect(events.some((e) => e.type === "resync")).toBe(false);
		expect(domain[0]).toMatchObject({
			name: "s7ev",
			event: "lifecycle",
			detail: "Defined Added",
		});
	});

	test("a tab continuation joins the previous event", async () => {
		const { spawn, children } = fakeSpawn();
		const events: VmEvent[] = [];
		const stream = createEventStream({ spawn, onEvent: (e) => events.push(e) });
		children[0]?.stdout.write(
			"2026-10-29 22:37:09.210+0000: event 'job-completed' for domain 's7ev': Domain Job completed:\n\toperation: 2\n\ttime_elapsed: 174\n",
		);
		await vi.advanceTimersByTimeAsync(100);
		stream.stop();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "domain",
			event: "job-completed",
			detail: "Domain Job completed:\noperation: 2\ntime_elapsed: 174",
		});
	});

	test("a line split across chunks is joined", async () => {
		const { spawn, children } = fakeSpawn();
		const events: VmEvent[] = [];
		const stream = createEventStream({ spawn, onEvent: (e) => events.push(e) });
		children[0]?.stdout.write(
			"2026-10-29 22:36:16.410+0000: event 'lifecycle' for do",
		);
		children[0]?.stdout.write("main 'a': Started Booted\n");
		await vi.advanceTimersByTimeAsync(100);
		stream.stop();
		expect(events).toHaveLength(1);
	});

	test("respawns after exit, emits resync, uses the backoff", async () => {
		const { spawn, children, calls } = fakeSpawn();
		const events: VmEvent[] = [];
		const stream = createEventStream({
			spawn,
			onEvent: (e) => events.push(e),
			backoffMs: [1000, 2000, 5000],
		});
		children[0]?.exit(1);
		await vi.advanceTimersByTimeAsync(999);
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2);
		expect(calls).toHaveLength(2);
		expect(events).toEqual([{ type: "resync" }]);
		// The second stream dies at once: the next wait is 2000.
		children[1]?.exit(1);
		await vi.advanceTimersByTimeAsync(1999);
		expect(calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(2);
		expect(calls).toHaveLength(3);
		children[2]?.exit(null);
		await vi.advanceTimersByTimeAsync(5001);
		expect(calls).toHaveLength(4);
		// The last backoff repeats.
		children[3]?.exit(null);
		await vi.advanceTimersByTimeAsync(5001);
		expect(calls).toHaveLength(5);
		stream.stop();
		expect(events.filter((e) => e.type === "resync")).toHaveLength(4);
	});

	test("the backoff starts over after a stream that lived 60 seconds", async () => {
		const { spawn, children, calls } = fakeSpawn();
		let now = 0;
		const stream = createEventStream({
			spawn,
			onEvent: () => {},
			backoffMs: [1000, 5000],
			clock: () => now,
		});
		children[0]?.exit(1);
		await vi.advanceTimersByTimeAsync(1001);
		expect(calls).toHaveLength(2);
		now = 61_000;
		children[1]?.exit(1);
		// Healthy for more than 60 s: the wait is the first backoff again, not 5000.
		await vi.advanceTimersByTimeAsync(1001);
		expect(calls).toHaveLength(3);
		stream.stop();
	});

	test("stop ends the child and no respawn follows", async () => {
		const { spawn, children, calls } = fakeSpawn();
		const events: VmEvent[] = [];
		const stream = createEventStream({ spawn, onEvent: (e) => events.push(e) });
		stream.stop();
		expect(children[0]?.killed).toBe(true);
		children[0]?.exit(0);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(calls).toHaveLength(1);
		expect(events).toEqual([]);
	});

	test("stop while waiting to respawn cancels the respawn", async () => {
		const { spawn, children, calls } = fakeSpawn();
		const stream = createEventStream({ spawn, onEvent: () => {} });
		children[0]?.exit(1);
		stream.stop();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(calls).toHaveLength(1);
	});
});
