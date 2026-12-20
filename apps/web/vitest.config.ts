import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.js";

export default mergeConfig(
	viteConfig,
	defineConfig({
		test: {
			environment: "jsdom",
			// Node 25+ has its own localStorage global; vitest's jsdom environment touches it and Node warns once per worker
			// ("localStorage is not available because --localstorage-file was not provided"). The tests use jsdom's.
			execArgv: ["--no-experimental-webstorage"],
			include: ["src/**/*.test.{ts,tsx}"],
			setupFiles: ["src/test/setup.ts"],
		},
	}),
);
