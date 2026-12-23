import type { DockerDriver, DockerEvent } from "@neo/host";
import { LOG_LIMITS, type LogEvent, type LogStreamInput } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { guessLevel, LogHub, streamEvents } from "./logs-stream.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Line = {
	container: string;
	stream: "stdout" | "stderr";
	at: number;
	text: string;
};

type Rec = { id: string; service: string; project: string; name?: string };

/** The container as the driver lists it; the name defaults to the compose one (`blog-web-1`). */
const named = (c: Rec) => ({
	...c,
	name: c.name ?? `${c.project}-${c.service}-1`,
});

/** A DockerDriver with just what the hub uses: containers with scripted `docker logs` processes. */
function fakeDocker(records: Rec[], history: Record<string, Line[]> = {}) {
	const processes: {
		id: string;
		opts: { tail: number; follow: boolean };
		emit(l: Omit<Line, "container">): void;
		finish(): void;
		stopped: boolean;
	}[] = [];
	const watchers = new Set<(e: DockerEvent) => void>();
	const list = records.map(named);
	const gone = new Set<string>();
	const driver = {
		async container(id: string) {
			return list.find((c) => c.id.startsWith(id)) ?? null;
		},
		async containers(filter?: { project?: string; all?: boolean }) {
			return list.filter(
				(c) =>
					(!filter?.project || c.project === filter.project) &&
					(filter?.all !== false || !gone.has(c.id)),
			);
		},
		watch(listener: (e: DockerEvent) => void) {
			watchers.add(listener);
			return () => watchers.delete(listener);
		},
		logs(
			ids: string[],
			opts: { tail: number; follow: boolean },
			onLine: (l: Line) => void,
		) {
			const id = ids[0] as string;
			let resolve: () => void = () => {};
			const done = new Promise<void>((r) => {
				resolve = r;
			});
			const proc = {
				id,
				opts,
				stopped: false,
				emit: (l: Omit<Line, "container">) => onLine({ container: id, ...l }),
				finish: () => resolve(),
			};
			processes.push(proc);
			queueMicrotask(() => {
				for (const l of history[id] ?? []) onLine(l);
			});
			return {
				stop() {
					proc.stopped = true;
					resolve();
				},
				done,
			};
		},
	} as unknown as DockerDriver;
	return {
		driver,
		processes,
		add(c: Rec) {
			list.push(named(c));
		},
		/** The container stopped: `containers({ all: false })` no longer lists it. */
		stop(id: string) {
			gone.add(id);
		},
		event(e: DockerEvent) {
			for (const w of watchers) w(e);
		},
		get watching() {
			return watchers.size;
		},
	};
}

const hubFor = (
	docker: DockerDriver,
	over: { graceMs?: number; clock?: () => number } = {},
) => new LogHub({ docker, graceMs: 40, primeMs: 0, batchMs: 5, ...over });

const input = (over: Partial<LogStreamInput> = {}): LogStreamInput => ({
	stack: "blog",
	tail: 100,
	...over,
});

function collect(hub: LogHub, i: LogStreamInput) {
	const events: LogEvent[] = [];
	let failure: unknown;
	const leave = hub.subscribe(
		i,
		(e) => events.push(e),
		(e) => {
			failure = e;
		},
	);
	return {
		events,
		leave,
		get failure() {
			return failure;
		},
		lines: () =>
			events.flatMap((e) =>
				e.kind === "snapshot" || e.kind === "lines"
					? e.lines.map((l) => l.text)
					: [],
			),
	};
}

describe("guessLevel", () => {
	test("reads common markers and nothing else", () => {
		expect(guessLevel('{"level":"error","msg":"x"}')).toBe("error");
		expect(guessLevel("ts=1 level=warn msg=slow")).toBe("warn");
		expect(guessLevel("2026-01-01 ERROR db down")).toBe("error");
		expect(guessLevel("WARNING: disk")).toBe("warn");
		expect(guessLevel("INFO started")).toBe("info");
		expect(guessLevel("DEBUG x")).toBe("debug");
		expect(guessLevel("an error happened")).toBeNull();
		expect(guessLevel("plain")).toBeNull();
		expect(guessLevel("x".repeat(100_000))).toBeNull();
	});
});

