import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { killFailure, otherController } from "./close-ask";

const device = { id: "d1", label: "This laptop" } as DeviceInfo;
const session = (controller: unknown) =>
	({ id: "s1", controller }) as unknown as TerminalSession;

describe("otherController", () => {
	it("is the label of the device that controls the session when it is not this one", () => {
		expect(
			otherController(
				session({ device: { id: "d2", label: "Phone" } }),
				device,
			),
		).toBe("Phone");
	});

	it("is nothing when this device controls it, nobody does, or the session is not known", () => {
		expect(
			otherController(
				session({ device: { id: "d1", label: "This laptop" } }),
				device,
			),
		).toBeUndefined();
		expect(otherController(session(null), device)).toBeUndefined();
		expect(otherController(undefined, device)).toBeUndefined();
		expect(otherController(null, device)).toBeUndefined();
	});
});

describe("killFailure", () => {
	it("says what the server said, or that the session could not be killed", () => {
		expect(killFailure(new Error("tmux said no"))).toBe("tmux said no");
		expect(killFailure("boom")).toBe("The session could not be killed");
	});
});
