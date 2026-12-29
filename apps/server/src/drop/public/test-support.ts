import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fastify, {
	type FastifyInstance,
	type LightMyRequestResponse,
} from "fastify";
import {
	GRANT_HEADER,
	IP_HEADER,
	NEUTRAL_BODY,
	SHA_HEADER,
} from "../internal-protocol.js";
import { SocketApi } from "./api-client.js";
import { createPublicServer, type PublicDeps } from "./server.js";

// A fake of neo's internal socket, listening on a real unix socket, and a public server wired to it. For the tests of
// neo-drop-public only.

export interface FakeLink {
	id: string;
	token: string;
	kind: "download" | "upload";
	title: string;
	password?: string;
	revoked?: boolean;
	expired?: boolean;
	item?: {
		id: string;
		name: string;
		kind: "file" | "folder";
		data: Buffer;
		files?: { path: string; size: number }[];
	};
	remaining?: number;
	/** The file is still being uploaded. */
	pending?: boolean;
}

export interface Call {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	body?: Buffer;
}

export interface FakeNeo {
	links: FakeLink[];
	calls: Call[];
	hostname: string | null;
	/** The uploads that were committed: name and bytes. */
	committed: { linkId: string; name: string; data: Buffer }[];
	/** neod gives out as many downloads as it does at once. */
	full?: boolean;
	/** Makes the next answers of /resolve slow or fail. */
	down: boolean;
}

const grantOf = (link: FakeLink) => `g${link.id}.signature0123`;
const linkOfGrant = (fake: FakeNeo, header: unknown) => {
	if (typeof header !== "string") return undefined;
	return fake.links.find(
		(l) => grantOf(l) === header && !l.revoked && !l.expired,
	);
};

const viewOf = (link: FakeLink) => {
	const expiresAt = 1_900_000_000_000;
	if (link.pending) return { kind: "pending", title: link.title, expiresAt };
	if (link.kind === "upload") {
		return {
			kind: "upload",
			title: link.title,
			expiresAt,
			remainingBytes: link.remaining ?? 1_000_000,
		};
	}
	return {
		kind: "download",
		title: link.title,
		expiresAt,
		item: {
			id: link.item?.id,
			name: link.item?.name,
			kind: link.item?.kind,
			size: link.item?.data.length,
			files: link.item?.files ?? [],
			moreFiles: 0,
		},
	};
};