describe("LogHub", () => {
	test("two subscribers share one docker logs process, which stops after the grace time", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver);
		const one = collect(hub, input());
		const two = collect(hub, input());
		await sleep(30);
		expect(f.processes).toHaveLength(1);
		expect(hub.feedCount).toBe(1);
		one.leave();
		await sleep(80);
		expect(f.processes[0]?.stopped).toBe(false);
		two.leave();
		await sleep(15);
		expect(f.processes[0]?.stopped).toBe(false);
		await sleep(80);
		expect(f.processes[0]?.stopped).toBe(true);
		expect(hub.feedCount).toBe(0);
	});

	test("two containers whose ids only start alike have a feed of their own each", async () => {
		// a second box knows the ids of this server's containers from their host names and can list one that starts like it
		const mine = `${"c".repeat(12)}${"1".repeat(52)}`;
		const theirs = `${"c".repeat(12)}${"2".repeat(52)}`;
		const f = fakeDocker(
			[
				{ id: theirs, service: "web", project: "other" },
				{ id: mine, service: "web", project: "blog" },
			],
			{
				[theirs]: [{ container: theirs, stream: "stdout", at: 1, text: "box" }],
				[mine]: [{ container: mine, stream: "stdout", at: 2, text: "mine" }],
			},
		);
		const hub = hubFor(f.driver);
		const first = collect(hub, { containers: [theirs], tail: 5 });
		await sleep(30);
		const second = collect(hub, { containers: [mine], tail: 5 });
		await sleep(30);
		expect(second.lines()).toEqual(["mine"]);
		expect(hub.feedCount).toBe(2);
		first.leave();
		second.leave();
	});

	test("a subscriber that returns within the grace time keeps the process", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver, { graceMs: 100 });
		collect(hub, input()).leave();
		await sleep(30);
		const again = collect(hub, input());
		await sleep(150);
		expect(f.processes).toHaveLength(1);
		expect(f.processes[0]?.stopped).toBe(false);
		again.leave();
	});

	test("the snapshot is ordered across containers, cut to tail, then lines follow with level and service", async () => {
		const f = fakeDocker(
			[
				{ id: A, service: "web", project: "blog" },
				{ id: B, service: "db", project: "blog" },
			],
			{
				[A]: [
					{ container: A, stream: "stdout", at: 1000, text: "a1" },
					{ container: A, stream: "stdout", at: 3000, text: "a3" },
				],
				[B]: [
					{ container: B, stream: "stderr", at: 2000, text: "ERROR b2" },
					{ container: B, stream: "stdout", at: 4000, text: "b4" },
				],
			},
		);
		const hub = hubFor(f.driver);
		const sub = collect(hub, input({ tail: 3 }));
		await sleep(30);
		const snap = sub.events[0];
		expect(snap?.kind).toBe("snapshot");
		if (snap?.kind !== "snapshot") return;
		expect(snap.lines.map((l) => l.text)).toEqual(["ERROR b2", "a3", "b4"]);
		expect(snap.lines[0]).toMatchObject({
			service: "db",
			stream: "stderr",
			level: "error",
			container: B,
		});
		f.processes[0]?.emit({ stream: "stdout", at: 5000, text: "live" });
		await sleep(30);
		expect(sub.lines().at(-1)).toBe("live");
		const seqs = [
			...snap.lines.map((l) => l.seq),
			...sub.events.flatMap((e) =>
				e.kind === "lines" ? e.lines.map((l) => l.seq) : [],
			),
		];
		expect(new Set(seqs).size).toBe(seqs.length);
		sub.leave();
	});

	test("a later subscriber gets a fresh snapshot without the lines it already could have had twice", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }], {
			[A]: [{ container: A, stream: "stdout", at: 1, text: "old" }],
		});
		const hub = hubFor(f.driver);
		const first = collect(hub, input());
		await sleep(30);
		f.processes[0]?.emit({ stream: "stdout", at: 2, text: "new" });
		await sleep(30);
		const second = collect(hub, input());
		await sleep(30);
		expect(f.processes).toHaveLength(1);
		const snap = second.events[0];
		expect(snap?.kind === "snapshot" && snap.lines.map((l) => l.text)).toEqual([
			"old",
			"new",
		]);
		expect(second.events.slice(1)).toEqual([]);
		first.leave();
		second.leave();
	});

	test("the snapshot is cut at the first line printed after the feed started, not on a timer", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }], {
			[A]: [
				{ container: A, stream: "stdout", at: 1000, text: "old 1" },
				{ container: A, stream: "stdout", at: 2000, text: "old 2" },
			],
		});
		// a timer that never fires within the test: only the line stamped after the start can cut
		const hub = new LogHub({
			docker: f.driver,
			graceMs: 40,
			primeMs: 60_000,
			batchMs: 5,
			clock: () => 5000,
		});
		const sub = collect(hub, input());
		await sleep(30);
		expect(sub.events).toEqual([]);
		f.processes[0]?.emit({ stream: "stdout", at: 6000, text: "live" });
		await sleep(30);
		expect(sub.events[0]).toMatchObject({ kind: "snapshot" });
		expect(sub.lines().slice(0, 2)).toEqual(["old 1", "old 2"]);
		sub.leave();
	});

	test("a flood yields skipped instead of the excess", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver, { clock: () => 5000 });
		const sub = collect(hub, input());
		await sleep(30);
		const total = LOG_LIMITS.MAX_LINES_PER_SEC + 700;
		for (let n = 0; n < total; n++)
			f.processes[0]?.emit({ stream: "stdout", at: 6000 + n, text: `l${n}` });
		await sleep(40);
		const delivered = sub.events
			.filter((e) => e.kind === "lines")
			.flatMap((e) => (e.kind === "lines" ? e.lines : []));
		expect(delivered).toHaveLength(LOG_LIMITS.MAX_LINES_PER_SEC);
		const skipped = sub.events.filter((e) => e.kind === "skipped");
		expect(skipped).toEqual([{ kind: "skipped", count: 700 }]);
		sub.leave();
	});

	test("a container that stops sends ended, once", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver);
		const sub = collect(hub, input());
		await sleep(30);
		f.processes[0]?.emit({ stream: "stdout", at: 1, text: "bye" });
		f.processes[0]?.finish();
		await sleep(30);
		const kinds = sub.events.map((e) => e.kind);
		expect(kinds.filter((k) => k === "ended")).toHaveLength(1);
		expect(sub.events.at(-1)).toEqual({ kind: "ended", container: A });
		expect(sub.lines()).toContain("bye");
		expect(hub.feedCount).toBe(0);
		sub.leave();
	});

	test("a redeployed container of the stack is followed from its first line", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver);
		const sub = collect(hub, input());
		await sleep(30);
		f.stop(A);
		f.processes[0]?.finish();
		await sleep(20);
		f.add({ id: C, service: "web", project: "blog" });
		f.event({
			type: "container",
			action: "start",
			id: C,
			name: "blog-web-1",
			project: "blog",
			at: 1,
		});
		await sleep(30);
		expect(f.processes.map((p) => p.id)).toEqual([A, C]);
		f.processes[1]?.emit({
			stream: "stdout",
			at: 9,
			text: "hello from the new one",
		});
		await sleep(30);
		expect(sub.lines()).toContain("hello from the new one");
		// an event of another project is not followed
		f.event({
			type: "container",
			action: "start",
			id: B,
			name: "x",
			project: "other",
			at: 2,
		});
		await sleep(20);
		expect(f.processes).toHaveLength(2);
		sub.leave();
		expect(f.watching).toBe(0);
	});

	test("an unknown container ends the subscription with an error, nothing is left running", async () => {
		const f = fakeDocker([]);
		const hub = hubFor(f.driver);
		const sub = collect(hub, { containers: [A], tail: 10 });
		await sleep(30);
		expect(sub.failure).toMatchObject({ code: "NOT_FOUND" });
		expect(f.processes).toHaveLength(0);
	});

	test("every line carries the name of its container, for a stack and for explicit containers", async () => {
		const records = [
			{ id: A, service: "web", project: "blog" },
			{ id: B, service: "db", project: "blog" },
		];
		const history = {
			[A]: [{ container: A, stream: "stdout" as const, at: 1000, text: "a" }],
			[B]: [{ container: B, stream: "stdout" as const, at: 2000, text: "b" }],
		};
		const byStack = collect(
			hubFor(fakeDocker(records, history).driver),
			input(),
		);
		const byIds = collect(hubFor(fakeDocker(records, history).driver), {
			containers: [A, B],
			tail: 10,
		});
		await sleep(30);
		for (const sub of [byStack, byIds]) {
			const snap = sub.events[0];
			expect(snap?.kind === "snapshot" && snap.lines).toMatchObject([
				{ container: A, name: "blog-web-1", service: "web" },
				{ container: B, name: "blog-db-1", service: "db" },
			]);
		}
		byStack.leave();
		byIds.leave();
	});

	test("replicas of one service are told apart by their names", async () => {
		const f = fakeDocker(
			[
				{ id: A, service: "web", project: "blog", name: "blog-web-1" },
				{ id: B, service: "web", project: "blog", name: "blog-web-2" },
			],
			{
				[A]: [{ container: A, stream: "stdout", at: 1000, text: "from one" }],
				[B]: [{ container: B, stream: "stdout", at: 2000, text: "from two" }],
			},
		);
		const sub = collect(hubFor(f.driver), input());
		await sleep(30);
		const snap = sub.events[0];
		expect(snap?.kind === "snapshot" && snap.lines).toMatchObject([
			{ text: "from one", name: "blog-web-1", service: "web" },
			{ text: "from two", name: "blog-web-2", service: "web" },
		]);
		f.processes[1]?.emit({ stream: "stdout", at: 3000, text: "live two" });
		await sleep(30);
		expect(sub.events.at(-1)).toMatchObject({
			kind: "lines",
			lines: [{ text: "live two", name: "blog-web-2" }],
		});
		sub.leave();
	});

	test("leaving before the containers are resolved starts no process", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver);
		collect(hub, input()).leave();
		await sleep(30);
		expect(f.processes).toHaveLength(0);
		expect(hub.feedCount).toBe(0);
	});
});

