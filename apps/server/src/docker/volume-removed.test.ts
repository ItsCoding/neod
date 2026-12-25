import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, pipeline, Transform } from "node:stream";
import type { DockerDriver } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { VolumeFiles } from "./volume-files.js";

// A reading container that is removed from outside (`docker rm -f`) while it is read, or that falls silent. Every end
// has to come: the caller is told, nothing stays behind, and the places are free again. The order in which a
// `docker run` client says that its container is gone is not ours to know, so each is tried.

const SIZE = 4 * 1024 * 1024;
const PART = Buffer.alloc(64 * 1024, 7);
/** How long a reader may say nothing here; 60 s outside tests. */
const SILENT_MS = 200;

type Order = (stdout: PassThrough, exit: () => void) => void;
/** What the client of a removed container can do, after it has passed on a part of the file. */
const ORDERS: [string, Order][] = [
	[
		"the output ends, then the client",
		(stdout, exit) => {
			stdout.end();
			setImmediate(exit);
		},
	],
	[
		"the client ends, then the output",
		(stdout, exit) => {
			exit();
			setImmediate(() => stdout.end());
		},
	],
	[
		"both end at once",
		(stdout, exit) => {
			stdout.end();
			exit();
		},
	],
	[
		"the client ends, more comes, then the end",
		(stdout, exit) => {
			exit();
			setImmediate(() => {
				stdout.write(PART);
				stdout.end();
			});
		},
	],
	[
		"the output fails, then the client ends",
		(stdout, exit) => {
			stdout.destroy(new Error("read ECONNRESET"));
			setImmediate(exit);
		},
	],
	[
		"the client ends, then the output fails",
		(stdout, exit) => {
			exit();
			setImmediate(() => stdout.destroy(new Error("read ECONNRESET")));
		},
	],
	[
		"the output is torn down with no word",
		(stdout, exit) => {
			stdout.destroy();
			exit();
		},
	],
	[
		"the client ends and the output never does",
		(_stdout, exit) => {
			exit();
		},
	],
	["nothing more is said at all", () => {}],
];

/** A reader that says the header and a part of the file, and is then removed by `remove()`. */
function removable(order: Order, size = SIZE) {
	let remove = () => {};
	/** Whether the output is over, one way or the other: nothing of this server holds it open. */
	let over = () => false;
	const held = { killed: 0 };
	const start: DockerDriver["readVolume"] = () => {
		const stdout = new PassThrough();
		const listeners: ((code: number | null) => void)[] = [];
		let exited = false;
		const exit = () => {
			if (exited) return;
			exited = true;
			for (const listener of listeners) listener(137);
		};
		stdout.write(`NEOVOL1 FILE ${size} 1 1 1\n`);
		stdout.write(PART);
		remove = () => order(stdout, exit);
		over = () => stdout.destroyed || stdout.readableEnded;
		return {
			stdout,
			stderr: new PassThrough(),
			// the real driver ends the client and closes its output
			kill() {
				held.killed += 1;
				stdout.destroy();
				exit();
			},
			onExit(cb) {
				listeners.push(cb);
			},
		};
	};
	return { start, held, remove: () => remove(), over: () => over() };
}

