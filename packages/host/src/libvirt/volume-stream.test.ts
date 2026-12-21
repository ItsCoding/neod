import { PassThrough } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import type { HostExec, SpawnStream } from "../ports.js";
import { createVirsh } from "./virsh.js";
import { createVolumeStream } from "./volume-stream.js";

interface FakeChild {
	file: string;
	args: string[];
	opts: Parameters<SpawnStream>[2];
	stdout: PassThrough;
	stderr: PassThrough;
	stdin: PassThrough;
	killed: boolean;
	exit(code: number | null): void;
}

function fakeSpawn() {
	const children: FakeChild[] = [];
	const spawn: SpawnStream = (file, args, opts) => {
		let exitCb: ((code: number | null) => void) | null = null;
		const child: FakeChild = {
			file,
			args,
			opts,
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			killed: false,
			exit(code) {
				child.stdout.end();
				child.stderr.end();
				exitCb?.(code);
			},
		};
		children.push(child);
		return {
			stdout: child.stdout,
			stderr: child.stderr,
			...(opts?.stdin ? { stdin: child.stdin } : {}),
			kill() {
				child.killed = true;
				child.exit(null);
			},
			onExit(cb) {
				exitCb = cb;
			},
		};
	};
	return { spawn, children };
}

const noExec: HostExec = async () => {
	throw new Error("exec must not run");
};

function setup(exec: HostExec = noExec) {
	const { spawn, children } = fakeSpawn();
	const streams = createVolumeStream({
		virshSpawn: spawn,
		virsh: createVirsh(exec),
	});
	return { streams, children };
}

