import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { detailKey, mergeIntoDetails } from "./queries";

describe("an open detail page and the machine list", () => {
	const setup = () => {
		const client = new QueryClient();
		client.setQueryData(detailKey(DEBIAN.name), detailOf(DEBIAN));
		const stale = () =>
			client.getQueryState(detailKey(DEBIAN.name))?.isInvalidated;
		return { client, stale };
	};

	it("reads the detail again when the machine went on or off: what waited for that is different now", () => {
		const { client, stale } = setup();
		mergeIntoDetails(client, {
			kind: "upsert",
			machine: { ...DEBIAN, state: "stopped" },
		});
		expect(client.getQueryData(detailKey(DEBIAN.name))).toMatchObject({
			state: "stopped",
		});
		expect(stale()).toBe(true);
	});

	it("does not for new numbers", () => {
		const { client, stale } = setup();
		mergeIntoDetails(client, {
			kind: "upsert",
			machine: { ...DEBIAN, cpuPercent: 42 },
		});
		expect(stale()).toBe(false);
	});
});
