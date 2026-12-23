import type { DockerLists, OfflineDockerLists } from "@neo/host";
import {
	type BoxId,
	ContainerWire,
	ImageWire,
	NetworkWire,
	VolumeWire,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../db/open.js";
import { boxDocker } from "../db/schema.js";

// The last Docker lists of each box (`box_docker`), so that a box that is away, or was away when neod started, still shows what it
// had. What a box said is data: each entry is checked against the schema of an answer when it is read back, and one that does not
// fit is dropped.

/** The entries of a stored list that fit; null when the column holds no list. */
function read<T>(text: string | null, schema: z.ZodType<T>): T[] | null {
	if (text === null) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		if (!Array.isArray(parsed)) return null;
		return parsed.flatMap((item) => {
			const entry = schema.safeParse(item);
			return entry.success ? [entry.data] : [];
		});
	} catch {
		return null;
	}
}

export class BoxDockerStore implements OfflineDockerLists {
	constructor(private readonly db: Db) {}

	load(box: BoxId): { lists: Partial<DockerLists>; seenAt: number } | null {
		const row = this.db
			.select()
			.from(boxDocker)
			.where(eq(boxDocker.boxId, box))
			.get();
		if (!row) return null;
		// a stored container carries no stack: that is box 1's to say
		const containers = read(row.containers, ContainerWire.strip())?.map(
			(c) => ({ ...c, stack: null }),
		);
		const images = read(row.images, ImageWire);
		const volumes = read(row.volumes, VolumeWire);
		const networks = read(row.networks, NetworkWire);
		return {
			lists: {
				...(containers ? { containers } : {}),
				...(images ? { images } : {}),
				...(volumes ? { volumes } : {}),
				...(networks ? { networks } : {}),
			},
			seenAt: row.seenAt,
		};
	}

	save(box: BoxId, lists: Partial<DockerLists>, seenAt: number): void {
		const json = (list: unknown[] | undefined): string | null =>
			list ? JSON.stringify(list) : null;
		const row = {
			containers: json(lists.containers),
			images: json(lists.images),
			volumes: json(lists.volumes),
			networks: json(lists.networks),
			seenAt,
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
