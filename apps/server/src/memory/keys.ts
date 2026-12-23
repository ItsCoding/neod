import { randomBytes } from "node:crypto";
import { memoryKeyName } from "@neo/shared";
import type { SecretStore } from "../secrets/store.js";

/** One key of 32 random bytes per project, sealed in the secret store as `memory/project/<id>`. */
export interface ProjectKeys {
	get(projectId: string): Buffer | null;
	/** The project's key, made when it has none. */
	ensure(projectId: string): Buffer;
	remove(projectId: string): void;
}

export function createProjectKeys(
	secrets: Pick<SecretStore, "get" | "put" | "delete">,
): ProjectKeys {
	const get = (projectId: string) => {
		const secret = secrets.get(memoryKeyName(projectId));
		return secret ? Buffer.from(secret.reveal(), "base64") : null;
	};
	return {
		get,
		ensure(projectId) {
			const have = get(projectId);
			if (have) return have;
			const key = randomBytes(32);
			secrets.put(memoryKeyName(projectId), key.toString("base64"));
			return key;
		},
		remove: (projectId) => secrets.delete(memoryKeyName(projectId)),
	};
}
