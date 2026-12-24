import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, Transform } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { VolumeFiles } from "../../apps/server/src/docker/volume-files.js";
import { createLocalExecutor } from "../../apps/server/src/files/executor.js";
import { FilesService } from "../../apps/server/src/files/service.js";
import {
	VOLUME_BROWSER_LABEL,
	VOLUME_PROTOCOL,
	VOLUME_READ_SCRIPT,
	volumeReadArgs,
} from "../../packages/host/src/docker/volume-read.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import { VOLUME_IMAGE_MISSING } from "../../packages/shared/src/index.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	ensureDockerHost,
	innerDocker,
	TEST_IMAGES,
} from "./docker-host.js";
import { run, runAsync, skipRealHost } from "./helpers.js";

// The reading of a Docker volume against Docker itself: the script in the backup tool's image (busybox applets), the
// read-only mount, and that no container stays behind. The unit tests run against a mock that imitates the script.

const MINUTES = 60_000;
const MIB = 1024 * 1024;
const VOLUME = "neo-t-volread";
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const IMAGE = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";

// names with a space, quotes, a line break and bytes that are no text; hidden files; links out, to a folder and through
// one; a pipe; an empty file; a file nobody may read; more entries than a listing holds; a large file
const FILL = `
set -e
cd /v
echo plain > notes.txt
: > 'with space'
: > "quote'\\"name"
: > "$(printf 'line\\nbreak')"
: > "$(printf 'bad\\377name')"
: > .hidden
: > ..dots
: > empty
ln -s /etc/passwd passwd-link
mkdir folder
echo in > folder/inner
ln -s folder folder-link
mkfifo pipe
printf secret > locked
chown 1000:1000 locked
chmod 000 locked
mkdir many
i=0
while [ "$i" -lt 2001 ]; do : > "many/f$i"; i=$((i+1)); done
dd if=/dev/urandom of=big bs=1M count=300 2>/dev/null
`;

/** The reading containers there are now. */
const readers = (): string =>
	innerDocker([
		"ps",
		"-aq",
		"--filter",
		`label=${VOLUME_BROWSER_LABEL}=1`,
	]).trim();

/** Waits until a reading container is there; fails where none ever appears. */
const aReader = () =>
	expect.poll(readers, { timeout: 60_000, interval: 100 }).not.toBe("");

/** The reading containers that are still there, after waiting up to ten seconds for there to be none. */
async function readersLeft(): Promise<string> {
	const deadline = Date.now() + 10_000;
	while (readers() !== "" && Date.now() < deadline)
		await new Promise((resolve) => setTimeout(resolve, 250));
	return readers();
}

const timed = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
	const from = Date.now();
	const answer = await call();
	process.stdout.write(`volume-read: ${what} took ${Date.now() - from} ms\n`);
	return answer;
};

