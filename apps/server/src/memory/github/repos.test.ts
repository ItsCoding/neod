import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryAnswer, memoryDevice, memoryProject } from "../../db/schema.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { githubRepos } from "./repos.js";

// Which repositories neod asks GitHub about: by what the computers answer now.

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
	h.db
		.insert(memoryProject)
		.values({
			id: "p1",
			name: "garden",
			createdAt: 1,
			repositoryKey: "github.com/example-user/garden",
		})
		.run();
});
afterEach(async () => {
	await h.cleanup();
});

/** A computer and what it answered for its folder of the project, and when. */
function computer(id: string, answer: "yes" | "facts" | "no", at: number) {
	h.db
		.insert(memoryDevice)
		.values({
			id,
			name: id,
			platform: "linux",
			tokenId: `t-${id}`,
			createdAt: 1,
		})
		.run();
	h.db
		.insert(memoryAnswer)
		.values({
			projectId: "p1",
			deviceId: id,
			localId: "folder",
			answer,
			decidedAt: at,
		})
		.run();
}

const asked = () => githubRepos(h.db).map((r) => r.project);

describe("the repositories asked about", () => {
	test("that of a project a computer answered Yes", () => {
		computer("d1", "yes", 1);
		expect(asked()).toEqual(["p1"]);
	});

	test.each(["no", "facts"] as const)(
		"not once that computer, connected again, says %s",
		(answer) => {
			computer("d1", "yes", 1);
			computer("d2", answer, 2);
			h.db.update(memoryDevice).set({ installation: "one machine" }).run();
			expect(asked()).toEqual([]);
		},
	);

	test("still where another computer says Yes too", () => {
		computer("d1", "yes", 1);
		computer("d2", "no", 2);
		computer("d3", "yes", 1);
		h.db
			.update(memoryDevice)
			.set({ installation: "one machine" })
			.where(eq(memoryDevice.id, "d1"))
			.run();
		h.db
			.update(memoryDevice)
			.set({ installation: "one machine" })
			.where(eq(memoryDevice.id, "d2"))
			.run();
		expect(asked()).toEqual(["p1"]);
	});
});
