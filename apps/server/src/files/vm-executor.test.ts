import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import {
	createFakeVm,
	type FakeVm,
} from "../../../../tests/fakes/fake-vm-ssh.js";
import { createLocalExecutor } from "./executor.js";
import { FilesFailure, FilesService } from "./service.js";
import { createSshExecutor } from "./vm-executor.js";
import { BOOTSTRAP } from "./vm-helper.js";

let dir: string;
let fakes: FakeVm[] = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vmfiles-"));
	fakes = [];
});
afterEach(() => {
	for (const fake of fakes) fake.dropAll();
	// a made-unreadable folder must not stop the cleanup
	try {
		chmodSync(join(dir, "locked"), 0o755);
	} catch {
		// not there
	}
	rmSync(dir, { recursive: true, force: true });
});

const sha = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

interface Side {
	name: string;
	service: FilesService;
	/** A path of the test's folder as the helper is asked for it. */
	p: (path: string) => string;
	vm?: FakeVm;
}

/** Runs the helper in this process, on the test's folder as the file system root (the host's mock). */
function localSide(options: { maxUploadBytes?: number } = {}): Side {
	return {
		name: "local executor",
		p: (path) => path,
		service: new FilesService({
			executor: createLocalExecutor({ root: dir, user: "tester" }),
			user: "tester",
			maxUploadBytes: options.maxUploadBytes ?? 16 * 1024 * 1024,
		}),
	};
}

/** Runs the real helper through the real bootstrap, over the fake ssh transport, on the test's folder. */
function sshSide(
	options: {
		maxUploadBytes?: number;
		quickTimeoutMs?: number;
		node?: Parameters<typeof createFakeVm>[0];
		clock?: () => number;
	} = {},
): Side & { vm: FakeVm } {
	const vm = createFakeVm(options.node);
	fakes.push(vm);
	return {
		name: "ssh executor",
		vm,
		p: (path) => `${dir}${path}`,
		service: new FilesService({
			executor: createSshExecutor({
				driver: () => vm.driver,
				target: "vm1",
				clock: options.clock,
				headerTimeoutMs: options.quickTimeoutMs,
			}),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: options.maxUploadBytes ?? 16 * 1024 * 1024,
			quickTimeoutMs: options.quickTimeoutMs,
			maxQuick: 4,
			maxTransfers: 2,
		}),
	};
}

async function code(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return "ok";
	} catch (error) {
		if (error instanceof FilesFailure) return error.filesCode;
		if (error instanceof NeoError) return `${error.code}: ${error.message}`;
		throw error;
	}
}

async function bytesOf(download: {
	body: Readable;
	done(): void;
}): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of download.body) chunks.push(chunk as Buffer);
	download.done();
	return Buffer.concat(chunks);
}

/**
 * The same steps through either executor: what the host's helper does is what a machine's does. The transcript has no
 * times and no tokens, only what a person would see.
 */
