import type { DockerLists, OfflineDockerLists, SeenAt } from "@neo/host";
import {
	type BoxId,
	ContainerWire,
	ImageWire,
	NetworkWire,
	rowsThatFit,
	VolumeWire,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../db/open.js";
import { boxDocker } from "../db/schema.js";

// The last Docker lists of each box (`box_docker`), so that a box that is away, or was away when neod started, still shows what it
// had. What a box said is data: each entry is checked against the schema of an answer when it is read back, and one that does not
// fit is dropped.

/** A stored list (`{ at, rows }`): the rows that fit and when it was given; null when the column holds no list. */
function read<T>(
	text: string | null,
	schema: z.ZodType<T>,
): { rows: T[]; at: number } | null {
	if (text === null) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		const { rows, at } = parsed as { rows?: unknown; at?: unknown };
		if (!Array.isArray(rows) || typeof at !== "number") return null;
		return { rows: rowsThatFit(schema, rows).rows, at };
	} catch {
		return null;
	}
}

export class BoxDockerStore implements OfflineDockerLists {
	constructor(private readonly db: Db) {}

	load(box: BoxId): { lists: Partial<DockerLists>; seenAt: SeenAt } | null {
		const row = this.db
			.select()
			.from(boxDocker)
			.where(eq(boxDocker.boxId, box))
			.get();
		if (!row) return null;
		const stored = {
			containers: read(row.containers, ContainerWire.strip()),
			images: read(row.images, ImageWire),
			volumes: read(row.volumes, VolumeWire),
			networks: read(row.networks, NetworkWire),
		};
		const lists: Record<string, unknown[]> = {};
		const seenAt: SeenAt = {};
		for (const [kind, list] of Object.entries(stored)) {
			if (!list) continue;
			// a stored container carries no stack: that is box 1's to say
			lists[kind] =
				kind === "containers"
					? list.rows.map((c) => ({ ...c, stack: null }))
					: list.rows;
			seenAt[kind as keyof SeenAt] = list.at;
		}
		return { lists: lists as Partial<DockerLists>, seenAt };
	}

	save(box: BoxId, lists: Partial<DockerLists>, seenAt: SeenAt): void {
		const json = (kind: keyof DockerLists): string | null =>
			lists[kind]
				? JSON.stringify({ at: seenAt[kind] ?? 0, rows: lists[kind] })
				: null;
		const row = {
			containers: json("containers"),
			images: json("images"),
			volumes: json("volumes"),
			networks: json("networks"),
			// the newest of them, for who reads the table by hand
			seenAt: Math.max(0, ...Object.values(seenAt)),
		};
		this.db
			.insert(boxDocker)
			.values({ boxId: box, ...row })
			.onConflictDoUpdate({ target: boxDocker.boxId, set: row })
			.run();
	}

	forget(box: BoxId): void {
		this.db.delete(boxDocker).where(eq(boxDocker.boxId, box)).run();
	}
}
