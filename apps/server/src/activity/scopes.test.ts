import { describe, expect, test } from "vitest";
import {
	cleanName,
	ownerOfScope,
	sameContainerId,
	systemdUnescape,
} from "./scopes.js";

const ID = "a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171";

describe("ownerOfScope", () => {
	test("a libvirt scope gives the domain, dashes in the name included", () => {
		expect(
			ownerOfScope("machine.slice/machine-qemu\\x2d1\\x2dweb.scope"),
		).toEqual({ kind: "vm", domain: "web" });
		expect(
			ownerOfScope(
				"machine.slice/machine-qemu\\x2d12\\x2dweb\\x2dvm\\x2d2.scope",
			),
		).toEqual({ kind: "vm", domain: "web-vm-2" });
	});
	test("a Docker scope of either cgroup driver gives the container id", () => {
		expect(ownerOfScope(`system.slice/docker-${ID}.scope`)).toEqual({
			kind: "container",
			id: ID,
		});
		expect(ownerOfScope(`docker/${ID}`)).toEqual({
			kind: "container",
			id: ID,
		});
	});
	test("a service gives its unit name, escapes undone; the user slice is one unit", () => {
		expect(ownerOfScope("system.slice/neo.service")).toEqual({
			kind: "unit",
			name: "neo.service",
		});
		expect(ownerOfScope("system.slice/systemd\\x2djournald.service")).toEqual({
			kind: "unit",
			name: "systemd-journald.service",
		});
		expect(ownerOfScope("user.slice")).toEqual({
			kind: "unit",
			name: "user.slice",
		});
	});
	test("anything else is not shown", () => {
		for (const path of [
			"",
			"init.scope",
			"system.slice",
			"system.slice/foo.mount",
			"system.slice/docker-zz.scope",
			"system.slice/a/b.service",
			"machine.slice/libvirt",
			"machine.slice/machine-qemu.scope",
			"machine.slice/machine-nonsense.scope",
			"docker/zzz",
			"other.slice/x.service",
		])
			expect(ownerOfScope(path), path).toBeNull();
	});
	test("a hostile domain name loses its control characters and is capped", () => {
		const owner = ownerOfScope(
			"machine.slice/machine-qemu\\x2d1\\x2da\\x0ab\\x2d" +
				"x".repeat(400) +
				".scope",
		);
		expect(owner?.kind).toBe("vm");
		const domain = owner?.kind === "vm" ? owner.domain : "";
		expect(domain.includes("\n")).toBe(false);
		expect(domain.length).toBe(200);
	});
});

test("systemdUnescape and cleanName", () => {
	expect(systemdUnescape("a\\x2db\\x2")).toBe("a-b\\x2");
	expect(cleanName("a\u0000b\nc")).toBe("a?b?c");
});

test("sameContainerId accepts the full id or a prefix of at least 12", () => {
	expect(sameContainerId(ID, ID)).toBe(true);
	expect(sameContainerId(ID, ID.slice(0, 12))).toBe(true);
	expect(sameContainerId(ID, ID.slice(0, 8))).toBe(false);
	expect(sameContainerId(ID, "ffffffffffff")).toBe(false);
});