async function scenario(side: Side): Promise<string[]> {
	const { service, p } = side;
	const log: string[] = [];
	const say = async (label: string, run: () => Promise<unknown>) => {
		if (process.env.VF_DEBUG) console.log(side.name, label);
		log.push(`${label}: ${await code(run())}`);
	};
	mkdirSync(join(dir, "work"));

	await say("mkdir", () => service.create(p("/work/d"), "dir"));
	await say("mkdir again", () => service.create(p("/work/d"), "dir"));
	await say("create file", () => service.create(p("/work/d/a.txt"), "file"));
	const first = await service.read(p("/work/d/a.txt"));
	log.push(`read empty: ${first.kind}`);
	if (first.kind !== "text") throw new Error("expected text");
	const saved = await service.save({
		path: p("/work/d/a.txt"),
		content: "héllo\nwörld\n",
		token: first.token,
		force: false,
	});
	log.push(`save: ${saved.status}`);
	const stale = await service.save({
		path: p("/work/d/a.txt"),
		content: "late",
		token: first.token,
		force: false,
	});
	log.push(
		`stale save: ${stale.status}${"reason" in stale ? ` ${stale.reason}` : ""}`,
	);
	const forced = await service.save({
		path: p("/work/d/a.txt"),
		content: "forced\n",
		token: first.token,
		force: true,
	});
	log.push(`forced save: ${forced.status}`);
	const read = await service.read(p("/work/d/a.txt"));
	log.push(
		`read: ${read.kind === "text" ? JSON.stringify(read.content) : read.kind}`,
	);

	// an upload (more than one chunk), a refused second one, a replacing one, and the download of it
	const payload = Buffer.alloc(2_500_000, "neo-");
	const up = () =>
		service.upload({
			dir: p("/work/d"),
			name: "big.bin",
			size: payload.length,
			overwrite: false,
			stream: Readable.from([
				payload.subarray(0, 100_000),
				payload.subarray(100_000),
			]),
		});
	log.push(`upload: ${(await up()).size}`);
	// (small: the in-process helper has no connection to break when it answers before it read the body)
	await say("upload again", () =>
		service.upload({
			dir: p("/work/d"),
			name: "big.bin",
			size: 3,
			overwrite: false,
			stream: Readable.from([Buffer.from("abc")]),
		}),
	);
	log.push(
		`overwrite: ${
			(
				await service.upload({
					dir: p("/work/d"),
					name: "big.bin",
					size: 3,
					overwrite: true,
					stream: Readable.from([Buffer.from("abc")]),
				})
			).size
		}`,
	);
	const download = await service.download(p("/work/d/big.bin"));
	log.push(`download: ${download.size} ${sha(await bytesOf(download))}`);
	await say("download missing", () => service.download(p("/work/d/none")));
	await say("download folder", () => service.download(p("/work/d")));
	for (const range of [
		{ start: 2, end: 5 },
		{ last: 3 },
		{ start: 99, end: null },
	]) {
		const part = await service.preview(p("/work/d/big.bin"), range);
		log.push(
			`preview ${JSON.stringify(range)}: ${await bytesOf(part)}|${part.total}|${part.start}|${part.unsatisfiable}`,
		);
	}

	// binary, not UTF-8, too large for the editor
	writeFileSync(join(dir, "work", "bin"), Buffer.from([1, 2, 0, 3]));
	writeFileSync(
		join(dir, "work", "latin"),
		Buffer.from([0x63, 0x61, 0x66, 0xe9]),
	);
	writeFileSync(
		join(dir, "work", "huge"),
		Buffer.alloc(2 * 1024 * 1024 + 1, "a"),
	);
	for (const name of ["bin", "latin", "huge"]) {
		log.push(`read ${name}: ${(await service.read(p(`/work/${name}`))).kind}`);
	}

	// names that are not names for a shell
	const hostile = [
		"it's",
		'say "hi"',
		"$(touch pwned)",
		"`touch pwned`",
		"a;b&c|d",
		"-rf",
		"--help",
		" spaced name ",
		"ünï-çødé-日本語",
		"back\\slash",
		"*",
		"~",
	];
	mkdirSync(join(dir, "work", "names"));
	for (const name of hostile) {
		await say(`create ${JSON.stringify(name)}`, () =>
			service.create(p(`/work/names/${name}`), "file"),
		);
	}
	const names = await service.list(p("/work/names"));
	log.push(`names: ${JSON.stringify(names.entries.map((e) => e.name).sort())}`);
	log.push(
		`pwned: ${existsSync(join(dir, "pwned")) || existsSync(join(process.cwd(), "pwned"))}`,
	);
	await say("rename hostile", () =>
		service.rename(p("/work/names/it's"), p("/work/names/it's renamed")),
	);
	await say("remove hostile", () =>
		service.remove(p("/work/names/$(touch pwned)"), false),
	);

	// paths that must not get through
	for (const bad of [
		"/work/../work",
		"/work/./d",
		"work/d",
		"",
		"/work//d",
		"/work/d/",
		`/work/${"a".repeat(5000)}`,
		"/work/\u0000x",
		"/work/x\ny",
		"/work/‮x",
	]) {
		await say(`path ${JSON.stringify(bad.slice(0, 20))}`, () =>
			service.stat(bad.startsWith("/") ? p(bad) : bad),
		);
	}

	// listing, stat, rename, remove
	const listing = await service.list(p("/work/d"));
	log.push(
		`list: ${listing.entries
			.map((e) => `${e.name}:${e.type}:${e.size}`)
			.sort()
			.join(" ")}`,
	);
	log.push(`truncated: ${listing.truncated}`);
	log.push(`stat: ${(await service.stat(p("/work/d/a.txt"))).type}`);
	const info = await service.info(p("/work/d/a.txt"));
	log.push(`info: ${info.type} ${info.mode} ${typeof info.uid}`);
	const counted = await service.count(p("/work"));
	log.push(
		`count: ${counted.files} ${counted.folders} ${counted.bytes} ${counted.unreadable} ${counted.complete}`,
	);
	await say("stat missing", () => service.stat(p("/work/d/none")));
	await say("list a file", () => service.list(p("/work/d/a.txt")));
	await say("rename", () =>
		service.rename(p("/work/d/a.txt"), p("/work/d/b.txt")),
	);
	await say("rename onto", () =>
		service.rename(p("/work/d/b.txt"), p("/work/d/big.bin")),
	);
	await say("rename missing", () =>
		service.rename(p("/work/d/zzz"), p("/work/d/yyy")),
	);
	await say("remove non-empty", () => service.remove(p("/work/d"), false));
	await say("remove tree", () => service.remove(p("/work/d"), true));
	await say("remove again", () => service.remove(p("/work/d"), true));
	await say("remove root", () => service.remove(p("/"), true));
	return log;
}

