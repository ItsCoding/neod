import { describe, expect, it } from "vitest";
import { innerLeftovers } from "./docker-host.js";
import { run, skipRealHost } from "./helpers.js";

// Runs last (files run in name order): every Docker test names what it creates `neo-t-` or labels it `neo.test=1` and
// removes it again. Whatever is still here would fill the Docker VM disk run after run.
// The two fixture registries (`neo-t-registry*`) are the one exception; they are removed by the file that started them.

describe.skipIf(skipRealHost)("the dev target after the real tests", () => {
	it("no neo-t- containers, volumes, networks or compose projects are left in the target", () => {
		// Docker only exists once a Docker test ran; a run of other files has nothing to look at.
		if (run(["which", "docker"]).status !== 0) return;
		const left = innerLeftovers().filter((l) => !l.includes("neo-t-registry"));
		expect(left).toEqual([]);
		const labelled = run([
			"docker",
			"ps",
			"-a",
			"-q",
			"--filter",
			"label=neo.test=1",
		]);
		expect(labelled.out.trim()).toBe("");
	});
});
