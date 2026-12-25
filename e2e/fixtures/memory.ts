import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import type { MockServer } from "./mock-server.ts";

// A made-up computer for Memory's specs. It talks to neod's receiving routes as a real one does through Caddy on loopback:
// the internal listener, no cookie, no Origin.

export interface FakeRow {
	kind: "message" | "answer" | "command" | "change" | "read";
	text: string;
	output?: string;
	file?: string;
}

export async function connectComputer(
	server: MockServer,
	command: string,
	name: string,
	platform: "linux" | "darwin" = "darwin",
) {
	const code = /\/memory\/connect\/([A-Za-z0-9_-]+)/.exec(command)?.[1];
	expect(code, "the command names a code").toBeTruthy();
	const port = new URL(server.baseURL).port;
	const send = async (route: string, body: unknown, token?: string) => {
		const reply = await fetch(
			`http://127.0.0.1:${port}/api/memory/device/${route}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-neo-listener": "internal",
					...(token ? { authorization: `Bearer ${token}` } : {}),
				},
				body: JSON.stringify(body),
			},
		);
		expect(reply.status, `${route}: ${await reply.clone().text()}`).toBe(200);
		return reply.json();
	};
	const { token } = (await send("connect", {
		v: 1,
		code,
		name,
		platform,
	})) as { token: string };

	const folders = new Map<string, string>();
	const localId = (folder: string) => {
		const known = folders.get(folder) ?? randomUUID();
		folders.set(folder, known);
		return known;
	};
	let at = Date.now() - 2 * 3_600_000;
	/** Asks about a folder, as the computer does before an answer: its name only. */
	const ask = (folder: string) =>
		send(
			"hello",
			{ v: 1, folders: [{ localId: localId(folder), name: folder }] },
			token,
		);
	/** The start of the answer in force: a computer names it with what it sends, so it asks first. */
	const since = async (folder: string) => {
		const heard = (await ask(folder)) as { projects: { yesAt?: number }[] };
		const yesAt = heard.projects[0]?.yesAt;
		return yesAt === undefined ? {} : { yesAt };
	};
	return {
		/** What the computer reports about its work: tokens, limits, commits, pull requests. */
		activity: async (folder: string, session: string, events: unknown[]) =>
			send(
				"activity",
				{
					v: 1,
					localId: localId(folder),
					session,
					...(await since(folder)),
					events,
				},
				token,
			),
		ask,
		answer: (
			folder: string,
			answer: "yes" | "facts" | "no",
			repository?: string,
		) =>
			send(
				"answer",
				{
					v: 1,
					localId: localId(folder),
					name: folder,
					answer,
					...(answer === "no"
						? {}
						: {
								older: true,
								folder: `~/code/${folder}`,
								...(repository ? { repository } : {}),
							}),
				},
				token,
			),
		rows: async (
			folder: string,
			session: string,
			title: string,
			rows: FakeRow[],
			waiting?: number,
		) =>
			send(
				"rows",
				{
					v: 1,
					localId: localId(folder),
					session,
					title,
					...(await since(folder)),
					...(waiting === undefined ? {} : { waiting }),
					rows: rows.map((row) => {
						at += 45_000;
						return { uuid: randomUUID(), at, ...row };
					}),
				},
				token,
			),
	};
}
