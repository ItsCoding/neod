import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	APP_BUSY_TEXT,
	APP_IN_USE_TEXT,
	flockStackLocks,
	IMAGES_BUSY_TEXT,
	IMAGES_REMOVING_TEXT,
	memoryStackLocks,
	type StackLocks,
} from "./stack-locks.js";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const flock = spawnSync("flock", ["--version"]).status === 0;

const kinds: [string, () => [StackLocks, StackLocks]][] = [
	[
		"in this process",
		() => {
			const locks = memoryStackLocks();
			return [locks, locks];
		},
	],
];
// two sets of locks over one folder, as two processes of a box have them
if (flock)
	kinds.push([
		"with flock",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "neo-stack-locks-"));
			made.push(dir);
			return [flockStackLocks({ dir }), flockStackLocks({ dir })];
		},
	]);

/** Holds a lock until `release` is called. */
async function held(
	take: (work: () => Promise<void>) => Promise<void>,
): Promise<() => Promise<void>> {
	let release: () => void = () => {};
	let done: Promise<void> = Promise.resolve();
	await new Promise<void>((locked, failed) => {
		done = take(async () => {
			locked();
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		done.catch(failed);
	});
	return async () => {
		release();
		await done;
	};
}

const nothing = async () => "ran";

describe.each(kinds)("stack locks %s", (_name, make) => {
	test("one app is held by one at a time, another app is free", async () => {
		const [first, second] = make();
		const release = await held((work) => first.app("web", work));
		await expect(second.app("web", nothing, 100)).rejects.toMatchObject({
			code: "CONFLICT",
			message: APP_IN_USE_TEXT,
		});
		await expect(second.app("blog", nothing, 100)).resolves.toBe("ran");
		await release();
		await expect(second.app("web", nothing, 100)).resolves.toBe("ran");
	});

	test("a waiter gets the lock when it is let go", async () => {
		const [first, second] = make();
		const release = await held((work) => first.app("web", work));
		const waiting = second.app("web", nothing, 5_000);
		await release();
		await expect(waiting).resolves.toBe("ran");
	});

	test("a holder that fails lets go", async () => {
		const [first, second] = make();
		await expect(
			first.app("web", async () => {
				throw new Error("broke");
			}),
		).rejects.toThrow("broke");
		await expect(second.app("web", nothing, 100)).resolves.toBe("ran");
	});

	test("applies share the image lock; removing images waits for all of them", async () => {
		const [first, second] = make();
		const one = await held((work) => first.images("shared", work));
		const two = await held((work) => second.images("shared", work));
		await expect(
			second.images("exclusive", nothing, 100),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await one();
		await expect(
			second.images("exclusive", nothing, 100),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await two();
		await expect(second.images("exclusive", nothing, 100)).resolves.toBe("ran");
		const alone = await held((work) => first.images("exclusive", work));
		await expect(second.images("shared", nothing, 100)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await alone();
	});

	test("actions of one app run together; an apply and they keep each other out", async () => {
		const [first, second] = make();
		const share = (work: () => Promise<void>) =>
			first.app("web", work, 100, "shared");
		const one = await held(share);
		await expect(second.app("web", nothing, 100, "shared")).resolves.toBe(
			"ran",
		);
		await expect(second.app("web", nothing, 100)).rejects.toMatchObject({
			code: "CONFLICT",
			message: APP_IN_USE_TEXT,
		});
		await one();
		const apply = await held((work) => first.app("web", work));
		await expect(
			second.app("web", nothing, 100, "shared"),
		).rejects.toMatchObject({ message: APP_BUSY_TEXT });
		await apply();
	});

	test("starts of one app take turns, whatever its containers are doing", async () => {
		const [first, second] = make();
		const action = await held((work) =>
			first.app("web", work, 100, "shared"),
		);
		const start = await held((work) => first.start("web", work));
		await expect(second.start("web", nothing, 100)).rejects.toMatchObject({
			message: APP_BUSY_TEXT,
		});
		await start();
		await expect(second.start("web", nothing, 100)).resolves.toBe("ran");
		await action();
	});

	test("what is busy with the images is named", async () => {
		const [first, second] = make();
		const removal = await held((work) => first.images("exclusive", work));
		for (const mode of ["shared", "exclusive"] as const)
			await expect(second.images(mode, nothing, 100)).rejects.toMatchObject({
				message: IMAGES_REMOVING_TEXT,
			});
		await removal();
		const apply = await held((work) => first.images("shared", work));
		await expect(
			second.images("exclusive", nothing, 100),
		).rejects.toMatchObject({ message: IMAGES_BUSY_TEXT });
		await apply();
	});

	test("a name that is no stack name is nobody's to lock", async () => {
		const [first] = make();
		await expect(first.app("Not A Stack", nothing)).resolves.toBe("ran");
	});
});
