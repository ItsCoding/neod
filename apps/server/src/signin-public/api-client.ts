import { Agent, request } from "node:http";
import {
	PasskeyOptionsReply,
	PasskeyRefusal,
	PasskeyVerifyAsk,
	PasskeyVerifyReply,
	ProviderClient,
	type RecordModel,
	RecordReply,
	SIGNIN_ID,
	type SignedIn,
	SignInAccount,
	SignInConfig,
	type SignInEvent,
} from "@neo/shared";

// neo-signin-public's side of neod's socket. Like the rest of `signin-public/` it imports no database, no secrets and
// nothing of neod: all it can do is ask, and pass on what neod answers. Every answer is checked, and anything that is not
// the agreed one counts as neod not being there.

export class NeodUnavailable extends Error {
	constructor() {
		super("neod did not answer");
		this.name = "NeodUnavailable";
	}
}

/** The provider's records as neod keeps them. */
export interface RecordStore {
	upsert(
		model: RecordModel,
		id: string,
		payload: Record<string, unknown>,
		expiresInS: number,
	): Promise<"stored" | "full">;
	find(model: RecordModel, id: string): Promise<Record<string, unknown> | null>;
	findByUid(
		model: RecordModel,
		uid: string,
	): Promise<Record<string, unknown> | null>;
	/** False when it was used before. */
	consume(model: RecordModel, id: string): Promise<boolean>;
	destroy(model: RecordModel, id: string): Promise<void>;
	revokeByGrantId(grantId: string): Promise<void>;
}

export interface SignInApi {
	/** Null while neod has nothing to sign in with: the feature is off, no name is published or there is no key. */
	config(): Promise<SignInConfig | null>;
	client(id: string): Promise<ProviderClient | null>;
	account(sub: string, clientId?: string): Promise<SignInAccount | null>;
	records: RecordStore;
	/** `ip` is the visitor's: neod holds only so many challenges of one network. */
	passkeyOptions(
		interaction: string,
		ip?: string,
	): Promise<Record<string, unknown>>;
	passkeyVerify(
		input: PasskeyVerifyAsk,
	): Promise<{ sub: string } | PasskeyRefusal>;
	/** Never fails: an event that does not arrive is lost. */
	event(reason: SignInEvent["reason"], client?: string): Promise<void>;
	/** An app was given a code, for neod's activity log. Never fails. */
	signedIn(entry: SignedIn): Promise<void>;
}

const MAX_ANSWER_BYTES = 256 * 1024;

interface Parser<T> {
	safeParse(value: unknown): { success: true; data: T } | { success: false };
}

interface Reply {
	status: number;
	body: string;
}

