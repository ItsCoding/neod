import { defineConfig } from "vitest/config";
import NameSequencer from "./tests/integration-real/name-sequencer.js";

export default defineConfig({
	test: {
		// By path, so that tests/integration-real/zz-leftovers.test.ts runs after every other real-host file.
		sequence: { sequencer: NameSequencer },
		projects: [
			{
				test: {
					name: "unit",
					// A loaded host (a real-host run beside `pnpm check`) makes 5 s too short for tests that only touch files.
					testTimeout: 30_000,
					hookTimeout: 30_000,
					include: [
						"packages/*/src/**/*.test.ts",
						"apps/*/src/**/*.test.ts",
						"tests/unit-scripts/**/*.test.ts",
						"tests/support/**/*.test.ts",
					],
					exclude: [
						"**/node_modules/**",
						"**/dist/**",
						"**/*.contract.test.ts",
						"**/*.real.test.ts",
						"apps/web/**",
						// run by `claude plugin test`, which provides the `claude-code/testing` import
						"apps/server/src/claude-view/mod/tests/**",
					],
				},
			},
			{
				test: {
					name: "contract",
					testTimeout: 30_000,
					hookTimeout: 30_000,
					include: [
						"packages/*/src/**/*.contract.test.ts",
						"apps/*/src/**/*.contract.test.ts",
					],
					exclude: ["**/node_modules/**", "**/dist/**"],
				},
			},
			{
				test: {
					name: "integration-real",
					// Cases that run installers and containers; a case that needs longer says so itself.
					testTimeout: 180_000,
					hookTimeout: 180_000,
					include: [
						"packages/*/src/**/*.real.test.ts",
						"apps/*/src/**/*.real.test.ts",
						"tests/integration-real/**/*.test.ts",
					],
					exclude: ["**/node_modules/**", "**/dist/**"],
					// The real-host tests share one dev target container and one dist-release directory.
					fileParallelism: false,
					globalSetup: ["./tests/integration-real/global-setup.ts"],
				},
			},
		],
	},
});