describe("the log of a container on another box", () => {
	/** The driver of a box answers first (`started`), and its lines come some time later. */
	const onBox = (f: ReturnType<typeof fakeDocker>): DockerDriver =>
		({
			...f.driver,
			logs: (...args: Parameters<DockerDriver["logs"]>) => ({
				...f.driver.logs(...args),
				started: Promise.resolve(),
			}),
		}) as DockerDriver;
	const one = () => fakeDocker([{ id: A, service: "web", project: "blog" }]);

	test("the silence that ends the history starts at the first line, not at the answer", async () => {
		const f = one();
		const hub = new LogHub({ docker: onBox(f), primeMs: 100, batchMs: 5 });
		const sub = collect(hub, input());
		await sleep(180);
		expect(sub.events).toEqual([]);
		f.processes[0]?.emit({ stream: "stdout", at: 1, text: "late 1" });
		await sleep(50);
		f.processes[0]?.emit({ stream: "stdout", at: 2, text: "late 2" });
		await sleep(200);
		expect(sub.events[0]).toMatchObject({
			kind: "snapshot",
			lines: [{ text: "late 1" }, { text: "late 2" }],
		});
		sub.leave();
		hub.stop();
	});

	test("a box that sends no line is waited for three times as long, then the log is empty", async () => {
		const hub = new LogHub({ docker: onBox(one()), primeMs: 100, batchMs: 5 });
		const sub = collect(hub, input());
		await sleep(200);
		expect(sub.events).toEqual([]);
		await sleep(250);
		expect(sub.events).toEqual([{ kind: "snapshot", lines: [] }]);
		sub.leave();
		hub.stop();
	});

	test("a log nobody looks at is closed at once: its place on the box is free again", async () => {
		const f = one();
		const hub = hubFor(onBox(f), { graceMs: 60_000 });
		const sub = collect(hub, input());
		await sleep(30);
		sub.leave();
		await sleep(20);
		expect(f.processes[0]?.stopped).toBe(true);
		expect(hub.feedCount).toBe(0);
	});
});