const read = <T>(reply: Reply, schema: Parser<T>): T => {
	let value: unknown;
	try {
		value = JSON.parse(reply.body);
	} catch {
		throw new NeodUnavailable();
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new NeodUnavailable();
	return parsed.data;
};

const ids = (...all: string[]) => all.every((id) => SIGNIN_ID.test(id));

export class SocketSignInApi implements SignInApi {
	private readonly agent = new Agent({ keepAlive: true, maxSockets: 32 });

	constructor(
		private readonly socketPath: string,
		private readonly timeoutMs = 10_000,
	) {}

	close(): void {
		this.agent.destroy();
	}

	private call(method: string, path: string, body?: unknown): Promise<Reply> {
		return new Promise((resolve, reject) => {
			const fail = () => reject(new NeodUnavailable());
			const text = body === undefined ? undefined : JSON.stringify(body);
			const req = request(
				{
					socketPath: this.socketPath,
					method,
					path,
					agent: this.agent,
					headers:
						text === undefined
							? {}
							: {
									"content-type": "application/json",
									"content-length": Buffer.byteLength(text),
								},
					signal: AbortSignal.timeout(this.timeoutMs),
				},
				(res) => {
					const parts: Buffer[] = [];
					let size = 0;
					res.on("data", (piece: Buffer) => {
						size += piece.length;
						if (size > MAX_ANSWER_BYTES) res.destroy(new NeodUnavailable());
						else parts.push(piece);
					});
					res.on("error", fail);
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							body: Buffer.concat(parts).toString("utf8"),
						}),
					);
				},
			);
			req.on("error", fail);
			req.end(text);
		});
	}

	/** A `GET`: the answer, or null for 404. */
	private async lookUp<T>(path: string, schema: Parser<T>): Promise<T | null> {
		const reply = await this.call("GET", path);
		if (reply.status === 404) return null;
		if (reply.status !== 200) throw new NeodUnavailable();
		return read(reply, schema);
	}

	/** A call that is done when neod answers 204. */
	private async done(method: string, path: string): Promise<void> {
		const reply = await this.call(method, path);
		if (reply.status !== 204) throw new NeodUnavailable();
	}

	config(): Promise<SignInConfig | null> {
		return this.lookUp("/config", SignInConfig);
	}

	async client(id: string): Promise<ProviderClient | null> {
		return ids(id) ? this.lookUp(`/client/${id}`, ProviderClient) : null;
	}

	async account(sub: string, clientId?: string): Promise<SignInAccount | null> {
		if (!ids(sub, ...(clientId === undefined ? [] : [clientId]))) return null;
		const query = clientId === undefined ? "" : `?client=${clientId}`;
		return this.lookUp(`/account/${sub}${query}`, SignInAccount);
	}

	readonly records: RecordStore = {
		upsert: async (model, id, payload, expiresIn) => {
			if (!ids(id)) throw new NeodUnavailable();
			const reply = await this.call("PUT", `/record/${model}/${id}`, {
				payload,
				expiresIn,
			});
			if (reply.status === 204) return "stored";
			if (reply.status === 429) return "full";
			throw new NeodUnavailable();
		},
		find: async (model, id) =>
			ids(id)
				? ((await this.lookUp(`/record/${model}/${id}`, RecordReply))
						?.payload ?? null)
				: null,
		findByUid: async (model, uid) =>
			ids(uid)
				? ((await this.lookUp(`/record/${model}/by-uid/${uid}`, RecordReply))
						?.payload ?? null)
				: null,
		consume: async (model, id) => {
			if (!ids(id)) return false;
			const reply = await this.call("POST", `/record/${model}/${id}/consume`);
			if (reply.status === 204) return true;
			if (reply.status === 409) return false;
			throw new NeodUnavailable();
		},
		destroy: async (model, id) => {
			if (ids(id)) await this.done("DELETE", `/record/${model}/${id}`);
		},
		revokeByGrantId: async (grantId) => {
			if (ids(grantId)) await this.done("DELETE", `/grant/${grantId}`);
		},
	};

	async passkeyOptions(
		interaction: string,
		ip?: string,
	): Promise<Record<string, unknown>> {
		const reply = await this.call("POST", "/passkey/options", {
			interaction,
			...(ip === undefined ? {} : { ip }),
		});
		if (reply.status !== 200) throw new NeodUnavailable();
		return read(reply, PasskeyOptionsReply).options;
	}

	async passkeyVerify(
		input: PasskeyVerifyAsk,
	): Promise<{ sub: string } | PasskeyRefusal> {
		const reply = await this.call(
			"POST",
			"/passkey/verify",
			PasskeyVerifyAsk.parse(input),
		);
		if (reply.status === 200) return read(reply, PasskeyVerifyReply);
		if (reply.status === 403) return read(reply, PasskeyRefusal);
		throw new NeodUnavailable();
	}

	async signedIn(entry: SignedIn): Promise<void> {
		if (!ids(entry.sub, entry.client)) return;
		await this.call("POST", "/signed-in", entry).catch(() => undefined);
	}

	async event(reason: SignInEvent["reason"], client?: string): Promise<void> {
		await this.call("POST", "/event", {
			reason,
			...(client !== undefined && ids(client) ? { client } : {}),
		}).catch(() => undefined);
	}
}
