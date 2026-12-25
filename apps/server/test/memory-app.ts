import { randomBytes, randomUUID } from "node:crypto";
import { DEFAULT_GATEWAY_SETTINGS, type MemoryRow } from "@neo/shared";
import { setting } from "../src/db/schema.js";
import {
	type AppHarness,
	type AppHarnessOptions,
	createAppHarness,
	PASSWORD,
} from "./assistant-app.js";

// What the tests of Memory in the running app share: the server with the feature on, a signed-in owner, and computers that
// talk to the device routes as Caddy would deliver them. Made-up names and conversations only.

export const AT = 1_800_000_000_000;

export async function startMemoryApp(
	dir: string,
	options: Partial<AppHarnessOptions> = {},
) {
	const h: AppHarness = await createAppHarness({
		features: ["home", "memory", "gateway"],
		...options,
		// the gateway's private names, as the owner sets them up
		seed: (db) => {
			options.seed?.(db);
			db.insert(setting)
				.values({
					key: "gateway",
					value: {
						...DEFAULT_GATEWAY_SETTINGS,
						names: { base: "example.com", sub: "lab" },
					},
					updatedAt: 1,
				})
				// a second start over the same database has it already
				.onConflictDoNothing()
				.run();
		},
		appDeps: {
			dataKey: randomBytes(32),
			memory: { dir },
			...options.appDeps,
		},
	});
	const session = await h.login();

	/** A tRPC query's data; throws with the answer when it is refused. */
	async function get<T = never>(path: string, input?: unknown): Promise<T> {
		const res = await session.query(path, input);
		if (res.status !== 200) throw new Error(JSON.stringify(res.body));
		return res.body.result.data as T;
	}
	async function run<T = never>(path: string, input?: unknown): Promise<T> {
		const res = await session.mutate(path, input);
		if (res.status !== 200) throw new Error(JSON.stringify(res.body));
		return res.body.result.data as T;
	}
	/** The password step a critical call needs. */
	const confirm = () => run("auth.confirm", { password: PASSWORD });

	const post = (route: string, body: unknown, token?: string) =>
		h.app.inject({
			method: "POST",
			url: `/api/memory/device/${route}`,
			remoteAddress: "127.0.0.1",
			headers: {
				"x-neo-listener": "internal",
				"content-type": "application/json",
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
			payload: JSON.stringify(body),
		});

	/** A connected computer; `installation`: the id of its installation. */
	async function computer(name: string, installation?: string) {
		const invite = await run<{ command: string }>("memory.invite");
		const code = /connect\/([0-9A-Z-]+) /.exec(invite.command)?.[1];
		const connected = await post("connect", {
			v: 1,
			code,
			name,
			platform: "linux",
			...(installation && { installation }),
		});
		const { device, token } = connected.json() as {
			device: string;
			token: string;
		};
		/** A folder of this computer; `localId`: one it had before. */
		const folder = (folderName: string, localId: string = randomUUID()) => {
			const hello = (extra: object = {}) =>
				post(
					"hello",
					{ v: 1, folders: [{ localId, name: folderName, ...extra }] },
					token,
				);
			return {
				localId,
				hello,
				answer: (answer: string, extra: Record<string, unknown> = {}) =>
					post(
						"answer",
						{ v: 1, localId, name: folderName, answer, ...extra },
						token,
					),
				/** As the plugin does: it asks which Yes is in force and names it with the rows. */
				send: async (externalId: string, rows: MemoryRow[], title?: string) => {
					const heard = (await hello()).json() as {
						projects?: { yesAt?: number }[];
					};
					const yesAt = heard.projects?.[0]?.yesAt;
					return post(
						"rows",
						{
							v: 1,
							localId,
							session: externalId,
							...(title !== undefined && { title }),
							...(yesAt !== undefined && { yesAt }),
							rows,
						},
						token,
					);
				},
			};
		};
		return { device, token, folder };
	}

	return { h, session, get, run, confirm, computer, post };
}

export type MemoryApp = Awaited<ReturnType<typeof startMemoryApp>>;

export const message = (
	uuid: string,
	text: string,
	daysOld = 0,
): MemoryRow => ({
	uuid,
	at: AT - daysOld * 86_400_000,
	kind: "message",
	text,
});
