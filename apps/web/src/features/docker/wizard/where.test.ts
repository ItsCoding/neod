import type { BoxView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { stackNeed, stackVerdict, suggested } from "./where";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const DOCKER = { version: "28.0.0", compose: "2.40.0" };
const second: BoxView = { ...SECOND, docker: DOCKER };

const figures = (memoryFreeMiB: number, diskFreeBytes = 500 * GIB) => ({
	memoryFreeMiB,
	memoryTotalMiB: 32 * 1024,
	diskFreeBytes,
	diskTotalBytes: 1000 * GIB,
});

describe("stackNeed", () => {
	it("adds up the file's memory limits, 512 MB for a service without one, and the images already here", () => {
		const text = `services:
  web:
    image: nginx:1.27
    mem_limit: 1g
  db:
    image: postgres
    deploy:
      resources:
        limits:
          memory: 256M
  side:
    image: busybox:1.36
`;
		expect(
			stackNeed(
				text,
				["nginx:1.27", "postgres", "busybox:1.36"],
				[
					{ repo: "nginx", tag: "1.27", sizeBytes: 100 },
					{ repo: "postgres", tag: "latest", sizeBytes: 200 },
					// the same image on the other box: counted once
					{ repo: "nginx", tag: "1.27", sizeBytes: 100 },
				],
			),
		).toEqual({
			memoryBytes: 1024 * MIB + 256 * MIB + 512 * MIB,
			limits: 1280 * MIB,
			diskBytes: 300,
		});
	});

	it("does not say a disk size when no image is known", () => {
		expect(
			stackNeed("services:\n  a:\n    image: x\n", ["x"], []).diskBytes,
		).toBeNull();
	});

	it("takes the services of a check where there is no text", () => {
		expect(stackNeed("", ["a", "b"], []).memoryBytes).toBe(1024 * MIB);
	});
});

describe("stackVerdict", () => {
	const need = { memoryBytes: 3 * GIB, limits: 3 * GIB, diskBytes: 2 * GIB };
	const verdict = (over: Partial<Parameters<typeof stackVerdict>[0]>) =>
		stackVerdict({
			box: second,
			localName: "neo-host",
			figures: figures(8 * 1024),
			need,
			...over,
		});

	it("fits", () => {
		expect(verdict({})).toEqual({
			state: "fits",
			title: "Fits.",
			text: expect.stringMatching(
				/^5\.4 GB of memory and .+ of disk stay free\.$/,
			),
		});
	});

	it("is too small when the file's limits are over what is free, and says how much", () => {
		const v = verdict({ figures: figures(2 * 1024) });
		expect(v.state).toBe("refused");
		expect(v.title).toBe("Too small.");
		expect(v.text).toContain("box-2 has 2.1 GB free");
		expect(v.text).toContain("lower the memory limit in the file");
	});

	it("only warns when the guess without a limit is over what is free", () => {
		const v = verdict({
			need: { memoryBytes: 3 * GIB, limits: GIB, diskBytes: null },
			figures: figures(2 * 1024),
		});
		expect(v.state).toBe("tight");
		expect(v.title).toBe("May be too small.");
	});

	it("says what the box refuses", () => {
		expect(verdict({ refusal: "No folders there." })).toEqual({
			state: "refused",
			title: "Not possible here.",
			text: "No folders there.",
		});
	});

	it("is away while the box is offline, being set up or without Docker", () => {
		const since = Date.UTC(2026, 11, 22, 8, 14);
		expect(verdict({ box: { ...second, link: "offline", since } })).toEqual({
			state: "away",
			title: expect.stringMatching(/^Offline since \d\d:\d\d( [AP]M)?\.$/),
			text: "Wake it first, or pick neo-host.",
		});
		expect(verdict({ box: { ...second, docker: null } }).state).toBe("away");
		expect(verdict({ box: { ...SECOND } }).state).toBe("away");
		// this server says nothing of its Docker: its card is not held back by that
		expect(verdict({ box: LOCAL }).state).toBe("fits");
	});

	it("does not hold a box back whose room is not known", () => {
		expect(verdict({ figures: undefined }).state).toBe("unknown");
	});

	it("suggests the box with the most free room that can take it", () => {
		const fits = { state: "fits" as const, title: "", text: "" };
		const no = { state: "refused" as const, title: "", text: "" };
		expect(
			suggested([
				{ id: "local", verdict: fits, figures: figures(1000) },
				{ id: "a", verdict: fits, figures: figures(5000) },
				{ id: "b", verdict: no, figures: figures(9000) },
			]),
		).toBe("a");
		expect(
			suggested([{ id: "a", verdict: no, figures: figures(1) }]),
		).toBeUndefined();
	});
});
