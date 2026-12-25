import {
	RECORD_MODELS,
	type RecordModel,
	roomFor,
	stillRuns,
} from "@neo/shared";
import {
	type AdapterFactory,
	type AdapterPayload,
	errors,
} from "oidc-provider";
import { NeodUnavailable, type SignInApi } from "./api-client.js";

// The provider writes a record for every anonymous call and never cleans up. So what is nobody's stays here, in memory and
// with a limit: every sign-in in progress, and every session before somebody signed in. The rest goes to neod.

/** How many records of nobody are kept, in all and of one network; what happens when full is `roomFor`'s to say. */
export const MEMORY_RECORDS_MAX = 1000;
export const MEMORY_RECORDS_PER_NETWORK = 100;
const QUIET = 10;

const inNeod = (name: string): name is RecordModel =>
	(RECORD_MODELS as readonly string[]).includes(name);

/** neod holds as many records as it takes. */
export class NeodFull extends NeodUnavailable {
	constructor() {
		super();
		this.name = "NeodFull";
	}
}

/** No room for one more sign-in of this network. */
export class SignInsFull extends NeodUnavailable {
	constructor() {
		super();
		this.name = "SignInsFull";
	}
}

export interface Memory {
	max?: number;
	perNetwork?: number;
	quiet?: number;
	/** The network of the request being answered. */
	network?: () => string;
}

interface Held {
	network: string;
	model: string;
	payload: AdapterPayload;
	until: number;
	/** How long it was to live: see `stillRuns`. */
	span: number;
}

export function createAdapter(
	api: Pick<SignInApi, "client" | "records">,
	memory: Memory = {},
): AdapterFactory {
	const limits = {
		max: memory.max ?? MEMORY_RECORDS_MAX,
		perNetwork: memory.perNetwork ?? MEMORY_RECORDS_PER_NETWORK,
		quiet: memory.quiet ?? QUIET,
	};
	/** In the order written, so the first is the oldest. */
	const held = new Map<string, Held>();
	const key = (model: string, id: string) => `${model} ${id}`;
	const live = (at: string): Held | undefined => {
		const row = held.get(at);
		if (row && stillRuns(row.until, Date.now(), row.span)) return row;
		held.delete(at);
		return undefined;
	};
	const keep = (
		model: string,
		id: string,
		payload: AdapterPayload,
		expiresIn: number,
	) => {
		const at = key(model, id);
		const there = live(at);
		const network = there?.network ?? memory.network?.() ?? "";
		if (!there) {
			for (const [other, row] of held)
				if (!stillRuns(row.until, Date.now(), row.span)) held.delete(other);
			const room = roomFor(
				[...held].map(([other, row]) => [other, row.network] as const),
				network,
				limits,
			);
			if (room === "no") throw new SignInsFull();
			if (room !== "yes") held.delete(room.drop);
		}
		held.delete(at);
		held.set(at, {
			model,
			network,
			payload: structuredClone(payload),
			until: Date.now() + expiresIn * 1000,
			span: expiresIn * 1000,
		});
	};

	return (model) => ({
		async upsert(id, payload, expiresIn = 600) {
			// a session is somebody's from the moment it names an account
			if (!inNeod(model) || (model === "Session" && !payload.accountId))
				return keep(model, id, payload, expiresIn);
			held.delete(key(model, id));
			const kept = await api.records.upsert(
				model,
				id,
				payload as Record<string, unknown>,
				expiresIn,
			);
			if (kept === "full") throw new NeodFull();
		},
		async find(id) {
			if (model === "Client") return (await api.client(id)) ?? undefined;
			const row = live(key(model, id));
			if (row) return structuredClone(row.payload);
			if (!inNeod(model)) return undefined;
			return (await api.records.find(model, id)) ?? undefined;
		},
		async findByUid(uid) {
			for (const [at, row] of held)
				if (row.model === model && row.payload.uid === uid && live(at))
					return structuredClone(row.payload);
			if (!inNeod(model)) return undefined;
			return (await api.records.findByUid(model, uid)) ?? undefined;
		},
		async findByUserCode() {
			return undefined;
		},
		async consume(id) {
			if (!inNeod(model)) return;
			// used between the look and now: by another request at the same moment
			if (!(await api.records.consume(model, id)))
				throw new errors.InvalidGrant("grant already used");
		},
		async destroy(id) {
			// what is held here never reached neod
			if (held.delete(key(model, id))) return;
			if (inNeod(model)) await api.records.destroy(model, id);
		},
		async revokeByGrantId(grantId) {
			if (inNeod(model)) await api.records.revokeByGrantId(grantId);
		},
	});
}
