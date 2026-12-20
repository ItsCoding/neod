import { expect, test } from "vitest";
import { runActivityContract } from "../contract/activity.contract.js";
import { createMockActivity, systemdEscape } from "./activity.js";
import { createMockDocker } from "./docker.js";
import { createMockVm } from "./vm.js";

const make = () => {
	let now = 1_800_000_000_000;
	return createMockActivity({
		docker: createMockDocker(),
		vm: createMockVm(),
		clock: () => {
			now += 5000;
			return now;
		},
	});
};

runActivityContract(make);

test("the mock has a scope for every running container and machine of the mock drivers", async () => {
	const docker = createMockDocker();
	const vm = createMockVm();
	const driver = createMockActivity({ docker, vm });
	const { scopes } = await driver.scopes();
	const running = (await docker.containers({ all: false })).filter(
		(c) => c.state === "running",
	);
	expect(running.length).toBeGreaterThan(0);
	for (const c of running)
		expect(scopes.map((s) => s.path)).toContain(
			`system.slice/docker-${c.id}.scope`,
		);
	const machines = (await vm.list()).filter((m) => m.state === "running");
	for (const m of machines)
		expect(
			scopes.some(
				(s) =>
					s.path.startsWith("machine.slice/") &&
					s.path.includes(systemdEscape(m.name)),
			),
			m.name,
		).toBe(true);
});

test("systemd escaping keeps names reversible and carries no slash", () => {
	expect(systemdEscape("web-vm")).toBe("web\\x2dvm");
	expect(systemdEscape("a/b")).toBe("a\\x2fb");
});
