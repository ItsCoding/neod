import type { TerminalTarget } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { filesAccess } from "./files-access";

const host: TerminalTarget = { id: "host", label: "This host", kind: "host" };
const vm = (state?: TerminalTarget["state"]): TerminalTarget => ({
	id: "vm-web",
	label: "vm-web",
	kind: "vm",
	state,
});
const loaded = (data: TerminalTarget[]) => ({
	data,
	isPending: false,
	isError: false,
});

describe("filesAccess", () => {
	it("a shell in a container has no files to browse, running or not", () => {
		const web: TerminalTarget = {
			id: "0123456789ab",
			label: "web",
			kind: "container",
		};
		const off = {
			available: false,
			text: "Files are not browsed from a shell in a container",
		};
		expect(filesAccess("0123456789ab", loaded([host, web]))).toEqual(off);
		expect(filesAccess("0123456789ab", loaded([host]))).toEqual(off);
	});

	it("a session on the host is always on, without asking anything", () => {
		expect(filesAccess("host", { isPending: true, isError: false })).toEqual({
			available: true,
			text: "Files of this host",
		});
	});

	it("a machine that is available is on, and the tooltip names it", () => {
		expect(filesAccess("vm-web", loaded([host, vm("available")]))).toEqual({
			available: true,
			text: "Files in the machine vm-web",
		});
	});

	it.each([
		["stopped", "vm-web is not running"],
		["unreachable", "vm-web is not reachable"],
	] as const)("a machine that is %s is off, with the reason", (state, text) => {
		expect(filesAccess("vm-web", loaded([host, vm(state)]))).toEqual({
			available: false,
			text,
		});
	});

	it("a machine that is not a terminal target is off: terminal access not set up", () => {
		const access = filesAccess("vm-web", loaded([host]));
		expect(access.available).toBe(false);
		expect(access.text).toContain("Terminal access is not set up for vm-web");
	});

	it("a host entry with the machine's name does not count", () => {
		expect(
			filesAccess("vm-web", loaded([{ ...host, id: "vm-web" }])).available,
		).toBe(false);
	});

	it("is off while the list is on its way and when it cannot be had (fail closed)", () => {
		expect(
			filesAccess("vm-web", { isPending: true, isError: false }).available,
		).toBe(false);
		const failed = filesAccess("vm-web", { isPending: false, isError: true });
		expect(failed.available).toBe(false);
		expect(failed.text).toContain(
			"Could not check whether vm-web is reachable",
		);
		expect(
			filesAccess("vm-web", { isPending: false, isError: false }).available,
		).toBe(false);
	});
});

describe("a session on a saved server", () => {
	it("says that files come later, whatever the target list knows", () => {
		expect(
			filesAccess("srv-00000001", { isPending: true, isError: false }),
		).toEqual({
			available: false,
			text: "Files on servers come with the next update",
		});
	});
});
