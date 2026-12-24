import { describe, expect, test } from "vitest";
import {
	type AppRef,
	appOfGroup,
	containerName,
	dockerScopeId,
} from "./apps.js";

// Which app a cgroup belongs to (the table of plan 2.3).

const STACK = "a".repeat(64);
const LONE = "b".repeat(64);
const UNKNOWN = "c".repeat(64);
const names = new Map([
	[STACK, { name: "photos-server-1", project: "photos" }],
	[LONE, { name: "registry", project: null }],
]);

const program = (app: string): AppRef => ({ kind: "program", app, part: "" });
const panel = (part: string): AppRef => ({ kind: "panel", app: "neod", part });

describe("appOfGroup", () => {
	test.each<[string, AppRef | null]>([
		[
			"machine.slice/machine-qemu\\x2d3\\x2dbuild\\x2dvm.scope",
			{ kind: "machine", app: "build-vm", part: "" },
		],
		["machine.slice/something.service", null],
		[
			`system.slice/docker-${STACK}.scope`,
			{ kind: "stack", app: "photos", part: "photos-server-1" },
		],
		[`docker/${LONE}`, { kind: "container", app: "registry", part: "" }],
		// a running build: an id Docker does not list, or none at all
		[`system.slice/docker-${UNKNOWN}.scope`, null],
		["system.slice/docker-build.scope", null],
		["docker/buildkit", null],
		["system.slice/neo.service", panel("neo")],
		["system.slice/neo-caddy.service", panel("neo-caddy")],
		["system.slice/neo-job-0123abcd.service", panel("neo-job")],
		["system.slice/neo-drive-0123abcd-x-4.service", panel("neo-drive")],
		[
			"system.slice/system-neo\\x2dfiles\\x2dhost.slice",
			panel("neo-files-host"),
		],
		["system.slice/systemd-journald.service", program("systemd-journald")],
		["system.slice/system-getty.slice", program("system-getty.slice")],
		[
			"system.slice/run-r0123456789abcdef.service",
			program("Short-lived tasks"),
		],
		["system.slice/run-u12.service", program("Short-lived tasks")],
		["user.slice", program("Signed-in users")],
		["init.scope", program("init.scope")],
		["dev-mqueue.mount", program("dev-mqueue.mount")],
		["system.slice", null],
		["machine.slice", null],
		["docker", null],
	])("%s", (path, expected) => {
		expect(appOfGroup(path, names)).toEqual(expected);
	});

	test("neod's own one-off containers are the panel's, whatever Docker calls them", () => {
		const made = (project: string | null, labels: Record<string, string>) =>
			appOfGroup(
				`docker/${LONE}`,
				new Map([
					[LONE, containerName({ name: "eager_hopper", project, labels })],
				]),
			);
		expect(made(null, { "dev.neo.backup": "1" })).toEqual(
			panel("neo-containers"),
		);
		expect(made(null, { "com.example": "1" })).toEqual({
			kind: "container",
			app: "eager_hopper",
			part: "",
		});
		// a stack keeps its own row, whatever neod labelled it
		expect(made("photos", { "dev.neo.stack": "id" })).toMatchObject({
			kind: "stack",
		});
	});

	test("a name never carries a control character", () => {
		expect(appOfGroup("system.slice/a\\x0ab.service", names)).toEqual(
			program("a?b"),
		);
	});

	test("only Docker's cgroups with an id ask for a name", () => {
		expect(dockerScopeId(`system.slice/docker-${UNKNOWN}.scope`)).toBe(UNKNOWN);
		expect(dockerScopeId("system.slice/docker.service")).toBeNull();
		expect(dockerScopeId("system.slice/docker-build.scope")).toBeNull();
	});
});
