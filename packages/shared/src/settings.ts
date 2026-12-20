import { z } from "zod";

/**
 * Settings > Docker: how much deployment history and how many stack revisions neo keeps. Stored under the settings key
 * `docker.retention`; the defaults equal the values the stack code used before these were settings.
 */
export const DockerRetentionSettings = z.object({
	deployCount: z.number().int().min(10).max(200),
	deployDays: z.number().int().min(7).max(365),
	revisionsKept: z.number().int().min(5).max(100),
});
export type DockerRetentionSettings = z.infer<typeof DockerRetentionSettings>;

export const DEFAULT_DOCKER_RETENTION: DockerRetentionSettings = {
	deployCount: 50,
	deployDays: 90,
	revisionsKept: 20,
};
