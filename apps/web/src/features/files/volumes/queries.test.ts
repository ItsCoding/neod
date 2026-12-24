import type { VolumePlace } from "@neo/shared";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { volumePlacesKey } from "@/features/docker/queries";
import { currentVolumePlaces } from "./queries";

const places = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
	trpcClient: { docker: { volumes: { places: { query: places } } } },
}));

describe("the read that decides about a download", () => {
	// Two Files windows share one query client. A read they shared, or one that cancelled the other, would leave one of
	// them deciding by an answer that is not its own.
	it("is a call of its own for each window, and each gets its own answer", async () => {
		const answers: ((list: VolumePlace[]) => void)[] = [];
		places.mockImplementation(
			() => new Promise<VolumePlace[]>((resolve) => answers.push(resolve)),
		);
		const client = new QueryClient();
		// a list that has grown old, as in a window left open
		client.setQueryData(volumePlacesKey, [], {
			updatedAt: Date.now() - 60_000,
		});
		const list = (name: string) => [{ name }] as VolumePlace[];
		const settled = vi.fn();

		const first = currentVolumePlaces(client);
		void first.then(settled);
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		const second = currentVolumePlaces(client);
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		expect(settled).not.toHaveBeenCalled();

		answers[0]?.(list("one"));
		answers[1]?.(list("two"));
		await expect(first).resolves.toEqual(list("one"));
		await expect(second).resolves.toEqual(list("two"));
	});
});
