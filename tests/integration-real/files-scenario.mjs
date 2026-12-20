// Throwaway helper for files.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the installed
// app's own code: the file service with the routing executor, which talks to the two socket-activated file services
// (/run/neo-files/host.sock: a helper as the login user; /run/neo-files/roots.sock: a helper as the neo user), exactly as
// main.js builds it. No ssh.
//
// One JSON object per line on stdin, one answer per line on stdout; calls run concurrently, answers carry the id:
//   {"id":1,"call":"list","args":["/home/user"]}  ->  {"id":1,"ok":true,"result":...} or {"id":1,"ok":false,"error":{...}}
// Calls: home list stat read save create rename remove upload download identity raw copy archivePlan archiveTo.
//   archiveTo args: [{dir,names,out,abortAfter?}]  ->  writes the zip to the file `out` (a cut-off stops after that many bytes) and returns {size,got,name,entries}
//   upload args: [{dir,name,overwrite,base64?,bytes?,abortAfter?}]  (bytes: that many pseudo-random bytes; abortAfter: cut off after that many)
//   download args: [path]  ->  {size,name,sha256}
//   raw args: [socket, request]  ->  the helper's header, for a request sent straight to one socket (no routing)
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

const app = "/opt/neo/current/app";
const { createRoutingExecutor, createSocketExecutor } = await import(
	`${app}/dist/files/executor.js`
);
const { FilesService } = await import(`${app}/dist/files/service.js`);

const loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
	readFileSync("/etc/neo/neo.env", "utf8"),
)?.[1];
if (!loginUser) throw new Error("no NEO_LOGIN_USER in /etc/neo/neo.env");

const places = [
	{ id: "shares", label: "Shares", path: "/mnt/neo" },
	{ id: "stacks", label: "Stacks", path: "/srv/stacks" },
	{ id: "images", label: "Images", path: "/var/lib/libvirt/images" },
];
const socket = (name) =>
	createSocketExecutor({
		path: `/run/neo-files/${name}.sock`,
		label: `the ${name} file service`,
		unit: `neo-files-${name}.socket`,
	});
const service = new FilesService({
	user: loginUser,
	maxUploadBytes: 300 * 1024 * 1024,
	places,
	executor: createRoutingExecutor({
		host: socket("host"),
		roots: socket("roots"),
		rootPaths: places.map((p) => p.path),
	}),
});

/** Pseudo-random but reproducible bytes, in chunks. */
function* chunks(total, cut) {
	let seed = 12345;
	let sent = 0;
	while (sent < total) {
		const size = Math.min(64 * 1024, total - sent);
		const chunk = Buffer.alloc(size);
		for (let i = 0; i < size; i++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			chunk[i] = seed >> 16;
		}
		sent += size;
		yield chunk;
		if (cut !== undefined && sent >= cut) return;
	}
}

async function upload(options) {
	const { dir, name, overwrite = false } = options;
	let data;
	let size;
	if (options.base64 !== undefined) {
		data = Buffer.from(options.base64, "base64");
		size = data.length;
	} else size = options.bytes;
	const stream = new PassThrough();
	const run = service.upload({ dir, name, size, overwrite, stream });
	if (data) stream.end(data);
	else {
		const cut = options.abortAfter;
		(async () => {
			for (const chunk of chunks(size, cut)) {
				if (!stream.write(chunk)) {
					await new Promise((resolve) => stream.once("drain", resolve));
				}
				// a slow start only for the cut-off case, so that the cut lands in the middle of the transfer
				if (cut !== undefined)
					await new Promise((resolve) => setTimeout(resolve, 5));
			}
			if (cut !== undefined) stream.destroy(new Error("connection lost"));
			else stream.end();
		})();
	}
	return run;
}

async function download(path) {
	const d = await service.download(path);
	const hash = createHash("sha256");
	let got = 0;
	for await (const chunk of d.body) {
		hash.update(chunk);
		got += chunk.length;
	}
	d.done();
	return { size: d.size, got, name: d.name, sha256: hash.digest("hex") };
}

/** A request sent to one socket as it is: what the helper itself answers, with no routing in front. */
async function raw(name, request) {
	const call = await socket(name).start(request);
	call.stdin.end();
	const header = await call.header;
	call.abort();
	return header;
}

