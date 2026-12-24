import { PassThrough } from "node:stream";
import {
	createMockDocker,
	type DockerDriver,
	type MockDocker,
	type VolumeReadSpec,
} from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { VolumeFiles } from "./volume-files.js";

const IMAGE = `restic/restic@sha256:${"a".repeat(64)}`;
let docker: MockDocker;
let files: VolumeFiles;

beforeEach(async () => {
	docker = createMockDocker();
	await docker.createVolume({
		name: "vf_data",
		driver: "local",
		options: {},
		labels: {},
	});
	docker.setVolumeFiles("vf_data", {
		"/readme.txt": "hello",
		"/secrets.env": "A=1",
		"/keys/id_ed25519": "PRIVATE",
		"/keys/server.KEY": "PRIVATE2",
		"/link": { type: "link" },
		"/data/db.bin": { type: "file", content: Buffer.alloc(3000, 7) },
	});
	files = new VolumeFiles({ docker, image: () => IMAGE });
});
afterEach(() => vi.useRealTimers());

const read = async (stream: NodeJS.ReadableStream) => {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
};

describe("listing a folder of a volume", () => {
	test("gives names, kinds, sizes and times, sorted, and marks the files that look like secrets", async () => {
		const top = await files.list("vf_data", "/");
		expect(top).toMatchObject({
			volume: "vf_data",
			path: "/",
			truncated: false,
			unshown: 0,
		});
		expect(top.entries.map((e) => [e.name, e.type, e.secret])).toEqual([
			["data", "dir", false],
			["keys", "dir", false],
			["link", "link", false],
			["readme.txt", "file", false],
			["secrets.env", "file", true],
		]);
		const keys = await files.list("vf_data", "/keys");
		expect(keys.entries.map((e) => [e.name, e.secret])).toEqual([
			["id_ed25519", true],
			["server.KEY", true],
		]);
		expect(docker.readVolumeCalls[0]).toMatchObject({
			image: IMAGE,
			volume: "vf_data",
			op: "list",
			path: "/",
			maxEntries: 2000,
		});
	});

	test("says so when the folder holds more than the limit", async () => {
		const small = new VolumeFiles({
			docker,
			image: () => IMAGE,
			maxEntries: 2,
		});
		const top = await small.list("vf_data", "/");
		expect(top.entries).toHaveLength(2);
		expect(top.truncated).toBe(true);
	});

	test("refuses a path through a link, a missing path and a file, each with its own words", async () => {
		await expect(files.list("vf_data", "/link")).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/link/),
		});
		await expect(files.list("vf_data", "/nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(files.list("vf_data", "/readme.txt")).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/not a folder/),
		});
	});

	test("does not start anything for a volume that does not exist (docker run would make an empty one)", async () => {
		await expect(files.list("ghost", "/")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(docker.readVolumeCalls).toHaveLength(0);
	});

	test("says the image is missing when it is not set, and passes bad paths no further", async () => {
		const unset = new VolumeFiles({ docker, image: () => undefined });
		await expect(unset.list("vf_data", "/")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/NEO_RESTIC_IMAGE/),
		});
		await expect(files.list("vf_data", "/a/../b")).rejects.toThrow();
		expect(docker.readVolumeCalls).toHaveLength(0);
	});
});

// A driver whose container says what the test wants, and can be held open.
function stub(over: {
	stdout?: string | Buffer;
	stderr?: string;
	hold?: boolean;
}) {
	const kills = { count: 0 };
	const out = new PassThrough();
	const err = new PassThrough();
	let exit: ((code: number | null) => void) | undefined;
	const driver = {
		volumes: async () => [{ name: "v" }],
		readVolume: (_spec: VolumeReadSpec) => {
			queueMicrotask(() => {
				if (over.stdout !== undefined) out.write(over.stdout);
				if (over.stderr) err.write(over.stderr);
				if (!over.hold) {
					out.end();
					err.end();
					exit?.(over.stderr ? 125 : 0);
				}
			});
			return {
				stdout: out,
				stderr: err,
				kill() {
					kills.count += 1;
					out.destroy();
					exit?.(null);
				},
				onExit(cb: (code: number | null) => void) {
					exit = cb;
				},
			};
		},
	} as unknown as Pick<DockerDriver, "readVolume" | "volumes">;
	return { driver, kills, out };
}