export async function startFakeNeo(): Promise<{
	fake: FakeNeo;
	socket: string;
	close: () => Promise<void>;
}> {
	const dir = mkdtempSync(join(tmpdir(), "neo-pub-"));
	const socket = join(dir, "api.sock");
	const fake: FakeNeo = {
		links: [],
		calls: [],
		hostname: "drop.example.test",
		committed: [],
		down: false,
	};
	const uploads = new Map<
		string,
		{ linkId: string; name: string; size: number; data: Buffer; done: boolean }
	>();
	const app: FastifyInstance = fastify({ logger: false });
	app.addContentTypeParser(
		"application/octet-stream",
		{ parseAs: "buffer", bodyLimit: 60 * 1024 * 1024 },
		(_request, body, done) => done(null, body),
	);
	app.addHook("preHandler", async (request) => {
		fake.calls.push({
			method: request.method,
			url: request.url,
			headers: { ...request.headers },
			body: Buffer.isBuffer(request.body) ? request.body : undefined,
		});
	});
	const gone = (reply: {
		code: (n: number) => { send: (b: unknown) => unknown };
	}) => reply.code(404).send(NEUTRAL_BODY);

	app.get("/config", async () => ({ hostname: fake.hostname }));
	app.post("/resolve", async (request, reply) => {
		if (fake.down) return reply.code(503).send({});
		const body = request.body as { token: string; password?: string };
		const link = fake.links.find((l) => l.token === body.token);
		if (!link || link.revoked || link.expired) return gone(reply);
		if (link.password !== undefined) {
			if (body.password === undefined) {
				return { state: "password", wrong: false };
			}
			if (body.password !== link.password) {
				return { state: "password", wrong: true };
			}
		}
		return { state: "ok", grant: grantOf(link), view: viewOf(link) };
	});

	app.get("/link", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		return link ? viewOf(link) : gone(reply);
	});

	const secure = (
		reply: { header: (n: string, v: string) => unknown },
		extra: Record<string, string>,
	) => {
		reply.header("x-content-type-options", "nosniff");
		reply.header("content-security-policy", "default-src 'none'");
		for (const [k, v] of Object.entries(extra)) reply.header(k, v);
	};
	for (const [suffix, zip] of [
		["content", false],
		["zip", true],
	] as const) {
		app.get(`/item/:id/${suffix}`, async (request, reply) => {
			const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
			const id = (request.params as { id: string }).id;
			if (!link?.item || link.item.id !== id) return gone(reply);
			if ((link.item.kind === "folder") !== zip) return gone(reply);
			if (fake.full) return reply.code(429).send({ error: "full" });
			secure(reply, {
				"content-type": zip ? "application/zip" : "application/octet-stream",
				"content-disposition": `attachment; filename="${link.item.name}"`,
			});
			return reply.send(link.item.data);
		});
	}

	// the preview of a link's picture: neod answers one range, and says so
	app.get("/item/:id/view", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		const id = (request.params as { id: string }).id;
		if (!link?.item?.data || link.item.id !== id) return gone(reply);
		const { data } = link.item;
		reply.header("x-content-type-options", "nosniff");
		reply.header("content-security-policy", "default-src 'none'; sandbox");
		reply.header("accept-ranges", "bytes");
		const asked = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
		if (!asked) return reply.type("image/jpeg").send(data);
		const [from, to] = [Number(asked[1]), Number(asked[2])];
		if (from >= data.length)
			return reply
				.code(416)
				.header("content-range", `bytes */${data.length}`)
				.send({ error: "range" });
		return reply
			.code(206)
			.type("image/jpeg")
			.header("content-range", `bytes ${from}-${to}/${data.length}`)
			.send(data.subarray(from, to + 1));
	});

	app.post("/upload/begin", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		if (link?.kind !== "upload") return gone(reply);
		const body = request.body as { name: string; size: number };
		if ((link.remaining ?? 1_000_000) < body.size) {
			return reply.code(413).send({ error: "too much", reason: "quota" });
		}
		const id = `u${uploads.size + 1}`;
		uploads.set(id, {
			linkId: link.id,
			name: body.name,
			size: body.size,
			data: Buffer.alloc(0),
			done: false,
		});
		return { id, chunkBytes: 50 * 1024 * 1024 };
	});
	app.put("/upload/:id/chunk", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		const up = uploads.get((request.params as { id: string }).id);
		if (!link || !up || up.linkId !== link.id) return gone(reply);
		const offset = Number((request.query as { offset: string }).offset);
		const data = request.body as Buffer;
		if (offset !== up.data.length) {
			return reply
				.code(409)
				.send({ error: "offset", reason: "offset", received: up.data.length });
		}
		const sha = request.headers[SHA_HEADER];
		if (sha !== createHash("sha256").update(data).digest("hex")) {
			return reply
				.code(422)
				.send({ error: "checksum", reason: "checksum", received: offset });
		}
		up.data = Buffer.concat([up.data, data]);
		return { received: up.data.length };
	});
	app.post("/upload/:id/commit", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		const up = uploads.get((request.params as { id: string }).id);
		if (!link || !up || up.linkId !== link.id) return gone(reply);
		if (up.data.length !== up.size) {
			return reply
				.code(409)
				.send({ reason: "incomplete", received: up.data.length });
		}
		up.done = true;
		fake.committed.push({ linkId: link.id, name: up.name, data: up.data });
		return { state: "done" };
	});
	app.get("/upload/:id/status", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		const up = uploads.get((request.params as { id: string }).id);
		if (!link || !up || up.linkId !== link.id) return gone(reply);
		return up.done
			? { state: "done" }
			: { state: "open", received: up.data.length };
	});
	app.post("/upload/:id/abort", async (request, reply) => {
		const link = linkOfGrant(fake, request.headers[GRANT_HEADER]);
		const id = (request.params as { id: string }).id;
		if (!link || uploads.get(id)?.linkId !== link.id) return gone(reply);
		uploads.delete(id);
		return { ok: true };
	});
	app.setNotFoundHandler((_request, reply) => gone(reply));

	await app.listen({ path: socket });
	return {
		fake,
		socket,
		close: async () => {
			await app.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export interface PublicRig {
	app: FastifyInstance;
	fake: FakeNeo;
	api: SocketApi;
	/** An inject helper that sends the right Host and the guest's address like Caddy does. */
	get: (
		url: string,
		over?: {
			headers?: Record<string, string>;
			method?: string;
			payload?: unknown;
		},
	) => Promise<LightMyRequestResponse>;
	close: () => Promise<void>;
}

export async function startPublic(
	over: Partial<PublicDeps> = {},
): Promise<PublicRig> {
	const neo = await startFakeNeo();
	const api = new SocketApi(neo.socket);
	const app = createPublicServer({
		api,
		hostname: () => neo.fake.hostname,
		peerOf: () => "127.0.0.1",
		...over,
	});
	await app.ready();
	return {
		app,
		fake: neo.fake,
		api,
		get: (url, extra = {}) =>
			app.inject({
				method: (extra.method ?? "GET") as "GET",
				url,
				headers: {
					host: "drop.example.test",
					"x-forwarded-for": "203.0.113.7",
					...extra.headers,
				},
				...(extra.payload === undefined
					? {}
					: { payload: extra.payload as string }),
			}),
		close: async () => {
			await app.close();
			api.close();
			await neo.close();
		},
	};
}

export { IP_HEADER };
