import { PassThrough } from "node:stream";
import { LOG_LIMITS } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { SpawnStream } from "../ports.js";
import { createDockerCli } from "./cli.js";
import { CUT_MARKER, cutLongLine, type LogLineOut, readLogs } from "./logs.js";
import { parseLogLine } from "./parse.js";

const A = "a".repeat(64);
const B = "b".repeat(64);

function setup(script: Record<string, { out?: string[]; err?: string[] }>) {
	const argvs: string[][] = [];
	const kills: string[] = [];
	const spawn: SpawnStream = (_file, args) => {
		argvs.push(args);
		const id = args[args.length - 1] as string;
		const out = new PassThrough();
		const err = new PassThrough();
		let cb: ((c: number | null) => void) | null = null;
		queueMicrotask(() => {
			for (const l of script[id]?.out ?? []) out.write(`${l}\n`);
			for (const l of script[id]?.err ?? []) err.write(`${l}\n`);
			out.end();
			err.end();
			cb?.(0);
		});
		return {
			stdout: out,
			stderr: err,
			kill() {
				kills.push(id);
			},
			onExit(f) {
				cb = f;
			},
		};
	};
	const dockerExec = async () => ({ code: 0, stdout: "", stderr: "" });
	return { cli: createDockerCli(dockerExec, spawn), argvs, kills };
}

describe("parseLogLine", () => {
	test("reads an RFC 3339 nano timestamp into ms and the sub-ms rest", () => {
		expect(parseLogLine("2026-11-04T10:00:00.123456789Z hello world")).toEqual({
			at: Date.parse("2026-11-04T10:00:00.123Z"),
			ns: 456789,
			text: "hello world",
		});
	});
	test("a timestamp without fraction, an empty text and a line without a timestamp", () => {
		expect(parseLogLine("2026-11-04T10:00:00Z x")).toMatchObject({
			ns: 0,
			text: "x",
		});
		expect(parseLogLine("2026-11-04T10:00:00.5Z")).toMatchObject({
			at: Date.parse("2026-11-04T10:00:00.500Z"),
			text: "",
		});
		expect(parseLogLine("no stamp here")).toBeNull();
	});
	test("keeps leading spaces of the text after the single separator", () => {
		expect(parseLogLine("2026-11-04T10:00:00Z   indented")?.text).toBe(
			"  indented",
		);
	});
});

describe("readLogs", () => {
	test("one docker logs per container with --timestamps, --tail, RFC 3339 --since and -- before the id", async () => {
		const { cli, argvs } = setup({ [A]: {}, [B]: {} });
		const since = Date.parse("2026-11-04T09:00:00.000Z");
		await readLogs(cli, [A, B], { tail: 50, since, follow: true }, () => {})
			.done;
		expect(argvs).toEqual([
			[
				"logs",
				"--timestamps",
				"--tail",
				"50",
				"--since",
				"2026-11-04T09:00:00.000Z",
				"--follow",
				"--",
				A,
			],
			[
				"logs",
				"--timestamps",
				"--tail",
				"50",
				"--since",
				"2026-11-04T09:00:00.000Z",
				"--follow",
				"--",
				B,
			],
		]);
	});

	test("lines of two containers come out in time order, stdout and stderr kept apart", async () => {
		const { cli } = setup({
			[A]: {
				out: [
					"2026-11-04T10:00:00.100000000Z a1",
					"2026-11-04T10:00:00.300000000Z a2",
				],
			},
			[B]: {
				out: ["2026-11-04T10:00:00.200000000Z b1"],
				err: ["2026-11-04T10:00:00.250000000Z b-err"],
			},
		});
		const got: LogLineOut[] = [];
		await readLogs(cli, [A, B], { tail: 10, follow: false }, (l) => got.push(l))
			.done;
		expect(
			got.map((l) => `${l.container === A ? "A" : "B"}:${l.stream}:${l.text}`),
		).toEqual(["A:stdout:a1", "B:stdout:b1", "B:stderr:b-err", "A:stdout:a2"]);
	});

	test("two lines of one millisecond keep their order through the nanoseconds", async () => {
		const { cli } = setup({
			[A]: { out: ["2026-11-04T10:00:00.000000900Z second"] },
			[B]: { out: ["2026-11-04T10:00:00.000000100Z first"] },
		});
		const got: string[] = [];
		await readLogs(cli, [A, B], { tail: 10, follow: false }, (l) =>
			got.push(l.text),
		).done;
		expect(got).toEqual(["first", "second"]);
	});

	test("a long line is cut with a marker", async () => {
		const long = "x".repeat(LOG_LIMITS.MAX_LINE_CHARS + 500);
		expect(cutLongLine("short")).toBe("short");
		const cut = cutLongLine(long);
		expect(cut.endsWith(CUT_MARKER)).toBe(true);
		expect(cut.length).toBe(LOG_LIMITS.MAX_LINE_CHARS + CUT_MARKER.length);
		const { cli } = setup({ [A]: { out: [`2026-11-04T10:00:00Z ${long}`] } });
		const got: string[] = [];
		await readLogs(cli, [A], { tail: 1, follow: false }, (l) =>
			got.push(l.text),
		).done;
		expect(got[0]).toBe(cut);
	});

	test("hostile ids and bad numbers throw before anything starts", () => {
		const { cli, argvs } = setup({});
		for (const id of ["-rf", "a b", "$(x)", "", "a\nb"])
			expect(() =>
				readLogs(cli, [id], { tail: 1, follow: false }, () => {}),
			).toThrow();
		expect(() =>
			readLogs(cli, [A], { tail: -1, follow: false }, () => {}),
		).toThrow();
		for (const since of [Number.NaN, 9e15])
			expect(() =>
				readLogs(cli, [A], { tail: 1, since, follow: false }, () => {}),
			).toThrow();
		expect(argvs).toEqual([]);
	});

	test("stop kills the children and silences the callback", async () => {
		const { cli, kills } = setup({
			[A]: { out: ["2026-11-04T10:00:00Z late"] },
		});
		const got: string[] = [];
		const handle = readLogs(cli, [A], { tail: 1, follow: true }, (l) =>
			got.push(l.text),
		);
		handle.stop();
		await handle.done;
		expect(kills).toEqual([A]);
		expect(got).toEqual([]);
	});
});
