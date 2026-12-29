import type { BoxView } from "@neo/shared";
import { expect, test } from "vitest";
import { boxProblem, onlineBox, type StackBox } from "./boxes.js";

const box = (link: BoxView["link"], update?: BoxView["update"]): StackBox => ({
	id: "box-0f0f0f0f",
	name: "box-2",
	address: "192.168.1.31",
	link,
	since: 1,
	update,
});

test("a box on another release: whether its update runs or has failed", () => {
	expect(boxProblem(box("mismatch"))).toBe("box-2 is being updated.");
	expect(
		boxProblem(box("mismatch", { step: "installing", message: null })),
	).toBe("box-2 is being updated.");
	const failed = box("mismatch", {
		step: "failed",
		message: "The installer failed",
	});
	const text =
		"box-2 runs another release of neod and could not be updated. Open Settings > Boxes and choose Try again.";
	expect(boxProblem(failed)).toBe(text);
	expect(() => onlineBox({ find: () => failed } as never, failed.id)).toThrow(
		text,
	);
});

test("one that answers takes work, one that is away or gone does not", () => {
	expect(boxProblem(box("online"))).toBeNull();
	expect(boxProblem(box("offline"))).toBe("box-2 is offline.");
	expect(boxProblem(null)).toMatch(/not one of your computers/);
});
