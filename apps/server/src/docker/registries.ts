import { randomBytes } from "node:crypto";
import { NeoError, type Registry, type RegistryInput } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { registry } from "../db/schema.js";
import type { SecretStore } from "../secrets/store.js";
import {
	checkLogin,
	parseImageName,
	type RegistryOptions,
} from "./registry.js";

type Row = typeof registry.$inferSelect;

/** The host of Docker Hub as Docker names it in a login: all three spellings are one registry. */
export const normaliseHost = (host: string): string => {
	const lower = host.toLowerCase();
	return lower === "index.docker.io" || lower === "registry-1.docker.io"
		? "docker.io"
		: lower;
};

const view = (row: Row): Registry => ({
	id: row.id,
	host: row.host,
	username: row.username,
	note: row.note,
	allowLan: row.allowLan,
	lastCheck: row.lastCheck ?? null,
});

/**
 * The logins for private registries. The password lives only in the vault (`registry/<id>/password`) and in the
 * per-call Docker config of a pull; no view, list or log line has it.
 */
export class Registries {
	constructor(
		private readonly db: Db,
		private readonly secrets: SecretStore,
		private readonly clock: () => number,
		private readonly net: Pick<RegistryOptions, "testRegistry" | "isSafe"> = {},
	) {}

	list(): Registry[] {
		return this.db
			.select()
			.from(registry)
			.all()
			.sort((a, b) => a.host.localeCompare(b.host))
			.map(view);
	}

	private row(id: string): Row {
		const row = this.db
			.select()
			.from(registry)
			.where(eq(registry.id, id))
			.get();
		if (!row) throw new NeoError("NOT_FOUND", "No such registry login");
		return row;
	}

	byHost(host: string): Row | undefined {
		return this.db
			.select()
			.from(registry)
			.where(eq(registry.host, normaliseHost(host)))
			.get();
	}

	/** The credential for the registry of an image reference, if the owner stored one. */
	credentialFor(ref: string): {
		host: string;
		username: string;
		password: string;
		allowLan: boolean;
	} | null {
		const row = this.byHost(parseImageName(ref).registry);
		if (!row || !this.secrets.available) return null;
		const password = this.secrets.get(`registry/${row.id}/password`);
		return password
			? {
					host: row.host,
					username: row.username,
					password: password.reveal(),
					allowLan: row.allowLan,
				}
			: null;
	}

	add(input: RegistryInput): Registry {
		if (!this.secrets.available)
			throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
		const host = normaliseHost(input.host);
		if (this.byHost(host))
			throw new NeoError("CONFLICT", `There is a login for ${host} already`);
		if (/[\0\r\n]/.test(input.username) || /[\0\r\n]/.test(input.password))
			throw new NeoError(
				"INVALID",
				"The credentials contain a control character",
			);
		const id = randomBytes(12).toString("base64url");
		this.secrets.put(`registry/${id}/password`, input.password);
		this.db
			.insert(registry)
			.values({
				id,
				host,
				username: input.username,
				note: input.note,
				allowLan: input.allowLan === true,
				lastCheck: null,
				createdAt: this.clock(),
			})
			.run();
		return view(this.row(id));
	}

	remove(id: string): void {
		const row = this.row(id);
		this.db.delete(registry).where(eq(registry.id, row.id)).run();
		if (this.secrets.available)
			this.secrets.deletePrefix(`registry/${row.id}/`);
	}

	/** Logs in once (token service or basic auth) and stores the outcome; the answer says what the registry said. */
	async test(id: string): Promise<Registry> {
		const row = this.row(id);
		const password = this.secrets.available
			? this.secrets.get(`registry/${row.id}/password`)
			: null;
		let outcome: { at: number; ok: boolean; error: string | null };
		if (!password) {
			outcome = {
				at: this.clock(),
				ok: false,
				error: "The stored password is missing",
			};
		} else {
			try {
				await checkLogin(
					row.host,
					{ username: row.username, password: password.reveal() },
					{ allowLan: row.allowLan, ...this.net },
				);
				outcome = { at: this.clock(), ok: true, error: null };
			} catch (error) {
				outcome = {
					at: this.clock(),
					ok: false,
					error:
						error instanceof Error ? error.message.slice(0, 200) : "failed",
				};
			}
		}
		this.db
			.update(registry)
			.set({ lastCheck: outcome })
			.where(eq(registry.id, row.id))
			.run();
		return view(this.row(id));
	}
}

/**
 * The stored logins that the images of a stack need, one per registry, for `docker compose pull`. A reference that
 * does not parse is skipped (Compose reports it); a login is only ever used for the registry it was stored for.
 */
export function registryLogins(
	registries: Registries,
	images: string[],
): { host: string; username: string; password: string }[] {
	const out = new Map<
		string,
		{ host: string; username: string; password: string }
	>();
	for (const image of images) {
		if (image === "") continue;
		try {
			const c = registries.credentialFor(image);
			if (c && !out.has(c.host))
				out.set(c.host, {
					host: c.host,
					username: c.username,
					password: c.password,
				});
		} catch {
			// not an image reference neo can read: Compose will say what is wrong with it
		}
	}
	return [...out.values()];
}