describe("streamEvents", () => {
	test("a revoked session ends the stream, also while the containers are silent", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver);
		let active = true;
		const gen = streamEvents(hub, input(), {
			check: () => {
				if (!active) throw new Error("Sign in first");
			},
			recheckMs: 20,
		});
		const first = await gen.next();
		expect(first.value).toMatchObject({ kind: "snapshot" });
		active = false;
		await expect(gen.next()).rejects.toThrow("Sign in first");
		await sleep(80);
		expect(f.processes[0]?.stopped).toBe(true);
	});

	test("the client leaving (abort) stops it and gives the process up", async () => {
		const f = fakeDocker([{ id: A, service: "web", project: "blog" }]);
		const hub = hubFor(f.driver);
		const abort = new AbortController();
		const gen = streamEvents(hub, input(), {
			signal: abort.signal,
			check: () => {},
			recheckMs: 1000,
		});
		await gen.next();
		const pending = gen.next();
		abort.abort();
		expect((await pending).done).toBe(true);
		await sleep(80);
		expect(f.processes[0]?.stopped).toBe(true);
	});

	test("a failure of the subscription is thrown to the client", async () => {
		const f = fakeDocker([]);
		const hub = hubFor(f.driver);
		const gen = streamEvents(
			hub,
			{ containers: [A], tail: 5 },
			{ check: () => {}, recheckMs: 20 },
		);
		await expect(gen.next()).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
