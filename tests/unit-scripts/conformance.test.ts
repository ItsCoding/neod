// Line checks over the setup of the OpenID conformance suite (no YAML dependency, nothing is run; tests/conformance).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const text = (path: string) => readFileSync(join(REPO, path), "utf8");
const workflow = text(".github/workflows/conformance.yml");
const config = JSON.parse(text("tests/conformance/config.json"));

describe("the conformance workflow", () => {
	test("starts by hand and for a pull request that touches the public sign-in or its libraries", () => {
		expect(workflow).toContain("workflow_dispatch:");
		for (const path of [
			"apps/server/src/signin-public/**",
			"apps/server/src/app-login/public/**",
			"apps/server/package.json",
			"pnpm-lock.yaml",
			"tests/conformance/**",
		])
			expect(workflow).toContain(`- ${path}\n`);
		expect(workflow).not.toMatch(/^\s+pull_request_target:/m);
		expect(workflow).toContain("contents: read");
		expect(workflow).toContain("timeout-minutes: 30");
	});

	test("every action is pinned to a commit, and the suite to the release the README names", () => {
		for (const [, used] of workflow.matchAll(/uses: (\S+)/g))
			expect(used).toMatch(/^\.\/|@[0-9a-f]{40}$/);
		const [, tag] = /SUITE_TAG: (release-v[\d.]+)/.exec(workflow) ?? [];
		expect(tag).toBeDefined();
		expect(text("tests/conformance/README.md")).toContain(tag as string);
	});

	test("runs both plans with the expected lists", () => {
		for (const part of [
			"oidcc-basic-certification-test-plan[server_metadata=discovery][client_registration=static_client]",
			"oidcc-config-certification-test-plan",
			"--expected-failures-file expected-failures.json",
			"--expected-skips-file expected-skips.json",
		])
			expect(workflow).toContain(part);
		for (const list of ["expected-failures", "expected-skips"])
			expect(
				Array.isArray(JSON.parse(text(`tests/conformance/${list}.json`))),
			).toBe(true);
	});

	test("the suite reaches the sign-in under the name its configuration says", () => {
		const provider = new URL(config.server.discoveryUrl);
		expect(text("tests/conformance/compose.override.yml")).toContain(
			`"${provider.hostname}:host-gateway"`,
		);
		for (const task of config.browser[0].tasks)
			expect(task.match).toMatch(
				new RegExp(
					`^https://(${provider.host}/interaction/|localhost\\.emobix\\.co\\.uk:8443/test/a/${config.alias}/callback)`,
				),
			);
	});
});

test("the sign-in libraries are watched every week, at exact versions", () => {
	const dependabot = text(".github/dependabot.yml");
	expect(dependabot).toContain("interval: weekly");
	for (const name of ["oidc-provider", "koa", "jose", "@simplewebauthn/*"])
		expect(dependabot).toContain(`dependency-name: "${name}"`);
	const { dependencies } = JSON.parse(text("apps/server/package.json"));
	for (const name of ["oidc-provider", "jose", "@simplewebauthn/server"])
		expect(dependencies[name]).toMatch(/^\d+\.\d+\.\d+$/);
});