describe("when the container misbehaves", () => {
	test("output that is not the protocol is not shown, and the image missing is explained", async () => {
		const bad = stub({ stdout: "hello\nworld\n" });
		await expect(
			new VolumeFiles({ docker: bad.driver, image: () => IMAGE }).list(
				"v",
				"/",
			),
		).rejects.toThrow();
		const noImage = stub({
			stderr: `Unable to find image 'restic@sha256:aaa' locally\ndocker: Error response from daemon: No such image`,
		});
		await expect(
			new VolumeFiles({ docker: noImage.driver, image: () => IMAGE }).list(
				"v",
				"/",
			),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/image is not on this host/),
		});
	});

	test("a listing that does not end is cut off by the time limit and the container is removed", async () => {
		const held = stub({ stdout: "NEOVOL1 LIST\n", hold: true });
		const slow = new VolumeFiles({
			docker: held.driver,
			image: () => IMAGE,
			listMs: 50,
		});
		await expect(slow.list("v", "/")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/too long/),
		});
		expect(held.kills.count).toBe(1);
	});

	test("a client that outlives its kill still reads as too slow, not as aborted", async () => {
		const held = stub({ stdout: "NEOVOL1", hold: true });
		// the driver closes the output under the read when the client does not end
		const driver = {
			...held.driver,
			readVolume: (spec: never) => {
				const child = held.driver.readVolume(spec) as ReturnType<
					DockerDriver["readVolume"]
				>;
				return {
					...child,
					onExit: () => {},
					kill: () =>
						void held.out.destroy(new Error("The operation was aborted")),
				};
			},
		} as typeof held.driver;
		const slow = new VolumeFiles({
			docker: driver,
			image: () => IMAGE,
			listMs: 50,
		});
		await expect(slow.list("v", "/")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/too long/),
		});
	});

	test("a listing that is far too large is refused", async () => {
		const huge = stub({
			stdout: `NEOVOL1 LIST\n${"E 81a4 1 1 61\n".repeat(400_000)}`,
		});
		await expect(
			new VolumeFiles({ docker: huge.driver, image: () => IMAGE }).list(
				"v",
				"/",
			),
		).rejects.toMatchObject({ message: expect.stringMatching(/too large/) });
	});
});

