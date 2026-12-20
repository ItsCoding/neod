import { describe, expect, it } from "vitest";
import { describeRepositoryError } from "./repository-errors";

describe("describeRepositoryError", () => {
	it("gives a known failure a title and a next step, and keeps the server's words as detail", () => {
		const key = describeRepositoryError("the secret key is not loaded");
		expect(key.title).toBe("The host's secret key is not loaded");
		expect(key.next).toMatch(/neo secrets init/);
		expect(key.detail).toBe("the secret key is not loaded");

		const nas = describeRepositoryError("nas-down: the share does not answer");
		expect(nas.title).toBe("The NAS share does not answer");
		expect(nas.next).toMatch(/mounted in Disk/);

		const purpose = describeRepositoryError(
			'The share media is not set up for backups; add the purpose "backups" to it in Disk › NAS shares',
		);
		expect(purpose.title).toBe("That share is not meant for backups");
	});

	it("passes an unknown failure through unchanged", () => {
		expect(describeRepositoryError("something odd")).toEqual({
			title: "That did not work",
			next: "something odd",
			detail: null,
		});
	});
});
