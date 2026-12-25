import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * The licence and the third-party notices go to the root of the build, so the About page (and the AGPL source offer) can link
 * them next to the app. The files are the repository's own: nothing is copied from elsewhere.
 */
function publishNotices(): Plugin {
	const repoRoot = resolve(import.meta.dirname, "../..");
	return {
		name: "neo-publish-notices",
		apply: "build",
		generateBundle() {
			for (const fileName of ["LICENSE", "THIRD-PARTY-NOTICES.md"]) {
				this.emitFile({
					type: "asset",
					fileName,
					source: readFileSync(resolve(repoRoot, fileName)),
				});
			}
		},
	};
}

export default defineConfig({
	plugins: [react(), tailwindcss(), publishNotices()],
	resolve: {
		alias: { "@": `${import.meta.dirname}/src` },
	},
	// The worker that draws diagrams loads each kind of diagram when one is asked for.
	worker: { format: "es" },
	build: {
		// A font written into a stylesheet as `data:` is refused by `font-src 'self'` (KaTeX has some very small ones).
		assetsInlineLimit: (file) =>
			/\.(woff2?|ttf)$/.test(file) ? false : undefined,
	},
	server: {
		// Dev only: forward the tRPC HTTP and WebSocket endpoint, the other WebSocket endpoints (`/ws`) and the plain HTTP
		// routes (file upload and download) to the local neo server.
		proxy: {
			"/trpc": {
				target: process.env.NEO_SERVER_URL ?? "http://127.0.0.1:3000",
				ws: true,
			},
			// The live connections of a page that are not tRPC subscriptions: Notes syncs over `/ws/notes/<id>`.
			"/ws": {
				target: process.env.NEO_SERVER_URL ?? "http://127.0.0.1:3000",
				ws: true,
			},
			"/api": {
				target: process.env.NEO_SERVER_URL ?? "http://127.0.0.1:3000",
			},
			// The desktop wallpaper (upload and picture); `/desktop` itself is a page of the app.
			"/desktop/wallpaper": {
				target: process.env.NEO_SERVER_URL ?? "http://127.0.0.1:3000",
			},
		},
	},
});
