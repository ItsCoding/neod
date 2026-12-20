import { fileURLToPath } from "node:url";
import { HostSample } from "@neo/shared";
import { expect, test } from "vitest";
import { createHost } from "./index.js";

const root = fileURLToPath(
	new URL("../test/fixtures/proc/t1", import.meta.url),
);

test("createHost real returns a working metrics driver on the fixture root", async () => {
	const { metrics } = createHost({ NEO_HOST: "real" }, { root });
	const sample = await metrics.sample();
	expect(HostSample.safeParse(sample).success).toBe(true);
	expect(sample.network).toEqual([{ iface: "eth0", rxBps: 0, txBps: 0 }]);
});

test("createHost mock returns the seeded metrics driver", async () => {
	const { metrics } = createHost({ NEO_HOST: "mock" });
	expect((await metrics.sample()).cpuPercent).toBe(23);
});

test("createHost mock returns an in-memory terminal driver", async () => {
	const { terminal } = createHost({ NEO_HOST: "mock" });
	expect(await terminal.list()).toEqual([]);
	await terminal.ensure({ id: "abcdefghij", target: "host" });
	expect((await terminal.list()).map((s) => s.id)).toEqual(["abcdefghij"]);
	await terminal.kill("abcdefghij");
});

test("createHost real builds the ssh terminal driver from the login user and identity", async () => {
	const opened: string[] = [];
	const identity = {
		async open(target: { host: string; port: number; user: string }) {
			opened.push(target.user);
			throw new Error("stop here");
		},
	};
	const { terminal } = createHost(
		{ NEO_HOST: "real" },
		{ terminal: { loginUser: "user", identity } },
	);
	await expect(terminal.list()).rejects.toThrow("stop here");
	expect(opened).toEqual(["user"]);
});

test("createHost real without a login user and identity has a terminal that says what is missing", async () => {
	const { terminal } = createHost({ NEO_HOST: "real" });
	await expect(terminal.list()).rejects.toThrow(/login user/);
});

test("createHost mock returns the seeded VM driver", async () => {
	const { vm } = createHost({ NEO_HOST: "mock" });
	expect((await vm.list()).map((m) => m.name)).toEqual([
		"dev-debian-01",
		"win11-desktop",
		"haos",
	]);
});

test("createHost real returns the libvirt stub, which says UNAVAILABLE", async () => {
	const { vm } = createHost({ NEO_HOST: "real" }, { vm: {} });
	await expect(vm.list()).rejects.toMatchObject({ code: "UNAVAILABLE" });
});

test("createHost mock returns the seeded Docker driver", async () => {
	const { docker } = createHost({ NEO_HOST: "mock" });
	expect((await docker.info()).available).toBe(true);
	expect((await docker.containers({ all: true })).length).toBe(17);
});

test("createHost real returns a Docker driver", () => {
	const { docker } = createHost({ NEO_HOST: "real" });
	expect(typeof docker.compose.up).toBe("function");
});
