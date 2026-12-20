import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [react()],
	server: {
		// The dev stack is reached through neo's gateway under another host name, so any Host header is allowed.
		host: "0.0.0.0",
		port: 5173,
		strictPort: true,
		allowedHosts: true,
	},
	test: {
		include: ["src/**/*.test.{ts,tsx}"],
	},
});