describe("readVolume", () => {
	test("spawns vol-download to stdout without --sparse and resolves on exit 0", async () => {
		const { streams, children } = setup();
		const stream = streams.readVolume("neo-vms", "a-disk0.qcow2");
		const child = children[0];
		expect(child?.file).toBe("virsh");
		expect(child?.args).toEqual([
			"-q",
			"-c",
			"qemu:///system",
			"vol-download",
			"--pool",
			"neo-vms",
			"--vol",
			"a-disk0.qcow2",
			"--file",
			"/dev/stdout",
		]);
		expect(child?.opts).toMatchObject({ stderr: true, stdin: false });
		child?.stdout.write("hello");
		const received: Buffer[] = [];
		stream.stdout?.on("data", (c: Buffer) => received.push(c));
		child?.exit(0);
		await stream.done;
		expect(Buffer.concat(received).toString()).toBe("hello");
	});

	test("a failing virsh rejects done with its message, cut to 4 KiB", async () => {
		const { streams, children } = setup();
		const stream = streams.readVolume("neo-vms", "x");
		children[0]?.stderr.write("error: cannot receive data from volume x\n");
		children[0]?.exit(1);
		await expect(stream.done).rejects.toMatchObject({
			message: "cannot receive data from volume x",
		});

		const second = streams.readVolume("neo-vms", "y");
		children[1]?.stderr.write(`error: ${"z".repeat(10_000)}\n`);
		children[1]?.exit(1);
		const error = await second.done.catch((e: Error) => e);
		expect((error as Error).message.length).toBeLessThanOrEqual(4096);
	});

	test("a missing volume is NOT_FOUND", async () => {
		const { streams, children } = setup();
		const stream = streams.readVolume("neo-vms", "gone.qcow2");
		children[0]?.stderr.write(
			"error: Storage volume not found: no storage vol\n",
		);
		children[0]?.exit(1);
		await expect(stream.done).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("kill() kills the child and done rejects with UNAVAILABLE", async () => {
		const { streams, children } = setup();
		const stream = streams.readVolume("neo-vms", "a.qcow2");
		stream.kill();
		expect(children[0]?.killed).toBe(true);
		await expect(stream.done).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("an exit without a code (the program never ran) is a failure", async () => {
		const { streams, children } = setup();
		const stream = streams.readVolume("neo-vms", "a.qcow2");
		children[0]?.exit(null);
		await expect(stream.done).rejects.toMatchObject({ code: "INTERNAL" });
	});

	test.each(["../x", "a,b", "a b", "-x", ""])(
		"the volume name %j is refused before anything is spawned",
		(name) => {
			const { streams, children } = setup();
			expect(() => streams.readVolume("neo-vms", name)).toThrowError(
				expect.objectContaining({ code: "INVALID" }),
			);
			expect(() => streams.writeVolume("neo-vms", name)).toThrowError(
				expect.objectContaining({ code: "INVALID" }),
			);
			expect(children).toHaveLength(0);
		},
	);

	test("an unknown pool is refused before anything is spawned", () => {
		const { streams, children } = setup();
		expect(() => streams.readVolume("/etc" as never, "a.qcow2")).toThrowError(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(children).toHaveLength(0);
	});
});

describe("writeVolume", () => {
	test("spawns vol-upload from stdin and exposes the child's stdin", async () => {
		const { streams, children } = setup();
		const stream = streams.writeVolume("neo-vms", "r-disk0.qcow2");
		expect(children[0]?.args).toEqual([
			"-q",
			"-c",
			"qemu:///system",
			"vol-upload",
			"--pool",
			"neo-vms",
			"--vol",
			"r-disk0.qcow2",
			"--file",
			"/dev/stdin",
		]);
		expect(children[0]?.opts).toMatchObject({ stderr: true, stdin: true });
		expect(stream.stdin).toBeDefined();
		const seen: Buffer[] = [];
		children[0]?.stdin.on("data", (c: Buffer) => seen.push(c));
		stream.stdin?.write("abc");
		stream.stdin?.end();
		await new Promise((r) => setTimeout(r, 5));
		expect(Buffer.concat(seen).toString()).toBe("abc");
		children[0]?.exit(0);
		await stream.done;
	});
});

describe("volumeLength", () => {
	const exec = (
		outputs: Record<string, { code: number; stdout: string; stderr: string }>,
	) => {
		const calls: string[][] = [];
		const run: HostExec = async (_file, args) => {
			calls.push(args);
			const key = args[2] ?? "";
			return outputs[key] ?? { code: 0, stdout: "", stderr: "" };
		};
		return { run, calls };
	};

	test("refreshes the pool and parses the Physical line", async () => {
		const { run, calls } = exec({
			"vol-info": {
				code: 0,
				stdout:
					"Name:           a.qcow2\nType:           file\nCapacity:       67108864 bytes\nAllocation:     200704 bytes\nPhysical:       12345 bytes\n",
				stderr: "",
			},
		});
		const { streams } = setup(run);
		await expect(streams.volumeLength("neo-vms", "a.qcow2")).resolves.toBe(
			12345,
		);
		expect(calls[0]).toEqual([
			"-c",
			"qemu:///system",
			"pool-refresh",
			"--pool",
			"neo-vms",
		]);
		expect(calls[1]).toEqual([
			"-c",
			"qemu:///system",
			"vol-info",
			"--pool",
			"neo-vms",
			"--vol",
			"a.qcow2",
			"--bytes",
			"--physical",
		]);
	});

	test("NOT_FOUND when the volume is missing", async () => {
		const { run } = exec({
			"vol-info": {
				code: 1,
				stdout: "",
				stderr:
					"error: failed to get vol 'x'\nerror: Storage volume not found: no storage vol with matching name 'x'\n",
			},
		});
		const { streams } = setup(run);
		await expect(streams.volumeLength("neo-vms", "x")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a reply without the Physical line is an error, not zero", async () => {
		const { run } = exec({
			"vol-info": { code: 0, stdout: "Name: a\n", stderr: "" },
		});
		const { streams } = setup(run);
		await expect(streams.volumeLength("neo-vms", "a.qcow2")).rejects.toThrow();
	});

	test("a hostile name never reaches virsh", async () => {
		const spy = vi.fn(noExec);
		const { streams } = setup(spy);
		await expect(streams.volumeLength("neo-vms", "../x")).rejects.toMatchObject(
			{
				code: "INVALID",
			},
		);
		expect(spy).not.toHaveBeenCalled();
	});
});
