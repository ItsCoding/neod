import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The frontend lives in web/ and builds into dist/web, which the API serves in production.
export default defineConfig({
	root: "web",
	plugins: [react()],
	build: { outDir: "../dist/web", emptyOutDir: true },
	server: {
		// The dev stack is reached through neo's gateway under another host name, so any Host header is allowed.
		host: "0.0.0.0",
		port: 5173,
		strictPort: true,
		allowedHosts: true,
		proxy: {
			"/api": `http://127.0.0.1:${process.env.API_PORT ?? 3001}`,
		},
	},
});
