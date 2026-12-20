import { DEFAULT_DOCKER_RETENTION, DockerRetentionSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "docker.retention";

/** The stored retention over the defaults; anything stored that no longer validates falls back to them. */
export function readDockerRetention(db: Db): DockerRetentionSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const stored = DockerRetentionSettings.safeParse(row?.value);
	return stored.success ? stored.data : { ...DEFAULT_DOCKER_RETENTION };
}

export function writeDockerRetention(
	db: Db,
	next: DockerRetentionSettings,
	now: number,
): DockerRetentionSettings {
	const value = DockerRetentionSettings.parse(next);
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return value;
}
