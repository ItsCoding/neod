import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoxConnection, createMockDocker, createMockVm } from "@neo/host";
import { expect, test } from "vitest";
import { mockTransportFor } from "./mock.js";

test("the mock box keeps its folders next to the stacks folder of the dev server", () => {
	const dev = mkdtempSync(join(tmpdir(), "neo-dev-test-"));
	try {
		mockTransportFor({
			entry: "unused",
			release: "1.0.0",
			vm: createMockVm({ seed: "box-2" }),
			docker: createMockDocker({ seed: "box-2" }),
			stackProjects: join(dev, "stacks"),
		});
		// the dev loop removes its folder when it ends, and with it this one
		expect(readdirSync(dev)).toContainEqual(
			expect.stringMatching(/^neo-box-stacks-/),
		);
	} finally {
		rmSync(dev, { recursive: true, force: true });
	}
});

test("the mock box answers activity.read with values of its own", async () => {
	const dev = mkdtempSync(join(tmpdir(), "neo-dev-test-"));
	const connection = new BoxConnection({
		name: "box-2",
		release: "1.0.0",
		transport: mockTransportFor({
			entry: "unused",
			release: "1.0.0",
			vm: createMockVm({ seed: "box-2" }),
			docker: createMockDocker({ seed: "box-2" }),
			stackProjects: join(dev, "stacks"),
		})({} as never, "" as never),
	});
	try {
		const online = new Promise<void>((resolve) => {
			connection.onState((state) => {
				if (state.link === "online") resolve();
			});
		});
		connection.start();
		await online;
		const reading = await connection.request("activity.read", { facts: true });
		expect(reading.containers?.length).toBeGreaterThan(0);
		expect(reading.hardware?.threads.length).toBeGreaterThan(0);
		expect(reading.power?.domains.length).toBeGreaterThan(0);
		expect(reading.facts?.mounts.length).toBeGreaterThan(0);
	} finally {
		await connection.stop();
		rmSync(dev, { recursive: true, force: true });
	}
});