/** A zip of some entries of a folder, written to a file (for `unzip` to read from outside); `abortAfter` cuts it off. */
async function archiveTo({ dir, names, out, abortAfter }) {
	const d = await service.archive({ dir, names });
	const file = createWriteStream(out);
	let got = 0;
	try {
		for await (const chunk of d.body) {
			got += chunk.length;
			if (!file.write(chunk)) await once(file, "drain");
			if (abortAfter !== undefined && got >= abortAfter) {
				d.abort();
				d.body.destroy();
				break;
			}
		}
	} catch (error) {
		if (abortAfter === undefined) throw error;
	} finally {
		file.end();
		await once(file, "close");
		d.done();
	}
	return { size: d.size, got, name: d.name, entries: d.entries };
}

/**
 * Reads a zip the way `unzip -t` does (the target has neither `unzip` nor Python): the central directory, every local header,
 * the stored size and the crc of each entry. Entries are stored, no ZIP64 (the test archives are far below 4 GiB).
 * Returns the entries; with `into` it also writes them out (folders with their modes, files with theirs).
 */
async function unzipTo({ zip, into }) {
	const { crc32 } = await import("node:zlib");
	const { chmodSync, mkdirSync, readFileSync, writeFileSync } = await import(
		"node:fs"
	);
	const { dirname, join } = await import("node:path");
	const data = readFileSync(zip);
	const endAt = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	if (endAt < 0 || endAt + 22 !== data.length)
		throw new Error("bad end record");
	const count = data.readUInt16LE(endAt + 10);
	let at = data.readUInt32LE(endAt + 16);
	const found = [];
	for (let i = 0; i < count; i++) {
		if (data.readUInt32LE(at) !== 0x02014b50)
			throw new Error("bad central header");
		if ((data.readUInt16LE(at + 8) & 0x0800) === 0)
			throw new Error("name not UTF-8");
		if (data.readUInt16LE(at + 10) !== 0) throw new Error("not stored");
		const crc = data.readUInt32LE(at + 16);
		const size = data.readUInt32LE(at + 24);
		const nlen = data.readUInt16LE(at + 28);
		const elen = data.readUInt16LE(at + 30);
		const clen = data.readUInt16LE(at + 32);
		const mode = (data.readUInt32LE(at + 38) >>> 16) & 0o7777;
		const local = data.readUInt32LE(at + 42);
		const name = data.subarray(at + 46, at + 46 + nlen).toString("utf8");
		if (data.readUInt32LE(local) !== 0x04034b50)
			throw new Error(`bad local header of ${name}`);
		const start =
			local +
			30 +
			data.readUInt16LE(local + 26) +
			data.readUInt16LE(local + 28);
		const body = data.subarray(start, start + size);
		if (body.length !== size) throw new Error(`${name} is cut off`);
		if (crc32(body) !== crc) throw new Error(`${name} has the wrong crc`);
		found.push({ name, size, mode, dir: name.endsWith("/") });
		if (into) {
			const target = join(into, name);
			if (name.endsWith("/")) {
				mkdirSync(target, { recursive: true });
				chmodSync(target, mode || 0o755);
			} else {
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, body);
				chmodSync(target, mode);
			}
		}
		at += 46 + nlen + elen + clen;
	}
	return found;
}

const calls = {
	unzipTo,
	copy: (from, to) => service.copy(from, to),
	archivePlan: (input) => service.archivePlan(input),
	archiveTo,
	home: () => service.home(),
	list: (path) => service.list(path),
	stat: (path) => service.stat(path),
	read: (path) => service.read(path),
	save: (input) => service.save(input),
	create: (path, kind) => service.create(path, kind),
	rename: (from, to) => service.rename(from, to),
	remove: (path, recursive) => service.remove(path, recursive),
	upload,
	download,
	raw,
	identity: async () => ({ euid: process.geteuid?.() }),
};

async function handle(line) {
	const { id, call, args = [] } = JSON.parse(line);
	try {
		const result = await calls[call](...args);
		process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({
				id,
				ok: false,
				error: {
					name: error?.name,
					code: error?.code,
					filesCode: error?.filesCode,
					message: error?.message,
				},
			})}\n`,
		);
	}
}

for await (const line of createInterface({ input: process.stdin })) {
	if (line.trim() !== "") void handle(line);
}
