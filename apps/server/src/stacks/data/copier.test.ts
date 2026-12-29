import { createMockDocker, type RunOnceSpec, runOnceArgv } from "@neo/host";
import { beforeEach, describe, expect, test } from "vitest";
import { COPY_REFUSED, DataCopier } from "./copier.js";

// How the program that copies an app's data is run: what it is given, what is heard of it, and what is not.

const docker = createMockDocker();
let lines: string[] = [];
let code = 0;
const copier = () =>
	new DataCopier({
		docker: {
			containers: docker.containers.bind(docker),
			containerAction: docker.containerAction.bind(docker),
			runOnce: async (spec) => {
				calls.push(spec);
				for (const line of lines) spec.onLine?.(line);
				return { code };
			},
		},
		image: async () => "sha256:worker",
	});
const calls: RunOnceSpec[] = [];
const from = { type: "volume", source: "shop_data" } as const;
const to = { type: "bind", source: "/srv/disks/disk1/x" } as const;
const done = '{"event":"done","files":3,"bytes":70}';
beforeEach(() => {
	calls.length = 0;
	lines = [done];
	code = 0;
});

describe("the container", () => {
	test("as Docker is really asked: what is mounted below a folder is not in it", async () => {
		await copier().copy(
			to,
			{ ...to, source: "/srv/disks/disk2/x" },
			{
				jobId: "abc123def456",
			},
		);
		const mounts = runOnceArgv(calls[0] as RunOnceSpec).argv.filter((a) =>
			a.startsWith("type="),
		);
		expect(mounts).toEqual([
			"type=bind,source=/srv/disks/disk1/x,target=/from,readonly,bind-recursive=disabled",
			"type=bind,source=/srv/disks/disk2/x,target=/to,bind-recursive=disabled",
		]);
	});

	test("has no network, sees the two places alone and may write only the new one", async () => {
		expect(await copier().copy(from, to, { jobId: "abc123def456" })).toEqual({
			files: 3,
			bytes: 70,
		});
		const [call] = calls;
		expect(call).toMatchObject({
			image: "sha256:worker",
			network: "none",
			user: "0:0",
			mounts: [
				{ ...from, target: "/from", readOnly: true },
				{ ...to, target: "/to", readOnly: false },
			],
		});
		// rights about files, and none about the machine
		expect(call?.confined?.rights).not.toContain("SYS_ADMIN");
		expect(call?.confined?.rights).not.toContain("MKNOD");
	});

	test("that only looks may write nothing at all", async () => {
		await copier().survey(from, { jobId: "a" });
		await copier().compare(from, to, { jobId: "a" });
		for (const call of calls) {
			expect(call.mounts.every((m) => m.readOnly)).toBe(true);
			expect(call.confined?.rights).toEqual(["DAC_READ_SEARCH"]);
		}
	});

	test("deletes one folder by its name, never a path", async () => {
		await copier().remove("/srv/x", "-rf", { jobId: "a" });
		expect(calls[0]?.args.slice(-2)).toEqual(["remove", "-rf"]);
		for (const name of ["..", ".", "a/b", "", "a\nb"])
			await expect(
				copier().remove("/srv/x", name, { jobId: "a" }),
			).rejects.toThrow("not the name of a folder");
		expect(calls).toHaveLength(1);
	});
});

describe("what is heard of it", () => {
	test("counts; a line that is none of its own is dropped, not logged", async () => {
		const heard: number[] = [];
		const log: string[] = [];
		lines = [
			"secret-name.txt: permission denied",
			'{"event":"progress","files":1,"bytes":10,"name":"secret-name.txt"}',
			done,
		];
		await copier().copy(from, to, {
			jobId: "a",
			onProgress: (c) => heard.push(c.bytes),
			log: (line) => log.push(line),
		});
		expect(heard).toEqual([10]);
		expect(log).toEqual([]);
	});

	test("each refusal has a sentence, and names no file", async () => {
		code = 1;
		for (const [reason, sentence] of Object.entries(COPY_REFUSED)) {
			lines = [`{"event":"error","code":"${reason}","path":"/from/secret"}`];
			await expect(copier().copy(from, to, { jobId: "a" })).rejects.toThrow(
				sentence,
			);
		}
	});

	test("an end without an answer is no success", async () => {
		for (const [said, ended] of [
			[[], 0],
			[[done], 137],
		] as const) {
			lines = [...said];
			code = ended;
			await expect(copier().copy(from, to, { jobId: "a" })).rejects.toThrow(
				"stopped without an answer",
			);
		}
	});
});
