// neod's API as the owner in the panel, inside the guest of the power proof. The session is the one of neoapi.mjs
// (install/tools/state-lock/qemu/guest). Prints one line of JSON: {"answer": ...} or {"error": "neod's own sentence"}.
//
//   neod.mjs query PROC [JSON] | mutate PROC JSON      an `opId` of "auto" gets a value
//   neod.mjs job ID [SECONDS]                          waits for a job; its last view with its log

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = "http://127.0.0.1:8080";
const PASSWORD = "an owner password for the proof";
const session = JSON.parse(readFileSync("/var/tmp/neoapi.session", "utf8"));
const [cmd, a, b] = process.argv.slice(2);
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

const commands = {
	query: () => query(a, b === undefined ? undefined : JSON.parse(b)),
	mutate: () => mutate(a, b === undefined ? {} : JSON.parse(b)),
	job: () => job(a, b === undefined ? undefined : Number(b)),
	confirm: () => mutate("auth.confirm", { password: PASSWORD }),
};

try {
	console.log(JSON.stringify({ answer: (await commands[cmd]()) ?? null }));
} catch (error) {
	console.log(JSON.stringify({ error: error.message }));
	process.exitCode = 1;
}
