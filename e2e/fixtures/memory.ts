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
	/** The computer knows a person typed it: only then may a fact from it count as said by the owner. */
	typed?: true;
	/** Its id, where a note says which rows it is about. */
	uuid?: string;
}

export async function connectComputer(
	server: MockServer,
	command: string,
	name: string,
	platform: "linux" | "darwin" = "darwin",
	/** The random id of an installation: two connections that say the same are one computer. */
	installation?: string,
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
		...(installation ? { installation } : {}),
	})) as { token: string };

	const folders = new Map<string, string>();
	const localId = (folder: string) => {
		const known = folders.get(folder) ?? randomUUID();
		folders.set(folder, known);
		return known;
	};
	let at = Date.now() - 2 * 3_600_000;
	const hello = (folder: string) =>
		send(
			"hello",
			{ v: 1, folders: [{ localId: localId(folder), name: folder }] },
			token,
		) as Promise<{ projects: { yesAt?: number }[] }>;
	return {
		/** Running notes of one session, and its summary, as the plugin delivers them. */
		notes: async (folder: string, session: string, body: object) => {
			const yesAt = (await hello(folder)).projects[0]?.yesAt;
			return send(
				"notes",
				{
					v: 1,
					localId: localId(folder),
					session,
					...(yesAt === undefined ? {} : { yesAt }),
					...body,
				},
				token,
			);
		},
		/** What its note calls took, and why it paused. */
		noteStatus: (folder: string, calls: object[], pauses: object[] = []) =>
			send(
				"note-status",
				{
					v: 1,
					calls: calls.map((call) => ({ localId: localId(folder), ...call })),
					pauses: pauses.map((pause) => ({
						localId: localId(folder),
						...pause,
					})),
				},
				token,
			),
		/** The random id the computer keeps for a folder, and taking over another connection's. */
		folderId: localId,
		sameFolder: (folder: string, id: string) => {
			folders.set(folder, id);
		},
		/** As the plugin does at its first contact: the No or "Only facts" it remembers of a folder. */
		holds: (folder: string, answer: "no" | "facts") =>
			send(
				"hello",
				{
					v: 1,
					holds: [{ localId: localId(folder), answer, revision: 2, age: 0 }],
					folders: [],
				},
				token,
			),
		/** What it says of its claude-mem: how much is there, or a piece of the import. */
		claudeMem: (body: object) => send("import", { v: 1, ...body }, token),
		/** What the computer reports about its work: tokens, limits, commits, pull requests. */
		activity: async (folder: string, session: string, events: unknown[]) => {
			const yesAt = (await hello(folder)).projects[0]?.yesAt;
			return send(
				"activity",
				{
					v: 1,
					localId: localId(folder),
					session,
					...(yesAt === undefined ? {} : { yesAt }),
					events,
				},
				token,
			);
		},
		/** Asks about a folder, as the computer does before an answer: its name only. */
		ask: hello,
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
		) => {
			// rows are taken only under the Yes the computer has heard of
			const yesAt = (await hello(folder)).projects[0]?.yesAt;
			return send(
				"rows",
				{
					v: 1,
					localId: localId(folder),
					session,
					title,
					...(yesAt === undefined ? {} : { yesAt }),
					...(waiting === undefined ? {} : { waiting }),
					rows: rows.map((row) => {
						at += 45_000;
						return { uuid: randomUUID(), at, ...row };
					}),
				},
				token,
			);
		},
		/** A list ticked with the neod command, which then asks what became of it. */
		list: async (items: object[]) => {
			const { id } = (await send("list", { v: 1, items }, token)) as {
				id: string;
			};
			return async () =>
				((await send("list", { v: 1, id }, token)) as { state: string }).state;
		},
	};
}
