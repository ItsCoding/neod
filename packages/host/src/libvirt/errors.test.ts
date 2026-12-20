import { describe, expect, test } from "vitest";
import { firstErrorLine, virshError } from "./errors.js";

describe("virshError", () => {
	test("a revert that needs force is a CONFLICT with a readable sentence, not libvirt's text (M-12)", () => {
		const error = virshError(
			"error: revert requires force: Target snapshot's CPU count differs from the current domain\n",
		);
		expect(error.code).toBe("CONFLICT");
		expect(error.message).not.toContain("force");
		expect(error.message).toContain("shut the machine down");
	});

	test.each([
		["error: failed to get domain 'x'\n", "NOT_FOUND"],
		["error: Domain not found: no domain with matching name 'x'", "NOT_FOUND"],
		[
			"error: Storage volume not found: no storage vol with matching name 'x'",
			"NOT_FOUND",
		],
		[
			"error: Domain snapshot not found: no domain snapshot with matching name 'x'",
			"NOT_FOUND",
		],
		[
			"error: Requested operation is not valid: domain is already running",
			"CONFLICT",
		],
		[
			"error: Requested operation is not valid: domain is not running",
			"CONFLICT",
		],
		[
			"error: Requested operation is not valid: cannot delete inactive domain with 2 snapshots",
			"CONFLICT",
		],
		["error: domain is already running", "CONFLICT"],
		[
			"error: Timed out during operation: cannot acquire state change lock",
			"CONFLICT",
		],
		[
			"error: operation failed: domain 'x' already exists with uuid 1234",
			"CONFLICT",
		],
		["error: storage volume 'x' exists already", "CONFLICT"],
		[
			"error: authentication unavailable: no polkit agent available to authenticate action 'org.libvirt.unix.manage'",
			"UNAVAILABLE",
		],
		[
			"error: failed to connect to the hypervisor\nerror: Failed to connect socket to '/var/run/libvirt/libvirt-sock': Permission denied",
			"UNAVAILABLE",
		],
		["error: something odd happened\nerror: second", "INTERNAL"],
	])("%j maps to %s", (stderr, code) => {
		expect(virshError(stderr)).toMatchObject({ code });
	});

	test("a busy machine says to try again", () => {
		expect(
			virshError(
				"error: Timed out during operation: cannot acquire state change lock",
			).message,
		).toBe("The machine is busy with another operation; try again");
	});

	test("an unreachable libvirt names the group", () => {
		expect(
			virshError("error: authentication unavailable: no polkit agent").message,
		).toBe("libvirt is not reachable (is neo in the libvirt group?)");
	});

	test("everything else keeps the first error line as the message", () => {
		const error = virshError(
			"warning: noise\nerror: Operation not supported: x\nerror: later",
		);
		expect(error).toMatchObject({
			code: "INTERNAL",
			message: "Operation not supported: x",
		});
		expect(firstErrorLine("")).toBe("");
	});

	test("a generic first line gives way to the cause behind it", () => {
		expect(
			firstErrorLine(
				"error: Failed to define domain from /dev/stdin\nerror: XML error: nvme disk needs a serial\n",
			),
		).toBe("XML error: nvme disk needs a serial");
		expect(firstErrorLine("error: Failed to define domain\n")).toBe(
			"Failed to define domain",
		);
	});
});
