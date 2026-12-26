// A signed-in caller of neo's tRPC API for the harness (run inside the guest: /opt/neo/node/bin/node neoapi.mjs ...). The way the web app does it:
// the session cookie and the CSRF token are kept in /var/tmp/neoapi.session between calls.
//
//   neoapi.mjs setup TOKEN PASSWORD       owner setup from the installer's setup link
//   neoapi.mjs login PASSWORD
//   neoapi.mjs mutate PROC JSON
//   neoapi.mjs query PROC [JSON]
//   neoapi.mjs job ID [SECONDS]           waits for a job and prints its final view
// Prints the JSON of the answer. Exit 1 on an error answer.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const BASE = process.env.NEO_BASE ?? "http://127.0.0.1:8080";
const ORIGIN = "http://localhost:8080";
const SESSION = "/var/tmp/neoapi.session";
const [, , cmd, a, b] = process.argv;

function loadSession() {
	try {
		return JSON.parse(readFileSync(SESSION, "utf8"));
	} catch {
		return { cookie: "", csrf: "" };
	}
}
const session = loadSession();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body, withSession = true) {
	const headers = { "content-type": "application/json", origin: ORIGIN };
	if (withSession) {
		headers.cookie = session.cookie;
		headers["x-neo-csrf"] = session.csrf;
	}
	return fetch(`${BASE}/trpc/${path}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

async function get(path, input) {
	const url = new URL(`${BASE}/trpc/${path}`);
	if (input !== undefined) url.searchParams.set("input", JSON.stringify(input));
	const r = await fetch(url, { headers: { cookie: session.cookie } });
	return r.json();
}

// What `auth.login` says while it takes no further sign-in from an address for the moment: five starts to wait within a
// minute, or the one waiting place is still held by a sign-in before.
const NOT_YET = [
	"Try again in a minute.",
	"Another browser is waiting for approval.",
];

/** `auth.login`, sent again every 7.5 s while neod takes none yet: 75 s at most. */
async function askToSignIn(password) {
	for (let more = 0; ; more++) {
		const r = await post("auth.login", { password }, false);
		const body = await r.json();
		const said = body?.error?.message ?? "";
		if (more >= 10 || !NOT_YET.some((words) => said.startsWith(words)))
			return { r, body };
		await sleep(7500);
	}
}

async function login(password) {
	const { r, body } = await askToSignIn(password);
	const cookies = (r.headers.getSetCookie?.() ?? []).map(
		(c) => c.split(";")[0],
	);
	let data = body?.result?.data;
	if (data?.kind === "approval") {
		// A browser the panel does not know waits for the owner's approval (the owner at the machine: `neo device approve <code>`,
		// with the code the waiting page shows). The harness is that owner. The code names this sign-in; the button would
		// approve nothing while two wait, or once a second one has asked.
		const { spawnSync } = await import("node:child_process");
		let state = "waiting";
		for (let i = 0; i < 60 && state !== "approved"; i++) {
			if (i % 5 === 0)
				spawnSync("neo", ["device", "approve", data.code ?? "--button"], {
					encoding: "utf8",
				});
			const a = await post(
				"auth.approval",
				{ challenge: data.challenge },
				false,
			);
			cookies.push(
				...(a.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]),
			);
			state = (await a.json())?.result?.data ?? "waiting";
			if (state === "expired") throw new Error("the sign-in approval expired");
			if (state !== "approved") await sleep(2000);
		}
		session.cookie = cookies.join("; ");
		const me = await fetch(`${BASE}/trpc/auth.me`, {
			headers: { cookie: session.cookie },
		});
		data = (await me.json())?.result?.data;
	} else {
		session.cookie = cookies.find((c) => c.startsWith("neo_session=")) ?? "";
	}
	session.csrf = data?.csrfToken ?? "";
	if (!session.cookie || !session.csrf)
		throw new Error(`login failed: ${JSON.stringify(body)}`);
	writeFileSync(SESSION, JSON.stringify(session), { mode: 0o600 });
}

function out(answer) {
	console.log(JSON.stringify(answer?.result?.data ?? answer));
	if (answer?.error) process.exit(1);
}

if (cmd === "setup") {
	const r = await post("auth.setup", { token: a, password: b }, false);
	const body = await r.json();
	if (!JSON.stringify(body).includes('"ok":true'))
		throw new Error(`auth.setup: ${JSON.stringify(body)}`);
	await login(b);
	console.log("owner set up, signed in");
} else if (cmd === "login") {
	await login(a);
	console.log("signed in");
} else if (cmd === "mutate") {
	const body = a && b ? JSON.parse(b) : {};
	if (
		body &&
		typeof body === "object" &&
		"opId" in body &&
		body.opId === "auto"
	)
		body.opId = randomUUID();
	out(await (await post(a, body)).json());
} else if (cmd === "query") {
	out(await get(a, b === undefined ? undefined : JSON.parse(b)));
} else if (cmd === "job") {
	const limit = Date.now() + Number(b ?? 600) * 1000;
	for (;;) {
		const answer = await get("jobs.get", { id: a });
		const job = answer?.result?.data;
		if (job && job.state !== "running" && job.state !== "queued") {
			console.log(JSON.stringify(job));
			process.exit(job.state === "succeeded" ? 0 : 1);
		}
		if (Date.now() > limit) {
			console.log(JSON.stringify(answer));
			process.exit(2);
		}
		await sleep(1000);
	}
} else {
	console.error("usage: neoapi.mjs setup|login|mutate|query|job ...");
	process.exit(2);
}