describe("the ssh executor does what the host's helper does", () => {
	test("the same steps give the same answers", async () => {
		const local = await scenario(localSide());
		rmSync(join(dir, "work"), { recursive: true, force: true });
		const ssh = await scenario(sshSide());
		expect(ssh).toEqual(local);
		// and the answers are the ones that matter, not two copies of one failure
		expect(ssh).toContain("save: saved");
		expect(ssh).toContain("stale save: conflict modified");
		expect(ssh).toContain("upload again: EXISTS");
		expect(ssh).toContain("remove non-empty: NOT_EMPTY");
		expect(ssh).toContain("read huge: toolarge");
		expect(ssh).toContain("read bin: binary");
		expect(ssh).toContain("read latin: encoding");
		expect(ssh).toContain("pwned: false");
		// (a bidi override character is a legal file name on Linux, as on the host: not found, not invalid)
		expect(
			ssh
				.filter((l) => l.startsWith("path ") && !l.includes("‮"))
				.filter((l) => !l.endsWith("INVALID")),
		).toEqual([]);
	}, 120_000);

	test("home is the machine's home and the login user; places are Home and the machine's root", async () => {
		const side = sshSide();
		const home = await side.service.home();
		expect(home.machine).toBe("vm1");
		expect(home.user.length).toBeGreaterThan(0);
		expect(home.home.startsWith("/")).toBe(true);
		expect(home.places.map((p) => [p.id, p.label, p.as])).toEqual([
			["home", "Home", "login"],
			["host", "vm1 (/)", "login"],
		]);
		expect(home.places.every((p) => p.available)).toBe(true);
	});

	test("a symlink loop is a LOOP, not a hang", async () => {
		mkdirSync(join(dir, "loop"));
		symlinkSync("b", join(dir, "loop", "a"));
		symlinkSync("a", join(dir, "loop", "b"));
		const side = sshSide();
		expect(await code(side.service.list(side.p("/loop/a")))).toBe("LOOP");
		expect(await code(side.service.read(side.p("/loop/b")))).toBe("LOOP");
		const entry = await side.service.stat(side.p("/loop/a"));
		expect(entry.type).toBe("symlink");
	});

	test.skipIf(process.getuid?.() === 0)(
		"a folder the user may not read is a PERMISSION error naming the user",
		async () => {
			mkdirSync(join(dir, "locked"));
			writeFileSync(join(dir, "locked", "x"), "x");
			chmodSync(join(dir, "locked"), 0o000);
			const side = sshSide();
			const failure = await side.service
				.list(side.p("/locked"))
				.catch((e) => e);
			expect(failure).toBeInstanceOf(FilesFailure);
			expect((failure as FilesFailure).filesCode).toBe("PERMISSION");
			expect((failure as FilesFailure).message).toContain(
				"Permission denied for",
			);
			chmodSync(join(dir, "locked"), 0o755);
		},
	);

	test("a listing of many entries arrives whole through ssh's single pipe", async () => {
		mkdirSync(join(dir, "many"));
		for (let i = 0; i < 3000; i++)
			writeFileSync(join(dir, "many", `${"é".repeat(50)}-${i}`), "");
		const side = sshSide();
		const listing = await side.service.list(side.p("/many"));
		expect(listing.entries).toHaveLength(3000);
	}, 60_000);

	test("an upload over the limit is refused before anything is sent", async () => {
		const side = sshSide({ maxUploadBytes: 10 });
		mkdirSync(join(dir, "up"));
		const failure = await side.service
			.upload({
				dir: side.p("/up"),
				name: "x",
				size: 11,
				overwrite: false,
				stream: Readable.from([Buffer.alloc(11)]),
			})
			.catch((e) => e);
		expect((failure as FilesFailure).filesCode).toBe("TOO_LARGE");
		expect(side.vm.started).toBe(0);
		expect(readdirSync(join(dir, "up"))).toEqual([]);
	});

	test("an upload that sends more or less than it announced leaves nothing behind", async () => {
		const side = sshSide();
		mkdirSync(join(dir, "up"));
		const short = await code(
			side.service.upload({
				dir: side.p("/up"),
				name: "short",
				size: 100,
				overwrite: false,
				stream: Readable.from([Buffer.alloc(40)]),
			}),
		);
		expect(short).toBe("INCOMPLETE");
		const long = await code(
			side.service.upload({
				dir: side.p("/up"),
				name: "long",
				size: 10,
				overwrite: false,
				stream: Readable.from([Buffer.alloc(40)]),
			}),
		);
		expect(long).not.toBe("ok");
		expect(readdirSync(join(dir, "up"))).toEqual([]);
	});

	test("aborting an upload half way removes the part that was written", async () => {
		const side = sshSide();
		mkdirSync(join(dir, "up"));
		const source = new PassThrough();
		const abort = new AbortController();
		const upload = side.service
			.upload({
				dir: side.p("/up"),
				name: "half.bin",
				size: 1_000_000,
				overwrite: false,
				stream: source,
				signal: abort.signal,
			})
			.catch((e) => e);
		source.write(Buffer.alloc(200_000, 1));
		// wait until the helper has made its temporary file
		await waitFor(() => readdirSync(join(dir, "up")).length > 0);
		abort.abort();
		source.destroy();
		await upload;
		await waitFor(() => readdirSync(join(dir, "up")).length === 0);
		expect(readdirSync(join(dir, "up"))).toEqual([]);
		expect(side.vm.killed).toBeGreaterThan(0);
	}, 60_000);

	test("a connection that drops during an upload removes the part", async () => {
		const side = sshSide();
		mkdirSync(join(dir, "up"));
		const source = new PassThrough();
		const upload = side.service
			.upload({
				dir: side.p("/up"),
				name: "dropped.bin",
				size: 1_000_000,
				overwrite: false,
				stream: source,
			})
			.catch((e) => e);
		source.write(Buffer.alloc(200_000, 1));
		await waitFor(() => readdirSync(join(dir, "up")).length > 0);
		side.vm.dropAll();
		const failure = await upload;
		expect(failure).toBeInstanceOf(Error);
		await waitFor(() => readdirSync(join(dir, "up")).length === 0);
		source.destroy();
		expect(readdirSync(join(dir, "up"))).toEqual([]);
	}, 60_000);

	test("a download stopped by the browser stops the helper", async () => {
		writeFileSync(join(dir, "big"), Buffer.alloc(30 * 1024 * 1024, 7));
		const side = sshSide();
		const download = await side.service.download(side.p("/big"));
		download.abort();
		download.body.destroy();
		download.done();
		await waitFor(() => side.vm.killed > 0);
		expect(side.vm.killed).toBeGreaterThan(0);
	});

	test("a zip of a folder through the machine's helper is the zip the host's helper makes", async () => {
		mkdirSync(join(dir, "t/sub"), { recursive: true });
		writeFileSync(join(dir, "t/a.txt"), "hello");
		writeFileSync(join(dir, "t/sub/big"), Buffer.alloc(3 * 1024 * 1024, 9));
		symlinkSync("a.txt", join(dir, "t/link"));
		const local = localSide();
		const ssh = sshSide();
		const want = await local.service.archive({
			dir: "/t",
			names: ["sub", "a.txt"],
		});
		const wantBytes = await bytesOf(want);
		const planned = await ssh.service.archivePlan({
			dir: ssh.p("/t"),
			names: ["sub", "a.txt"],
		});
		const got = await ssh.service.archive({
			dir: ssh.p("/t"),
			names: ["sub", "a.txt"],
		});
		const gotBytes = await bytesOf(got);
		expect(planned.size).toBe(gotBytes.length);
		expect(got.size).toBe(gotBytes.length);
		expect(sha(gotBytes)).toBe(sha(wantBytes));
		expect(got.skipped).toEqual({
			links: 0,
			special: 0,
			mounts: 0,
			unreadable: 0,
		});
	});

	test("a copy through the machine's helper makes the same tree, and the helper is gone after it", async () => {
		mkdirSync(join(dir, "src/sub"), { recursive: true });
		writeFileSync(join(dir, "src/a.txt"), "hello");
		writeFileSync(join(dir, "src/sub/big"), Buffer.alloc(2 * 1024 * 1024, 4));
		const side = sshSide();
		const done = await side.service.copy(side.p("/src"), side.p("/dst"));
		expect(done).toMatchObject({ entries: 4, bytes: 5 + 2 * 1024 * 1024 });
		expect(sha(readFileSync(join(dir, "dst/sub/big")))).toBe(
			sha(Buffer.alloc(2 * 1024 * 1024, 4)),
		);
		await expect(
			side.service.copy(side.p("/src"), side.p("/dst")),
		).rejects.toMatchObject({ filesCode: "EXISTS" });
		await waitFor(() => side.vm.running === 0);
	});

	test("a zip that is stopped by the browser stops the helper in the machine", async () => {
		mkdirSync(join(dir, "z"));
		writeFileSync(join(dir, "z/big"), Buffer.alloc(30 * 1024 * 1024, 7));
		const side = sshSide();
		const zip = await side.service.archive({
			dir: side.p("/z"),
			names: ["big"],
		});
		zip.abort();
		zip.body.destroy();
		zip.done();
		await waitFor(() => side.vm.killed > 0);
		expect(side.vm.killed).toBeGreaterThan(0);
	});

	test("two edits of one file never both pass the conflict check", async () => {
		writeFileSync(join(dir, "f.txt"), "one\n");
		const side = sshSide();
		const read = await side.service.read(side.p("/f.txt"));
		if (read.kind !== "text") throw new Error("expected text");
		const edit = (content: string) =>
			side.service.save({
				path: side.p("/f.txt"),
				content,
				token: read.token,
				force: false,
			});
		const [a, b] = await Promise.all([edit("a\n"), edit("b\n")]);
		expect([a.status, b.status].sort()).toEqual(["conflict", "saved"]);
	});
});

