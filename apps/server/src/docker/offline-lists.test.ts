import { createMockDocker } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { BoxDockerStore } from "./offline-lists.js";

const BOX = "box-00000b02";
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const setup = () => {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return { db, store: new BoxDockerStore(db) };
};

describe("the stored Docker lists of a box", () => {
	test("come back as they were saved, and go with the box", async () => {
		const { store } = setup();
		const docker = createMockDocker({ seed: "box-2" });
		const lists = {
			containers: await docker.containers({ all: true }),
			images: await docker.images(),
			volumes: await docker.volumes(),
		};
		expect(store.load(BOX)).toBeNull();
		const seenAt = { containers: 4000, images: 3000, volumes: 2000 };
		store.save(BOX, lists, seenAt);
		expect(store.load(BOX)).toEqual({ lists, seenAt });
		store.save(
			BOX,
			{ ...lists, containers: [] },
			{ ...seenAt, containers: 5000 },
		);
		expect(store.load(BOX)?.lists.containers).toEqual([]);
		expect(store.load(BOX)?.seenAt).toEqual({ ...seenAt, containers: 5000 });
		store.forget(BOX);
		expect(store.load(BOX)).toBeNull();
	});

	test("drop what does not fit the schema of an answer, and a column that is not a list", () => {
		const { db, store } = setup();
		db.$client
			.prepare(
				"insert into box_docker (box_id, containers, images, volumes, networks, seen_at) values (?, ?, ?, ?, ?, 1)",
			)
			.run(
				BOX,
				JSON.stringify({ at: 7, rows: [{ id: "x" }, "nonsense"] }),
				"{not json",
				JSON.stringify({ name: "x" }),
				null,
			);
		expect(store.load(BOX)).toEqual({
			lists: { containers: [] },
			seenAt: { containers: 7 },
		});
	});
});
