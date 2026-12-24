import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDocker, createMockVm } from "@neo/host";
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
