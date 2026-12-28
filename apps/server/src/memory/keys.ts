import { randomBytes } from "node:crypto";
import {
	memoryActivityKeyName,
	memoryFactKeyName,
	memoryKeyName,
	memoryNoteKeyName,
	memoryPageKeyName,
} from "@neo/shared";
import type { SecretStore } from "../secrets/store.js";

/** One key of 32 random bytes per project, sealed in the secret store as `memory/project/<id>`. */
export interface ProjectKeys {
	get(projectId: string): Buffer | null;
	/** The project's key, made when it has none. */
	ensure(projectId: string): Buffer;
	remove(projectId: string): void;
}

/**
 * The keys facts are sealed with: `memory/facts/<project>`, and `memory/facts/everywhere` for facts without a project (null).
 * Not the conversations' key: that one goes with a project's last conversation, and its facts stay.
 */
export interface FactKeys {
	get(projectId: string | null): Buffer | null;
	ensure(projectId: string | null): Buffer;
	remove(projectId: string | null): void;
}

type Secrets = Pick<SecretStore, "get" | "put" | "delete">;

function keysAt<Id>(secrets: Secrets, name: (id: Id) => string) {
	const get = (id: Id) => {
		const secret = secrets.get(name(id));
		return secret ? Buffer.from(secret.reveal(), "base64") : null;
	};
	return {
		get,
		ensure(id: Id) {
			const have = get(id);
			if (have) return have;
			const key = randomBytes(32);
			secrets.put(name(id), key.toString("base64"));
			return key;
		},
		remove: (id: Id) => secrets.delete(name(id)),
	};
}

/** The keys commit subjects, titles and notes are sealed with: `memory/activity/<project>`, or `…/everywhere` (null). */
export const createActivityKeys = (secrets: Secrets): FactKeys =>
	keysAt<string | null>(secrets, memoryActivityKeyName);

export const createProjectKeys = (secrets: Secrets): ProjectKeys =>
	keysAt<string>(secrets, memoryKeyName);

/** The keys running notes and summaries are sealed with: `memory/notes/<project>`. */
export const createNoteKeys = (secrets: Secrets): ProjectKeys =>
	keysAt<string>(secrets, memoryNoteKeyName);

export const createFactKeys = (secrets: Secrets): FactKeys =>
	keysAt<string | null>(secrets, memoryFactKeyName);

/** The one key names of topics are sealed with and known again by: `memory/topics`. */
export function createTopicKey(secrets: Secrets) {
	const key = keysAt<null>(secrets, () => "memory/topics");
	return { get: () => key.get(null), ensure: () => key.ensure(null) };
}

/** The keys paragraphs of pages are sealed with: `memory/pages/<project>`. Every paragraph is of one project. */
export const createPageKeys = (secrets: Secrets): ProjectKeys =>
	keysAt<string>(secrets, memoryPageKeyName);
