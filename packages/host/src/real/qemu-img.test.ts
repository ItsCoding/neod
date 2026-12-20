import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import {
	convertArgs,
	createConvertImage,
	parseProgress,
	type SpawnProcess,
} from "./qemu-img.js";

describe("convertArgs", () => {
	test.each([
		["vhdx", ["-O", "vhdx", "-o", "subformat=dynamic"]],
		["vmdk", ["-O", "vmdk", "-o", "subformat=streamOptimized"]],
		["raw", ["-O", "raw"]],
		["qcow2-compressed", ["-O", "qcow2", "-c"]],
	] as const)(
		"%s: exact argv, the source format is named, never guessed",
		(format, out) => {
			expect(
				convertArgs("/s/disk.img", "/d/out.part", format, "qcow2"),
			).toEqual([
				"convert",
				"-p",
				"-f",
				"qcow2",
				...out,
				"--",
				"/s/disk.img",
				"/d/out.part",
			]);
		},
	);

	test("a raw source is read as raw", () => {
		expect(convertArgs("/s/d", "/d/o", "vmdk", "raw").slice(0, 4)).toEqual([
			"convert",
			"-p",
			"-f",
			"raw",
		]);
	});

	test.each([
		["relative/in", "/d/o"],
		["/s/in", "relative/out"],
		["/s/in\nx", "/d/o"],
		["/s/in", "/d/o\0"],
		["-f", "/d/o"],
	])("the paths %j and %j are refused", (src, dst) => {
		expect(() => convertArgs(src, dst, "raw", "qcow2")).toThrow(/path/);
	});

	test("an unknown format or source format is refused", () => {
		expect(() => convertArgs("/a", "/b", "evil" as never, "qcow2")).toThrow(
			/format/,
		);
		expect(() => convertArgs("/a", "/b", "raw", "vpc" as never)).toThrow(
			/format/,
		);
	});
});

describe("parseProgress", () => {
	test("takes the last percentage of what qemu-img printed", () => {
		expect(
			parseProgress("    (0.00/100%)\r    (12.50/100%)\r    (37.25/100%)"),
		).toBe(37.25);
		expect(parseProgress("    (100.00/100%)")).toBe(100);
	});
	test("no percentage, no answer", () => {
		expect(parseProgress("")).toBeNull();
		expect(parseProgress("some other line")).toBeNull();
	});
});

function fakeProcess(
	script: (p: {
		stdout: PassThrough;
		stderr: PassThrough;
		exit: (code: number) => void;
	}) => void,
) {
	const calls: { file: string; args: string[] }[] = [];
	const spawn: SpawnProcess = (file, args) => {
		calls.push({ file, args });
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const events = new EventEmitter();
		queueMicrotask(() =>
			script({
				stdout,
				stderr,
				exit: (code) => {
					stdout.end();
					stderr.end();
					events.emit("close", code);
				},
			}),
		);
		return Object.assign(events, { stdout, stderr, kill: () => {} }) as never;
	};
	return { spawn, calls };
}

describe("createConvertImage", () => {
	test("runs qemu-img with the argv, reports the progress, resolves on exit 0", async () => {
		const { spawn, calls } = fakeProcess(({ stdout, exit }) => {
			stdout.write("    (10.00/100%)\r");
			stdout.write("    (55.00/100%)\r");
			stdout.write("    (100.00/100%)\r");
			exit(0);
		});
		const seen: number[] = [];
		await createConvertImage(spawn)(
			"/s/d.img",
			"/d/o.part",
			"vmdk",
			(p) => seen.push(p),
			{ sourceFormat: "qcow2" },
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.file).toBe("qemu-img");
		expect(calls[0]?.args).toEqual(
			convertArgs("/s/d.img", "/d/o.part", "vmdk", "qcow2"),
		);
		expect(seen).toEqual([10, 55, 100]);
	});

	test("a progress figure split across two chunks is still read", async () => {
		const { spawn } = fakeProcess(({ stdout, exit }) => {
			stdout.write("    (4");
			stdout.write("2.00/100%)\r");
			exit(0);
		});
		const seen: number[] = [];
		await createConvertImage(spawn)("/s/d", "/d/o", "raw", (p) => seen.push(p));
		expect(seen).toEqual([42]);
	});

	test("a failing qemu-img rejects with its message", async () => {
		const { spawn } = fakeProcess(({ stderr, exit }) => {
			stderr.write("qemu-img: error while writing: No space left on device\n");
			exit(1);
		});
		await expect(
			createConvertImage(spawn)("/s/d", "/d/o", "raw"),
		).rejects.toThrow(/No space left on device/);
	});

	test("an aborted signal stops qemu-img and rejects", async () => {
		let killed = false;
		const { spawn } = fakeProcess(() => {});
		const controller = new AbortController();
		const pending = createConvertImage((file, args) => {
			const child = spawn(file, args);
			const kill = child.kill.bind(child);
			child.kill = ((signal?: NodeJS.Signals | number) => {
				killed = true;
				kill(signal);
				(child as unknown as { emit(e: string, c: number | null): void }).emit(
					"close",
					null,
				);
				return true;
			}) as typeof child.kill;
			return child;
		})("/s/d", "/d/o", "raw", undefined, { signal: controller.signal });
		controller.abort();
		await expect(pending).rejects.toThrow(/cancelled/);
		expect(killed).toBe(true);
		// and one that is aborted before the start never spawns
		const never = fakeProcess(() => {});
		await expect(
			createConvertImage(never.spawn)("/s/d", "/d/o", "raw", undefined, {
				signal: controller.signal,
			}),
		).rejects.toThrow(/cancelled/);
		expect(never.calls).toHaveLength(0);
	});

	test("the default source format is qcow2", async () => {
		const { spawn, calls } = fakeProcess(({ exit }) => exit(0));
		await createConvertImage(spawn)("/s/d", "/d/o", "raw");
		expect(calls[0]?.args.slice(2, 4)).toEqual(["-f", "qcow2"]);
	});
});