describe.skipIf(skipRealHost)("looking into a volume on Docker", () => {
	const driver = createRealDocker({ exec: dockerExec, spawn: dockerSpawn });
	const files = new VolumeFiles({ docker: driver, image: () => IMAGE });

	// The same driver and container, with a script that says a listing has begun and then never ends it: its container is
	// there until it is broken off, however fast or slow the machine is.
	const endless = new VolumeFiles({
		docker: createRealDocker({
			exec: dockerExec,
			spawn: (file, args, opts) =>
				dockerSpawn(
					file,
					args.map((arg) =>
						arg === VOLUME_READ_SCRIPT
							? `echo ${VOLUME_PROTOCOL} LIST; exec sleep 600`
							: arg,
					),
					opts,
				),
		}),
		image: () => IMAGE,
		// longer than the test: the time limit is not what ends the listing
		listMs: 10 * MINUTES,
	});

	beforeAll(() => {
		ensureDockerHost();
		cleanupInnerDocker();
		innerDocker(["volume", "create", VOLUME]);
		innerDocker([
			"run",
			"--rm",
			"-v",
			`${VOLUME}:/v`,
			BUSYBOX,
			"sh",
			"-c",
			FILL,
		]);
	}, 45 * MINUTES);
	afterAll(() => cleanupInnerDocker(), 5 * MINUTES);

	const contents = async (path: string) => {
		const download = await files.download(VOLUME, path);
		const hash = createHash("sha256");
		let size = 0;
		let text = "";
		for await (const chunk of download.body) {
			hash.update(chunk);
			size += chunk.length;
			if (size <= 1024) text += chunk.toString("utf8");
		}
		return { size, text, said: download.size, sha256: hash.digest("hex") };
	};

	test(
		"lists odd and hidden names, says what each entry is, and counts the names it cannot show",
		async () => {
			const top = await timed("a plain listing", () => files.list(VOLUME, "/"));
			const types = Object.fromEntries(
				top.entries.map((e) => [e.name, e.type]),
			);
			expect(types).toEqual({
				"..dots": "file",
				".hidden": "file",
				big: "file",
				empty: "file",
				folder: "dir",
				"folder-link": "link",
				locked: "file",
				many: "dir",
				"notes.txt": "file",
				"passwd-link": "link",
				pipe: "other",
				"quote'\"name": "file",
				"with space": "file",
			});
			// the name with a line break and the one that is no text
			expect(top.unshown).toBe(2);
			expect(top.truncated).toBe(false);
		},
		2 * MINUTES,
	);

	test(
		"follows no link: not out of the volume, not to a folder, not through one",
		async () => {
			for (const path of ["/passwd-link", "/folder-link/inner"]) {
				await expect(files.stat(VOLUME, path)).rejects.toThrow(/link/);
				await expect(files.download(VOLUME, path)).rejects.toThrow(/link/);
			}
			await expect(files.list(VOLUME, "/folder-link")).rejects.toThrow(/link/);
			await expect(files.stat(VOLUME, "/pipe")).rejects.toThrow(
				"not a regular file",
			);
			await expect(files.stat(VOLUME, "/nothing")).rejects.toThrow(
				"not in the volume",
			);
		},
		2 * MINUTES,
	);

	test(
		"reads an empty file, and a file of mode 000 that is not root's",
		async () => {
			expect(await contents("/empty")).toMatchObject({ size: 0, said: 0 });
			expect(await contents("/locked")).toMatchObject({
				size: 6,
				text: "secret",
			});
		},
		2 * MINUTES,
	);

	test(
		"cuts a listing of 2001 entries at 2000",
		async () => {
			const many = await timed("a listing of 2000 entries", () =>
				files.list(VOLUME, "/many"),
			);
			expect(many.entries).toHaveLength(2000);
			expect(many.truncated).toBe(true);
		},
		3 * MINUTES,
	);

	test(
		"sends a file of 300 MB whole",
		async () => {
			const there = innerDocker([
				"run",
				"--rm",
				"-v",
				`${VOLUME}:/v:ro`,
				BUSYBOX,
				"sha256sum",
				"/v/big",
			]).split(" ")[0];
			const here = await timed("a download of 300 MB", () => contents("/big"));
			expect(here.size).toBe(300 * 1024 * 1024);
			expect(here.sha256).toBe(there);
		},
		5 * MINUTES,
	);

	test(
		"leaves no container behind when a download or a listing is broken off",
		async () => {
			expect(await readersLeft()).toBe("");
			// nobody reads the 300 MB: the container cannot finish, so it is there to be broken off
			const download = await files.download(VOLUME, "/big");
			download.body.on("error", () => {});
			await aReader();
			download.abort();
			expect(await readersLeft()).toBe("");

			const leave = new AbortController();
			const listing = endless.list(VOLUME, "/", leave.signal);
			const refused = expect(listing).rejects.toThrow("stopped");
			await aReader();
			leave.abort();
			await refused;
			expect(await readersLeft()).toBe("");
		},
		3 * MINUTES,
	);

	test("cannot write into the volume", () => {
		const args = volumeReadArgs(
			{
				image: IMAGE,
				volume: VOLUME,
				op: "list",
				path: "/",
				maxEntries: 10,
			},
			"neo-t-volwrite",
		);
		args[args.indexOf(VOLUME_READ_SCRIPT)] = "touch /v/new";
		const written = run(["docker", ...args]);
		expect(written.status).not.toBe(0);
		expect(written.err).toContain("Read-only file system");
	});

	test(
		"says that the image is missing, and pulls nothing",
		async () => {
			const image = "localhost:5000/neo-test/absent:1";
			const without = new VolumeFiles({ docker: driver, image: () => image });
			await expect(without.list(VOLUME, "/")).rejects.toThrow(
				VOLUME_IMAGE_MISSING.absent,
			);
			expect(innerDocker(["images", "-q", image]).trim()).toBe("");
		},
		2 * MINUTES,
	);

	/** The sha-256 of `size` bytes of `big` from `start`, as a container of its own sees them. */
	const partThere = (start: number, size: number) =>
		innerDocker([
			"run",
			"--rm",
			"-v",
			`${VOLUME}:/v:ro`,
			BUSYBOX,
			"sh",
			"-c",
			`tail -c +${start + 1} /v/big | head -c ${size} | sha256sum`,
		]).split(" ")[0];

	const partHere = async (path: string, start: number, size: number) => {
		const found = await files.stat(VOLUME, path, { max: null });
		const piece = await files.view(VOLUME, path, found, { start, size });
		const chunks: Buffer[] = [];
		for await (const chunk of piece.body) chunks.push(chunk);
		return Buffer.concat(chunks);
	};

	test(
		"opens a text, and says of a large file that it is too large without reading it",
		async () => {
			expect(await files.text(VOLUME, "/notes.txt")).toEqual({
				kind: "text",
				content: "plain\n",
				size: 6,
			});
			expect(await files.text(VOLUME, "/big")).toMatchObject({
				kind: "toolarge",
			});
			expect(await readersLeft()).toBe("");
		},
		2 * MINUTES,
	);

	test(
		"sends a range from the start, the middle and the end as the file has it, also of a file nobody may read",
		async () => {
			const total = 300 * MIB;
			for (const [start, size] of [
				[0, 1000],
				[150 * MIB + 12_345, 8 * MIB],
				[total - 100, 100],
			] as const) {
				const here = await timed(`a piece of ${size} bytes`, () =>
					partHere("/big", start, size),
				);
				expect(here.length).toBe(size);
				expect(createHash("sha256").update(here).digest("hex")).toBe(
					partThere(start, size),
				);
			}
			expect((await partHere("/locked", 2, 3)).toString("utf8")).toBe("cre");
		},
		5 * MINUTES,
	);

	test(
		"goes to a byte past 4 GiB without reading up to it",
		async () => {
			const volume = "neo-t-volread-far";
			const at = 4.5 * 1024 * MIB;
			innerDocker(["volume", "create", volume]);
			innerDocker([
				"run",
				"--rm",
				"-v",
				`${volume}:/v`,
				BUSYBOX,
				"sh",
				"-c",
				`truncate -s 5G /v/far && printf marker | dd of=/v/far bs=1 seek=${at} conv=notrunc 2>/dev/null`,
			]);
			const found = await files.stat(volume, "/far", { max: null });
			expect(found.size).toBe(5 * 1024 * MIB);
			const piece = await files.view(volume, "/far", found, {
				start: at,
				size: 6,
			});
			const chunks: Buffer[] = [];
			for await (const chunk of piece.body) chunks.push(chunk);
			expect(Buffer.concat(chunks).toString("utf8")).toBe("marker");
		},
		// read up to it one byte at a time, this would take hours
		3 * MINUTES,
	);

	test(
		"refuses a piece of a file that was written again at the same size",
		async () => {
			const before = await files.stat(VOLUME, "/notes.txt");
			innerDocker([
				"run",
				"--rm",
				"-v",
				`${VOLUME}:/v`,
				BUSYBOX,
				"sh",
				"-c",
				"sleep 2; echo PLAIN > /v/notes.txt",
			]);
			await expect(
				files.view(VOLUME, "/notes.txt", before, { start: 0, size: 6 }),
			).rejects.toThrow("changed since it was opened");
			expect(await readersLeft()).toBe("");
		},
		2 * MINUTES,
	);

	/** A Files service over a folder of this machine that stands for the login user's home. */
	const homeFolder = () => {
		const root = mkdtempSync(join(tmpdir(), "neo-volread-copy-"));
		const service = new FilesService({
			user: "tester",
			maxUploadBytes: 1024 * MIB,
			executor: createLocalExecutor({ root, user: "tester" }),
		});
		return { root, service };
	};

	test(
		"copies a file of 300 MB into a folder, the same byte for byte",
		async () => {
			const { root, service } = homeFolder();
			try {
				await timed("a copy of 300 MB", () =>
					files.copyOut(
						{ volume: VOLUME, path: "/big", dir: "/", name: "big" },
						service,
					),
				);
				const hash = createHash("sha256");
				for await (const chunk of createReadStream(join(root, "big")))
					hash.update(chunk);
				expect(hash.digest("hex")).toBe(partThere(0, 300 * MIB));
				expect(readdirSync(root)).toEqual(["big"]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		5 * MINUTES,
	);

	test(
		"leaves nothing behind when the reader is killed half way through a copy",
		async () => {
			const { root, service } = homeFolder();
			// Not `innerDocker` for the removal: Docker finishes one only once the container's output has been read, and this
			// process is what reads it. A command that holds the event loop would wait for itself until its time limit.
			let removal: ReturnType<typeof runAsync> | undefined;
			let removed = false;
			const into = {
				maxUploadBytes: service.maxUploadBytes,
				stat: (path: string) => service.stat(path),
				upload: (input: Parameters<FilesService["upload"]>[0]) => {
					// The first piece is here: the container cannot have sent 300 MB yet, and is removed from outside.
					const gate = new Transform({
						transform(chunk, _encoding, done) {
							removal ??= runAsync([
								"docker",
								"rm",
								"-f",
								...readers().split("\n"),
							]).finally(() => {
								removed = true;
							});
							// slowly until the container is gone, so that the copy cannot be through before that
							if (removed) done(null, chunk);
							else setTimeout(done, 5, null, chunk);
						},
					});
					pipeline(input.stream, gate, () => {});
					return service.upload({ ...input, stream: gate });
				},
			};
			try {
				await expect(
					files.copyOut(
						{ volume: VOLUME, path: "/big", dir: "/", name: "big" },
						into,
					),
				).rejects.toThrow("nothing was copied");
				expect((await removal)?.status).toBe(0);
				await expect.poll(() => readdirSync(root)).toEqual([]);
				expect(await readersLeft()).toBe("");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		3 * MINUTES,
	);

	test(
		"lets the volume be removed right after a listing",
		async () => {
			const volume = "neo-t-volread-rm";
			innerDocker(["volume", "create", volume]);
			expect((await files.list(volume, "/")).entries).toEqual([]);
			expect(run(["docker", "volume", "rm", volume]).status).toBe(0);
		},
		2 * MINUTES,
	);
});