async function waitFor(check: () => boolean, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("waited too long");
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("what goes over ssh", () => {
	test("the command line is the same for every call and holds nothing a client chose", async () => {
		const side = sshSide();
		const evil = "/x'; touch /tmp/pwned; echo '$(id)`id`\u0000";
		mkdirSync(join(dir, "plain"));
		await side.service.list(side.p("/plain"));
		await side.service.stat(`${evil}`).catch(() => {});
		await side.service.create(
			side.p("/plain/it's $(id) `id` ; rm -rf"),
			"file",
		);
		await side.service.read(side.p("/plain/it's $(id) `id` ; rm -rf"));
		const helperCalls = side.vm.calls.filter((c) => c[1] === side.vm.nodePath);
		expect(helperCalls.length).toBeGreaterThanOrEqual(3);
		for (const call of helperCalls) {
			expect(call).toEqual(["vm1", side.vm.nodePath, "-e", BOOTSTRAP]);
		}
		for (const call of side.vm.calls) {
			expect(call.join(" ")).not.toContain("pwned");
			expect(call.join(" ")).not.toContain(dir);
		}
	});

	test("the probe runs once and is remembered", async () => {
		const side = sshSide();
		mkdirSync(join(dir, "d"));
		await Promise.all([
			side.service.list(side.p("/d")),
			side.service.list(side.p("/d")),
			side.service.stat(side.p("/d")),
		]);
		await side.service.list(side.p("/d"));
		expect(side.vm.calls.filter((c) => c[1] === "sh")).toHaveLength(1);
		expect(side.vm.calls.filter((c) => c[1] === side.vm.nodePath)).toHaveLength(
			4,
		);
	});

	test("every call is its own ssh connection, closed when the call ends", async () => {
		const side = sshSide();
		mkdirSync(join(dir, "d"));
		await side.service.list(side.p("/d"));
		await side.service.list(side.p("/d"));
		// probe + 2 helpers; nothing is kept open between calls (no ControlMaster)
		expect(side.vm.started).toBe(3);
	});
});

describe("a machine that cannot serve files says why", () => {
	test("no node: the message says what to install, and it is not cached for ever", async () => {
		let now = 1_000_000;
		const side = sshSide({ node: { node: "missing" }, clock: () => now });
		const message = await code(side.service.home());
		expect(message).toContain("UNAVAILABLE");
		expect(message).toContain("Node.js is not installed in vm1");
		expect(message).toContain("sudo apt install nodejs");
		// asked again only after a while
		await code(side.service.home());
		expect(side.vm.calls.filter((c) => c[1] === "sh")).toHaveLength(1);
		now += 30_000;
		await code(side.service.home());
		expect(side.vm.calls.filter((c) => c[1] === "sh")).toHaveLength(2);
		// nothing else was run on the machine
		expect(side.vm.calls.filter((c) => c[1] === side.vm.nodePath)).toHaveLength(
			0,
		);
	});

	test("the helper is started by the absolute path of the node the probe found, as one word", async () => {
		const side = sshSide({
			node: { nodePath: "/home/dev/.nvm/versions/node/v22.3.0/bin/node" },
		});
		await code(side.service.home());
		const helper = side.vm.calls.find((c) => c[1] !== "sh");
		expect(helper).toEqual([
			"vm1",
			"/home/dev/.nvm/versions/node/v22.3.0/bin/node",
			"-e",
			BOOTSTRAP,
		]);
	});

	test("a machine that answers the probe with a path that is not safe is not used, and nothing is run", async () => {
		for (const path of [
			"/home/dev/a b/node",
			"/home/dev/a;touch x/node",
			"/home/dev/$(id)/node",
			"/home/dev/../../tmp/node",
			"node",
		]) {
			const side = sshSide({
				node: {
					probeReply: `NEONODE found v22.3.0 ${path}\nNEONODE-END\n`,
				},
			});
			const message = await code(side.service.list(side.p("/")));
			expect(message).toContain("Node.js is not installed in vm1");
			expect(side.vm.calls.filter((c) => c[1] !== "sh")).toHaveLength(0);
		}
	});

	test("a probe that says nothing sensible is reported as such", async () => {
		const side = sshSide({ node: { probeReply: "v22.3.0\n" } });
		expect(await code(side.service.list(side.p("/")))).toContain(
			"Could not tell whether vm1 has Node.js",
		);
	});

	test("a node that is too old", async () => {
		const side = sshSide({ node: { node: "old" } });
		const message = await code(side.service.list(side.p("/")));
		expect(message).toContain(
			"v16.20.2 (/home/dev/.nvm/versions/node/v24.0.0/bin/node) in vm1 is too old",
		);
	});

	test("node installed after the first try is found on the next", async () => {
		let now = 1_000_000;
		const fake = { node: "missing" as "missing" | "ok" };
		const vm = createFakeVm(fake);
		fakes.push(vm);
		const service = new FilesService({
			executor: createSshExecutor({
				driver: () => vm.driver,
				target: "vm1",
				clock: () => now,
			}),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 100,
		});
		expect(await code(service.home())).toContain("Node.js is not installed");
		vm.options.node = "ok";
		now += 60_000;
		expect((await service.home()).machine).toBe("vm1");
	});

	// The first call asks for Node (the probe); once that is remembered the helper's own ssh is what fails.
	test.each([
		[
			"refuses the key",
			"devuser@192.168.1.41: Permission denied (publickey).",
			"vm1 refuses neod's key",
			true,
		],
		[
			"refuses the connection",
			"ssh: connect to host 192.168.1.41 port 22: Connection refused",
			"neod cannot reach vm1 over ssh: connection refused. Check that its ssh server is on",
			false,
		],
		[
			"does not answer",
			"ssh: connect to host 192.168.1.41 port 22: Connection timed out",
			"connection timed out. Check that it is on and that no firewall drops the connection",
			false,
		],
		[
			"is not found",
			"ssh: Could not resolve hostname vm1: Name or service not known",
			"name not found. Check the address",
			false,
		],
		[
			"closes at once",
			"kex_exchange_identification: Connection closed by remote host\r\nConnection closed by 192.168.1.41 port 22",
			"it closed the connection at once. It may block this server after failed sign-ins",
			false,
		],
		[
			"shares no algorithm",
			"Unable to negotiate with 192.168.1.41 port 22: no matching key exchange method found. Their offer: diffie-hellman-group1-sha1",
			"no common key exchange or cipher",
			false,
		],
		[
			"says something else",
			"client_loop: send disconnect: Broken pipe",
			"neod cannot reach vm1 over ssh. Check that it runs and that its ssh server is on",
			false,
		],
	])(
		"a call to a machine that %s says so in neod's words",
		async (_what, stderr, said, own) => {
			const fresh = sshSide({ node: { node: "ssh-down", stderr } });
			const known = sshSide();
			await known.service.home();
			known.vm.options.node = "ssh-down";
			known.vm.options.stderr = stderr;
			for (const side of [fresh, known]) {
				const error = await side.service
					.list(side.p(""))
					.then(() => undefined)
					.catch((thrown: NeoError) => thrown);
				expect(error).toMatchObject({
					code: "UNAVAILABLE",
					message: expect.stringContaining(said),
					neodOwn: own,
				});
				expect(error?.message).not.toMatch(
					/Permission|192\.168|Their offer|group1|Broken pipe|remote host/,
				);
			}
		},
	);

	test("ssh trouble neod has no words for is logged, and stays out of the sentence", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => void warned.mockRestore());
		const side = sshSide({
			node: {
				node: "ssh-down",
				stderr: "client_loop: send disconnect: Broken pipe\r\nsecond line",
			},
		});
		const message = await code(side.service.home());
		expect(message).not.toContain("Broken pipe");
		expect(warned.mock.calls).toEqual([
			[
				"ssh to machine vm1 failed (exit 255): client_loop: send disconnect: Broken pipe",
			],
		]);
	});

	test("a problem of neod's own in a call names no path", async () => {
		const side = sshSide({
			node: {
				refuse: new Error(
					"EACCES: permission denied, open '/run/neo/neo-ssh-x1/id'",
				),
			},
		});
		const message = await code(side.service.home());
		expect(message).toContain("ssh key vault");
		expect(message).not.toMatch(/EACCES|neo-ssh|\/run/);
	});

	test("a machine account without its home folder has no Home, at the cost of no further call", async () => {
		vi.stubEnv("HOME", join(dir, "gone"));
		onTestFinished(() => void vi.unstubAllEnvs());
		const vm = createFakeVm({ node: "ok" });
		fakes.push(vm);
		const service = new FilesService({
			executor: createSshExecutor({ driver: () => vm.driver, target: "vm1" }),
			machine: "vm1",
			placesExist: true,
			user: "vm1",
			maxUploadBytes: 100,
		});
		const home = await service.home();
		expect(home.places.map((p) => [p.id, p.available])).toEqual([
			["home", false],
			["host", true],
		]);
		// the Node probe and the home answer
		expect(vm.started).toBe(2);
	});

	test("a pinned host key that changed is told as it is", async () => {
		const vm = createFakeVm({ node: "ok" });
		fakes.push(vm);
		const driver = {
			async spawnRemote() {
				throw new NeoError(
					"CONFLICT",
					"ssh to the machine failed: its host key changed. Remove the terminal access and set it up again if this is expected",
				);
			},
		};
		const service = new FilesService({
			executor: createSshExecutor({ driver: () => driver, target: "vm1" }),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 100,
		});
		expect(await code(service.home())).toContain("its host key changed");
	});

	test("a machine that is stopped or has no address says so", async () => {
		const side = sshSide({
			node: { refuse: new NeoError("CONFLICT", "vm1 is not running") },
		});
		expect(await code(side.service.home())).toContain("vm1 is not running");
	});

	test("a machine that loses its node after the probe is asked again next time", async () => {
		const side = sshSide({ node: { vanish: true } });
		const message = await code(side.service.list(side.p("/")));
		expect(message).toContain("Node.js is not installed in vm1");
	});

	test("a machine that does not answer is stopped at the time limit and the connection is killed", async () => {
		const side = sshSide({ node: { node: "hang" }, quickTimeoutMs: 300 });
		// the probe itself hangs: the probe's own limit applies
		const executor = createSshExecutor({
			driver: () => side.vm.driver,
			target: "vm1",
			probeTimeoutMs: 200,
		});
		const service = new FilesService({
			executor,
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 100,
			quickTimeoutMs: 300,
		});
		const message = await code(service.home());
		expect(message).toContain("vm1 did not answer in time");
		expect(side.vm.killed).toBeGreaterThan(0);
	});

	test("a helper that answers nothing in time is killed", async () => {
		const vm = createFakeVm({ node: "ok" });
		fakes.push(vm);
		// the probe works, the helper then hangs
		const hangAfterProbe = {
			async spawnRemote(o: Parameters<typeof vm.driver.spawnRemote>[0]) {
				if (o.command[0] === vm.nodePath) vm.options.node = "hang";
				return vm.driver.spawnRemote(o);
			},
		};
		const service = new FilesService({
			executor: createSshExecutor({
				driver: () => hangAfterProbe,
				target: "vm1",
				headerTimeoutMs: 300,
			}),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 100,
			quickTimeoutMs: 5000,
		});
		const message = await code(service.home());
		expect(message).toContain("UNAVAILABLE");
		expect(vm.killed).toBeGreaterThan(0);
	});

	test("a driver that cannot run commands in machines says so", async () => {
		const service = new FilesService({
			executor: createSshExecutor({ driver: () => ({}), target: "vm1" }),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 100,
		});
		expect(await code(service.home())).toContain(
			"cannot open files in machines",
		);
	});

	test("the messages name the machine, not the host", async () => {
		const side = sshSide({ node: { node: "ssh-down" } });
		const message = await code(side.service.home());
		expect(message).not.toContain("the host");
	});
});