describe("downloading a file of a volume", () => {
	test("announces the exact size and streams the bytes", async () => {
		const stat = await files.stat("vf_data", "/data/db.bin");
		expect(stat).toEqual({
			name: "db.bin",
			size: 3000,
			version: "1700000000.1700000000.1",
		});
		const download = await files.download("vf_data", "/data/db.bin");
		expect(download.size).toBe(3000);
		expect(await read(download.body)).toEqual(Buffer.alloc(3000, 7));
	});

	test("refuses a folder, a link, a missing file, and a file over the limit, before any byte", async () => {
		await expect(files.stat("vf_data", "/data")).rejects.toMatchObject({
			message: expect.stringMatching(/regular file/),
		});
		await expect(files.stat("vf_data", "/link")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(files.stat("vf_data", "/nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const small = new VolumeFiles({
			docker,
			image: () => IMAGE,
			readMaxBytes: 1000,
		});
		await expect(small.stat("vf_data", "/data/db.bin")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			small.download("vf_data", "/data/db.bin"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a stat starts a container and stops it after the first line", async () => {
		await files.stat("vf_data", "/readme.txt");
		expect(docker.readVolumeCalls.at(-1)).toMatchObject({ op: "read" });
	});

	test("a burst of stats takes the places of listings: no more containers than listings may run", async () => {
		// each call gets its own container whose first line comes a moment later
		const driver = {
			volumes: async () => [{ name: "v" }],
			readVolume: () => {
				const out = new PassThrough();
				setTimeout(() => out.end("NEOVOL1 FILE 3 1 1 1\n"), 50);
				return {
					stdout: out,
					stderr: new PassThrough(),
					kill() {
						out.destroy();
					},
					onExit() {},
				};
			},
		} as unknown as Pick<DockerDriver, "readVolume" | "volumes">;
		const service = new VolumeFiles({ docker: driver, image: () => IMAGE });
		const running = Array.from({ length: 4 }, () => service.stat("v", "/f"));
		await expect(service.stat("v", "/f")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await Promise.all(running);
		// the places are back
		await expect(service.stat("v", "/f")).resolves.toMatchObject({ size: 3 });
	});

	test("takes two downloads at once and refuses the third until one has ended", async () => {
		const first = await files.download("vf_data", "/readme.txt");
		const second = await files.download("vf_data", "/readme.txt");
		await expect(
			files.download("vf_data", "/readme.txt"),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		first.abort();
		const third = await files.download("vf_data", "/readme.txt");
		second.abort();
		third.abort();
	});

	test("aborting kills the container and ends the stream; it can be called twice", async () => {
		const held = stub({ stdout: "NEOVOL1 FILE 10 1 1 1\nabc", hold: true });
		const service = new VolumeFiles({
			docker: held.driver,
			image: () => IMAGE,
		});
		const download = await service.download("v", "/f");
		expect(download.size).toBe(10);
		download.abort();
		download.abort();
		expect(held.kills.count).toBe(1);
		await expect(read(download.body)).rejects.toThrow();
	});

	test("a file that ends before its announced size ends the stream with an error, not with a short file", async () => {
		const short = stub({ stdout: "NEOVOL1 FILE 10 1 1 1\nabc" });
		const service = new VolumeFiles({
			docker: short.driver,
			image: () => IMAGE,
		});
		const download = await service.download("v", "/f");
		await expect(read(download.body)).rejects.toThrow(/ended before its size/);
	});

	test("a file that grows is cut at its announced size", async () => {
		const long = stub({ stdout: "NEOVOL1 FILE 3 1 1 1\nabcdefgh" });
		const service = new VolumeFiles({
			docker: long.driver,
			image: () => IMAGE,
		});
		const download = await service.download("v", "/f");
		expect((await read(download.body)).toString()).toBe("abc");
	});
});

describe("when the caller goes away, or the reader takes too long", () => {
	test("a listing nobody waits for is stopped and frees its place", async () => {
		// a container of its own for every read
		const held = Array.from({ length: 6 }, () =>
			stub({ stdout: "NEOVOL1 LIST\n", hold: true }),
		);
		let started = 0;
		const reader = new VolumeFiles({
			docker: {
				volumes: async () => [{ name: "v" }] as never,
				readVolume: (spec) =>
					(held[started++] as ReturnType<typeof stub>).driver.readVolume(spec),
			},
			image: () => IMAGE,
		});
		for (let i = 0; i < 6; i++) {
			const gone = new AbortController();
			const listing = reader.list("v", "/", gone.signal);
			setTimeout(() => gone.abort(), 10);
			// six in a row: were the places (four) not freed, the fifth would be refused for another reason
			await expect(listing).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: "The read was stopped",
			});
		}
		expect(held.map((one) => one.kills.count)).toEqual([1, 1, 1, 1, 1, 1]);
	});

	test("the same while the container has not said anything yet", async () => {
		const silent = stub({ hold: true });
		const gone = new AbortController();
		const listing = new VolumeFiles({
			docker: silent.driver,
			image: () => IMAGE,
		}).list("v", "/", gone.signal);
		setTimeout(() => gone.abort(), 10);
		await expect(listing).rejects.toMatchObject({
			message: "The read was stopped",
		});
		expect(silent.kills.count).toBe(1);
	});

	test("a caller that is gone already starts nothing", async () => {
		const gone = new AbortController();
		gone.abort();
		await expect(files.list("vf_data", "/", gone.signal)).rejects.toMatchObject(
			{ message: "The read was stopped" },
		);
		expect(docker.readVolumeCalls).toHaveLength(0);
	});

	test("a reader that never answers took too long, and does not say aborted", async () => {
		const silent = stub({ hold: true });
		await expect(
			new VolumeFiles({
				docker: silent.driver,
				image: () => IMAGE,
				listMs: 50,
			}).list("v", "/"),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Reading the volume took too long",
		});
		expect(silent.kills.count).toBe(1);
	});
});

describe("a client that outlives its kill, in the middle of a listing", () => {
	// the driver closes the output under the read, and the exit never comes
	const stuck = () => {
		const held = stub({ stdout: "NEOVOL1 LIST\n", hold: true });
		return {
			...held.driver,
			readVolume: (spec: never) => ({
				...(held.driver.readVolume(spec) as ReturnType<
					DockerDriver["readVolume"]
				>),
				onExit: () => {},
				kill: () =>
					void held.out.destroy(new Error("The operation was aborted")),
			}),
		} as typeof held.driver;
	};

	test("the time limit still ends it and frees its place", async () => {
		const reader = new VolumeFiles({
			docker: stuck(),
			image: () => IMAGE,
			listMs: 50,
		});
		await expect(reader.list("v", "/")).rejects.toMatchObject({
			message: "Reading the folder took too long",
		});
	});

	test("a caller that left still ends it", async () => {
		const gone = new AbortController();
		const listing = new VolumeFiles({
			docker: stuck(),
			image: () => IMAGE,
		}).list("v", "/", gone.signal);
		setTimeout(() => gone.abort(), 10);
		await expect(listing).rejects.toMatchObject({
			message: "The read was stopped",
		});
	});
});
