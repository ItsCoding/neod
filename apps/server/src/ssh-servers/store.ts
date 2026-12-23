import { randomBytes } from "node:crypto";
import { Color, NeoError } from "@neo/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { sshServer } from "../db/schema.js";

/** At most this many servers are saved. */
export const SSH_SERVERS_MAX = 100;

export type SshServerRow = typeof sshServer.$inferSelect;
type Insert = typeof sshServer.$inferInsert;
export type NewSshServer = Omit<Insert, "id" | "createdAt" | "updatedAt">;
export type SshServerPatch = Partial<NewSshServer>;

const gone = () => new NeoError("NOT_FOUND", "There is no such server");

/** The colour is checked again as it is read: it goes out as data (terminal tabs). A broken one reads as blue, the default. */
const checked = (row: SshServerRow): SshServerRow =>
	Color.safeParse(row.colour).success ? row : { ...row, colour: "blue" };

/** The rows of `ssh_server`. It holds no secret; see `keys.ts` for those. */
export class SshServerStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number = Date.now,
	) {}

	/** Runs `fn` in one write transaction (a call within another one is a part of it). */
	transaction<T>(fn: () => T): T {
		return this.db.$client.transaction(fn).immediate();
	}

	list(): SshServerRow[] {
		return this.db
			.select()
			.from(sshServer)
			.orderBy(sql`${sshServer.name} COLLATE NOCASE`, asc(sshServer.id))
			.all()
			.map(checked);
	}

	get(id: string): SshServerRow | undefined {
		const row = this.db
			.select()
			.from(sshServer)
			.where(eq(sshServer.id, id))
			.get();
		return row && checked(row);
	}

	require(id: string): SshServerRow {
		const row = this.get(id);
		if (!row) throw gone();
		return row;
	}

	/** The servers that name `id` as their jump host, in the order of their names. */
	usedAsJumpBy(id: string): SshServerRow[] {
		return this.list().filter((row) => row.jumpId === id);
	}

	#nameFree(name: string, but?: string): void {
		const other = this.db
			.select({ id: sshServer.id })
			.from(sshServer)
			.where(sql`${sshServer.name} = ${name} COLLATE NOCASE`)
			.get();
		if (other && other.id !== but)
			throw new NeoError(
				"CONFLICT",
				`A server named ${name} is already saved.`,
			);
	}

	/** Throws when a server of this name could not be saved: asked before anything is done that needs the row. */
	assertCanInsert(name: string): void {
		const count =
			this.db.select({ n: sql<number>`count(*)` }).from(sshServer).get()?.n ??
			0;
		if (count >= SSH_SERVERS_MAX)
			throw new NeoError(
				"CONFLICT",
				`${SSH_SERVERS_MAX} servers are saved. Remove one first.`,
			);
		this.#nameFree(name);
	}

	insert(values: NewSshServer): SshServerRow {
		return this.transaction(() => {
			this.assertCanInsert(values.name);
			let id: string;
			do id = `srv-${randomBytes(4).toString("hex")}`;
			while (this.get(id));
			const now = this.clock();
			this.db
				.insert(sshServer)
				.values({ ...values, id, createdAt: now, updatedAt: now })
				.run();
			return this.require(id);
		});
	}

	update(id: string, patch: SshServerPatch): SshServerRow {
		return this.transaction(() => {
			this.require(id);
			if (patch.name !== undefined) this.#nameFree(patch.name, id);
			this.db
				.update(sshServer)
				.set({ ...patch, updatedAt: this.clock() })
				.where(eq(sshServer.id, id))
				.run();
			return this.require(id);
		});
	}

	delete(id: string): void {
		this.db.delete(sshServer).where(eq(sshServer.id, id)).run();
	}
}