let root: string;
let files: FilesService;
let read: DockerDriver["readVolume"];
let volumes: VolumeFiles;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-volume-removed-"));
	files = new FilesService({
		user: "tester",
		maxUploadBytes: 2 * SIZE,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	volumes = new VolumeFiles({
		docker: {
			volumes: async () => [{ name: "v" }] as never,
			readVolume: (spec) => read(spec),
		},
		image: () => "image",
		listMs: SILENT_MS,
		exitMs: 20,
	});
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** Both places of downloads can be taken again. */
async function placesAreFree() {
	const { start } = removable(() => {});
	read = start;
	const both = [
		await volumes.download("v", "/big"),
		await volumes.download("v", "/big"),
	];
	for (const one of both) {
		one.body.on("error", () => {});
		await one.abort();
	}
}

type Into = Parameters<VolumeFiles["copyOut"]>[1];

/** The writer of the real-host test: the stream goes through one of the caller's own on its way. */
const wrapped = (whenHere: () => void): Into => ({
	maxUploadBytes: files.maxUploadBytes,
	stat: (path) => files.stat(path),
	upload: (input) => {
		let here = false;
		const gate = new Transform({
			transform(chunk, _encoding, done) {
				if (!here) {
					here = true;
					whenHere();
				}
				done(null, chunk);
			},
		});
		pipeline(input.stream, gate, () => {});
		return files.upload({ ...input, stream: gate });
	},
});

/** The writer as it is: the reader is removed once the writer has made its temporary file. */
const plain = (whenHere: () => void): Into => ({
	maxUploadBytes: files.maxUploadBytes,
	stat: (path) => files.stat(path),
	upload: (input) => {
		const written = files.upload(input);
		const look = setInterval(() => {
			if (readdirSync(root).length === 0) return;
			clearInterval(look);
			whenHere();
		}, 5);
		return written.finally(() => clearInterval(look));
	},
});

describe.each(ORDERS)("a reader that is removed: %s", (_what, order) => {
	test.each([
		["as it is", plain],
		["wrapped in a stream of the caller's", wrapped],
	])(
		"a copy, the writer %s, ends and leaves nothing",
		async (_how, into) => {
			const reader = removable(order);
			read = reader.start;
			await expect(
				volumes.copyOut(
					{ volume: "v", path: "/big", dir: "/", name: "big" },
					into(reader.remove),
				),
			).rejects.toThrow("nothing was copied");
			await expect.poll(() => readdirSync(root)).toEqual([]);
			await expect.poll(reader.over).toBe(true);
			await placesAreFree();
		},
		5_000,
	);

	test("a download ends with an error", async () => {
		const reader = removable(order);
		read = reader.start;
		const download = await volumes.download("v", "/big");
		const taken = (async () => {
			let got = 0;
			for await (const chunk of download.body) {
				if (got === 0) reader.remove();
				got += chunk.length;
			}
		})();
		await expect(taken).rejects.toThrow();
		await placesAreFree();
	}, 5_000);

	test("a player's piece ends with an error", async () => {
		const reader = removable(order);
		read = reader.start;
		const piece = await volumes.view(
			"v",
			"/big",
			{ size: SIZE, version: "1.1.1" },
			{ start: 0, size: SIZE },
		);
		const taken = (async () => {
			let got = 0;
			for await (const chunk of piece.body) {
				if (got === 0) reader.remove();
				got += chunk.length;
			}
		})();
		await expect(taken).rejects.toThrow();
		await piece.abort();
	}, 5_000);

	test("a text is refused", async () => {
		// small enough to be opened as a text
		const reader = removable(order, 1024 * 1024);
		read = reader.start;
		volumes = new VolumeFiles({
			docker: {
				volumes: async () => [{ name: "v" }] as never,
				readVolume: (spec) => {
					const child = read(spec);
					setImmediate(reader.remove);
					return child;
				},
			},
			image: () => "image",
			listMs: SILENT_MS,
			exitMs: 20,
		});
		await expect(volumes.text("v", "/small")).rejects.toThrow();
	}, 5_000);
});

// A writer that takes its time is not a reader that says nothing: the clock runs only while the reader is waited for.
test("a copy into a folder that stalls longer than a reader may be silent is not broken off", async () => {
	const parts = 8;
	read = () => {
		const stdout = new PassThrough();
		const listeners: ((code: number | null) => void)[] = [];
		stdout.write(`NEOVOL1 FILE ${PART.length * parts} 1 1 1\n`);
		let left = parts;
		const send = () => {
			if (left-- === 0) return void stdout.end();
			stdout.write(PART, () => {});
			setImmediate(send);
		};
		setImmediate(send);
		stdout.once("end", () => {
			for (const listener of listeners) listener(0);
		});
		return {
			stdout,
			stderr: new PassThrough(),
			kill() {},
			onExit(cb) {
				listeners.push(cb);
			},
		};
	};
	let stalled = false;
	const slow: Into = {
		maxUploadBytes: files.maxUploadBytes,
		stat: (path) => files.stat(path),
		upload: (input) => {
			const late = new Transform({
				transform(chunk, _encoding, done) {
					if (stalled) return done(null, chunk);
					stalled = true;
					setTimeout(done, 3 * SILENT_MS, null, chunk);
				},
			});
			pipeline(input.stream, late, () => {});
			return files.upload({ ...input, stream: late });
		},
	};
	await expect(
		volumes.copyOut({ volume: "v", path: "/big", dir: "/", name: "big" }, slow),
	).resolves.toMatchObject({ size: PART.length * parts });
}, 10_000);
