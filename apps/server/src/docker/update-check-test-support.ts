import { randomBytes } from "node:crypto";
import { createHost } from "@neo/host";
import type { BoxId } from "@neo/shared";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { Registries } from "./registries.js";
import { ImageUpdates } from "./update-check.js";

// The update check with two computers, for its own tests and for the automatic update's: what each has of one image, and
// what runs it.

export const BOX = "box-00000b02" as BoxId;
export const digest = (c: string) => `sha256:${c.repeat(64)}`;
export const REF = "example/far:1";
export const OTHER = "example/far:2";
export const NEW = digest("f");
export const OLD = digest("a");
/** What the registry says each tag is now. */
export const NOW: Record<string, string> = { [REF]: NEW, [OTHER]: digest("e") };

/** One image a computer has: the digest it was pulled with, its tag (none: an older copy), whether an app runs it. */
export interface Has {
	digest: string | null;
	tag?: string;
	runs?: boolean;
	byHand?: boolean;
}

export const runs = (d: string | null, tag = REF): Has => ({
	digest: d,
	tag,
	runs: true,
});
export const olderCopy = (d: string): Has => ({ digest: d });

/**
 * This server has `here`; box-2 has `there`. A container runs each image that says so: on box-2 that of neod's app `far`,
 * unless it is `byHand`. With `noApp`, neod has no app on box-2.
 */
export function computers(
	here: Has[],
	there: Has[],
	o: { noApp?: boolean } = {},
) {
	const now = 1_800_000_000_000;
	const db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	/** The references the registry was asked about. */
	const asked: string[] = [];
	/** What box-2's Docker was asked, and whether it answers. */
	const far = { calls: [] as string[], away: false };
	const answer = async <T>(what: string, rows: () => T): Promise<T> => {
		far.calls.push(what);
		if (far.away) throw new Error("box-2 is offline.");
		return rows();
	};
	const imagesOf = (has: Has[], box: string) =>
		has.map((h, i) => ({
			box,
			id: `sha256:${box}-${i}`,
			repoTags: h.tag ? [h.tag] : [],
			repoDigests: h.digest ? [`example/far@${h.digest}`] : [],
		}));
	const containersOf = (has: Has[], box: string) =>
		has.flatMap((h, i) =>
			h.runs
				? [
						{
							box,
							project: "far",
							labels: h.byHand ? {} : { "dev.neo.stack": "abcdef123456" },
							image: h.tag ?? REF,
							imageId: `sha256:${box}-${i}`,
						},
					]
				: [],
		);
	const updates = new ImageUpdates({
		db,
		docker: {
			...host.docker,
			images: async () => imagesOf(here, "local") as never,
			containers: async () => containersOf(here, "local") as never,
		},
		boxes: {
			on: () => ({
				containers: () =>
					answer("containers", () => containersOf(there, BOX) as never),
				images: () => answer("images", () => imagesOf(there, BOX) as never),
			}),
		} as never,
		boxApps: () =>
			o.noApp ? [] : [{ id: "abcdef123456", name: "far", box: BOX }],
		registries: new Registries(
			db,
			new SecretStore(db, randomBytes(32), () => now),
			() => now,
		),
		clock: () => now,
		remote: async (ref) => {
			asked.push(ref);
			return NOW[ref] as string;
		},
	});
	const close = (): void => {
		db.$client.close();
	};
	return { updates, asked, far, close };
}
