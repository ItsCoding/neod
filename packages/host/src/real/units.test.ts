import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createRealUnits, GATEWAY_UNITS } from "./units.js";

const RULE = fileURLToPath(
	new URL("../../../../install/polkit/51-neo-gateway.rules", import.meta.url),
);

describe("GATEWAY_UNITS", () => {
	test("equals the unit list in 51-neo-gateway.rules", () => {
		const rule = readFileSync(RULE, "utf8");
		const line = /var GATEWAY_UNITS = \[([^\]]*)\]/.exec(rule);
		expect(line, "the rule has a GATEWAY_UNITS array").not.toBeNull();
		const units = [...(line?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
			(m) => m[1],
		);
		expect(units).toEqual([...GATEWAY_UNITS]);
	});

	test("the rule grants start, stop and restart to user neod and nothing else", () => {
		const rule = readFileSync(RULE, "utf8");
		expect(rule).toContain('subject.user !== "neo"');
		expect(rule).toContain(
			'action.id !== "org.freedesktop.systemd1.manage-units"',
		);
		const verbs = [...rule.matchAll(/verb === "([a-z-]+)"/g)].map((m) => m[1]);
		expect(verbs.sort()).toEqual(["restart", "start", "stop"]);
		// An exact list, never a pattern.
		expect(rule).not.toMatch(/\.test\(unit\)|RegExp|match\(/);
	});
});

describe("createRealUnits", () => {
	const record = (code = 0, stdout = "", stderr = "") => {
		const calls: Array<{ file: string; args: string[] }> = [];
		const exec: HostExec = async (file, args) => {
			calls.push({ file, args });
			return { code, stdout, stderr };
		};
		return { calls, exec };
	};

	test.each(["start", "stop", "restart"] as const)(
		"%s is one argv without a shell",
		async (verb) => {
			const { calls, exec } = record();
			await createRealUnits({ exec })[verb]("neo-caddy.service");
			expect(calls).toEqual([
				{
					file: "/usr/bin/systemctl",
					args: ["--no-ask-password", verb, "neo-caddy.service"],
				},
			]);
		},
	);

	test("a unit that is not a gateway unit is refused before systemctl runs", async () => {
		const { calls, exec } = record();
		const units = createRealUnits({ exec });
		for (const unit of [
			"ssh.service",
			"neo-caddy.service ssh.service",
			"neo-caddy-x.service",
			"-all",
			"neo-caddy.service\n",
		]) {
			await expect(units.restart(unit as never)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(units.isActive(unit as never)).rejects.toMatchObject({
				code: "INVALID",
			});
		}
		expect(calls).toEqual([]);
	});

	test("cloudflared's unit is controllable, and a look-alike is not (3.12)", async () => {
		const { calls, exec } = record();
		const units = createRealUnits({ exec });
		await units.restart("neo-cloudflared.service");
		expect(calls.at(-1)?.args).toEqual([
			"--no-ask-password",
			"restart",
			"neo-cloudflared.service",
		]);
		for (const unit of ["neo-cloudflared-x.service", "neo-cloudflared"]) {
			await expect(units.restart(unit as never)).rejects.toMatchObject({
				code: "INVALID",
			});
		}
		expect(calls).toHaveLength(1);
	});

	test("a refusal by polkit is UNAVAILABLE with the first line of systemctl's complaint", async () => {
		const { exec } = record(
			1,
			"",
			"Failed to restart neo-caddy.service: Interactive authentication required.\nSee system logs",
		);
		await expect(
			createRealUnits({ exec }).restart("neo-caddy.service"),
		).rejects.toThrow(
			"Could not restart neo-caddy.service: Failed to restart neo-caddy.service: Interactive authentication required. See system logs",
		);
	});

	test("isActive is true only for the word active", async () => {
		const units = (stdout: string, code = 0) =>
			createRealUnits({ exec: record(code, stdout).exec });
		expect(await units("active\n").isActive("neo-dns-ts.service")).toBe(true);
		expect(await units("inactive\n", 3).isActive("neo-dns-ts.service")).toBe(
			false,
		);
		expect(await units("activating\n", 0).isActive("neo-dns-ts.service")).toBe(
			false,
		);
	});
});
