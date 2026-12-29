// neod's API as the owner in the panel, inside the guest of the data disks proof. The session is the one of neoapi.mjs
// (install/tools/state-lock/qemu/guest). Prints one line of JSON: {"answer": ...} or {"error": "neod's own sentence"}.
//
//   neod.mjs query PROC [JSON] | mutate PROC JSON      an `opId` of "auto" gets a value
//   neod.mjs job ID [SECONDS]                          waits for a job; its last view with its log
//   neod.mjs erase sdb NAME | keep sdb PARTITION NAME [takeOver]    sets a disk up and waits; --start: does not wait
//   neod.mjs peek sdb | partition sdb PARTS | format sdb TARGET LABEL

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = "http://127.0.0.1:8080";
const PASSWORD = "an owner password for the proof";
const session = JSON.parse(readFileSync("/var/tmp/neoapi.session", "utf8"));
const { driveLayoutDigest, erasePhrase } = await import(
	"/opt/neo/current/app/node_modules/@neo/shared/dist/index.js"
);

const waits = !process.argv.includes("--start");
const [cmd, a, b, c, d] = process.argv.slice(2).filter((w) => w !== "--start");
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function read(response) {
	const body = await response.json();
	if (body?.error) throw new Error(body.error.message);
	return body.result.data;
}
const headers = { cookie: session.cookie };
const query = async (path, input) => {
	const url = new URL(`${BASE}/trpc/${path}`);
	if (input !== undefined) url.searchParams.set("input", JSON.stringify(input));
	return read(await fetch(url, { headers }));
};
const mutate = async (path, input = {}) =>
	read(
		await fetch(`${BASE}/trpc/${path}`, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json",
				origin: "http://localhost:8080",
				"x-neo-csrf": session.csrf,
			},
			body: JSON.stringify(
				input.opId === "auto" ? { ...input, opId: randomUUID() } : input,
			),
		}),
	);

/** The log of a job that is over: a stream of events that ends with the last line. */
async function log(id) {
	const url = new URL(`${BASE}/trpc/jobs.logTail`);
	url.searchParams.set("input", JSON.stringify({ id, fromLine: 0 }));
	const lines = [];
	let rest = "";
	try {
		const { body } = await fetch(url, {
			headers: { ...headers, accept: "text/event-stream" },
			signal: AbortSignal.timeout(5000),
		});
		for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
			rest += chunk;
			const events = rest.split("\n");
			rest = events.pop();
			for (const line of events) {
				if (!line.startsWith("data: {")) continue;
				const piece = JSON.parse(line.slice("data: ".length));
				lines.push(...(piece.lines ?? piece.data?.lines ?? []));
				if (piece.final ?? piece.data?.final) return lines;
			}
		}
	} catch (error) {
		lines.push(`(the log could not be read to its end: ${error.message})`);
	}
	return lines;
}

async function job(id, seconds = 900) {
	const end = Date.now() + seconds * 1000;
	for (;;) {
		const view = await query("jobs.get", { id });
		if (view.state !== "running" && view.state !== "queued") {
			return { ...view, log: await log(id) };
		}
		if (Date.now() > end)
			throw new Error(`the job still runs: ${JSON.stringify(view)}`);
		await pause(500);
	}
}

async function drive(name) {
	const { drives } = await query("disk.drives");
	const found = drives.find((one) => one.path === `/dev/${name}`);
	if (!found) throw new Error(`neod does not list ${name}`);
	return found;
}

async function attach(name, how) {
	const one = await drive(name);
	const { jobId, slot } = await mutate("disk.data.attach", {
		driveId: one.id,
		expect: driveLayoutDigest(one),
		...how(one),
	});
	return waits ? { slot, ...(await job(jobId)) } : { slot, jobId };
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const raw = async (method, path, body, more = {}) => {
	const r = await fetch(`${BASE}${path}`, {
		method,
		headers: {
			...headers,
			origin: "http://localhost:8080",
			"x-neo-csrf": session.csrf,
			...more,
		},
		body,
	});
	if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
	return r;
};

const commands = {
	/** A file of random bytes into Drop, as the page sends it: its hash. */
	"drop-put": async () => {
		const bytes = randomBytes(Number(b));
		const json = { "content-type": "application/json" };
		const begin = { name: a, size: bytes.length, kind: "file" };
		const { id, chunkBytes } = await (
			await raw("POST", "/api/drop/upload/begin", JSON.stringify(begin), json)
		).json();
		for (let at = 0; at < bytes.length; at += chunkBytes) {
			const part = bytes.subarray(at, at + chunkBytes);
			await raw("PUT", `/api/drop/upload/${id}?offset=${at}`, part, {
				"content-type": "application/octet-stream",
				"x-neo-sha256": sha(part),
			});
		}
		await raw("POST", `/api/drop/upload/${id}/commit`, "{}", json);
		// a slow target takes the file after the answer
		for (let tries = 0; tries < 60; tries += 1) {
			const { items } = await query("drop.items.list", {});
			if (items.some((one) => one.name === a)) return sha(bytes);
			await pause(1000);
		}
		throw new Error(`Drop does not list ${a} after a minute`);
	},
	/** The hash of an item, read back through neod. */
	"drop-get": async () => {
		const { items } = await query("drop.items.list", {});
		const item = items.find((one) => one.name === a);
		if (!item) throw new Error(`Drop does not list ${a}`);
		const r = await raw("GET", `/api/drop/item/${item.id}/content`);
		return sha(Buffer.from(await r.arrayBuffer()));
	},
	query: () => query(a, b === undefined ? undefined : JSON.parse(b)),
	mutate: () => mutate(a, b === undefined ? {} : JSON.parse(b)),
	job: () => job(a, b === undefined ? undefined : Number(b)),
	confirm: () => mutate("auth.confirm", { password: PASSWORD }),
	peek: async () => {
		const one = await drive(a);
		return mutate("disk.data.peek", {
			driveId: one.id,
			expect: driveLayoutDigest(one),
			partition: b ?? null,
		});
	},
	erase: async () => {
		await mutate("auth.confirm", { password: PASSWORD });
		return attach(a, (one) => ({
			mode: "erase",
			name: b,
			confirm: erasePhrase(one),
		}));
	},
	partition: async () => {
		await mutate("auth.confirm", { password: PASSWORD });
		const one = await drive(a);
		return mutate("disk.drive.partition", {
			driveId: one.id,
			expect: driveLayoutDigest(one),
			table: "gpt",
			parts: JSON.parse(b),
			confirm: erasePhrase(one),
		});
	},
	format: async () => {
		await mutate("auth.confirm", { password: PASSWORD });
		const one = await drive(a);
		return mutate("disk.drive.format", {
			target: b,
			driveId: one.id,
			expect: driveLayoutDigest(one),
			fs: "ext4",
			label: c,
			confirm: erasePhrase(one),
		});
	},
	keep: () =>
		attach(a, () => ({
			mode: "keep",
			partition: b,
			name: c,
			takeOver: d === "takeOver",
		})),
};

try {
	console.log(JSON.stringify({ answer: (await commands[cmd]()) ?? null }));
} catch (error) {
	console.log(JSON.stringify({ error: error.message }));
	process.exitCode = 1;
}
