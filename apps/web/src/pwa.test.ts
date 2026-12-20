import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Native UI spec 8: neo installs as a PWA (iOS "Add to Home Screen", Android/desktop install). These pin the files and tags.
const web = (path: string) => resolve(import.meta.dirname, "..", path);
const text = (path: string) => readFileSync(web(path), "utf8");
const html = text("index.html");
const manifest = JSON.parse(text("public/manifest.webmanifest")) as {
	name: string;
	short_name: string;
	id: string;
	start_url: string;
	scope: string;
	display: string;
	display_override: string[];
	background_color: string;
	theme_color: string;
	lang: string;
	icons: { src: string; sizes: string; type: string; purpose?: string }[];
	shortcuts: { name: string; url: string }[];
	share_target?: unknown;
};

/** The attributes of the first `<tag ...>` of `html` that has `attr="value"`. */
function tags(tag: string): Record<string, string>[] {
	return [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))].map((m) =>
		Object.fromEntries(
			[...(m[1] ?? "").matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [
				a[1],
				a[2],
			]),
		),
	);
}
const meta = (name: string) => tags("meta").filter((m) => m.name === name);
const link = (rel: string) => tags("link").filter((l) => l.rel === rel);

describe("index.html", () => {
	it("fills the screen under the notch: viewport-fit=cover", () => {
		expect(meta("viewport")[0]?.content).toBe(
			"width=device-width, initial-scale=1.0, viewport-fit=cover",
		);
	});

	it("opens as an app from the home screen on iOS and elsewhere", () => {
		expect(meta("apple-mobile-web-app-capable")[0]?.content).toBe("yes");
		expect(meta("mobile-web-app-capable")[0]?.content).toBe("yes");
		expect(meta("apple-mobile-web-app-title")[0]?.content).toBe("neod");
		expect(meta("apple-mobile-web-app-status-bar-style")[0]?.content).toBe(
			"black-translucent",
		);
		expect(meta("format-detection")[0]?.content).toBe("telephone=no");
	});

	it("has a theme colour for dark and one for light, each with its media query", () => {
		const colours = meta("theme-color");
		expect(colours).toHaveLength(2);
		const dark = colours.find(
			(c) => c.media === "(prefers-color-scheme: dark)",
		);
		const light = colours.find(
			(c) => c.media === "(prefers-color-scheme: light)",
		);
		expect(dark?.content).toBe("#000000");
		// The light theme's page background (styles/tokens.css), so the status bar matches the page.
		const tokens = text("src/styles/tokens.css");
		const lightBg =
			/html\[data-theme='light'\]\s*{\s*--bg:\s*(#[0-9a-f]{3,6})/i.exec(
				tokens,
			)?.[1];
		expect(lightBg).toBeDefined();
		expect(light?.content?.toLowerCase()).toBe(lightBg?.toLowerCase());
	});

	it("links the manifest, the touch icon and the svg icon", () => {
		expect(link("manifest")[0]?.href).toBe("/manifest.webmanifest");
		// Behind a proxy with its own login (Cloudflare Access) the manifest request must carry the cookies, or it is redirected
		// and "Add to Home Screen" falls back to a bookmark.
		expect(link("manifest")[0]?.crossorigin).toBe("use-credentials");
		expect(link("apple-touch-icon")[0]?.href).toBe(
			"/icons/apple-touch-icon.png",
		);
		const icon = link("icon")[0];
		expect(icon?.href).toBe("/favicon.svg");
		expect(icon?.type).toBe("image/svg+xml");
	});
});

// Under Auto with a light system the page would paint dark (the tokens default to dark) until React mounts. A tiny script of
// our own origin (the CSP allows `script-src 'self'`) sets `data-theme` before the first paint, with the rules of lib/theme.tsx.
describe("theme-boot.js", () => {
	const boot = () => text("public/theme-boot.js");

	function run(options: {
		stored?: string;
		migrated?: boolean;
		system?: "light" | "dark";
		noMatchMedia?: boolean;
		brokenStorage?: boolean;
	}) {
		document.documentElement.removeAttribute("data-theme");
		localStorage.clear();
		if (options.stored !== undefined)
			localStorage.setItem("neo-theme", options.stored);
		if (options.migrated) localStorage.setItem("neo-theme:v2", "1");
		const realMatchMedia = window.matchMedia;
		const realGetItem = Storage.prototype.getItem;
		window.matchMedia = (options.noMatchMedia
			? undefined
			: (query: string) => ({
					matches:
						query.includes("light") && !query.includes("dark")
							? options.system === "light"
							: options.system === "dark",
				})) as unknown as typeof window.matchMedia;
		if (options.brokenStorage)
			Storage.prototype.getItem = () => {
				throw new Error("blocked");
			};
		try {
			new Function(boot())();
		} finally {
			window.matchMedia = realMatchMedia;
			Storage.prototype.getItem = realGetItem;
		}
		return document.documentElement.dataset.theme;
	}

	it("is loaded by index.html in the head, before the app, as a plain script of this origin", () => {
		const head = html.slice(0, html.indexOf("</head>"));
		expect(head).toContain('<script src="/theme-boot.js"></script>');
		expect(html.indexOf("/theme-boot.js")).toBeLessThan(
			html.indexOf("/src/main.tsx"),
		);
	});

	it("nothing stored follows the system", () => {
		expect(run({ system: "light" })).toBe("light");
		expect(run({ system: "dark" })).toBe("dark");
	});

	it("an explicit Light or Dark wins over the system", () => {
		expect(run({ stored: "light", migrated: true, system: "dark" })).toBe(
			"light",
		);
		expect(run({ stored: "dark", migrated: true, system: "light" })).toBe(
			"dark",
		);
	});

	it("a stored dark of the old provider (no marker) follows the system, a stored light stays", () => {
		expect(run({ stored: "dark", system: "light" })).toBe("light");
		expect(run({ stored: "light", system: "dark" })).toBe("light");
	});

	it("auto and unknown values follow the system", () => {
		expect(run({ stored: "auto", migrated: true, system: "light" })).toBe(
			"light",
		);
		expect(run({ stored: "sepia", migrated: true, system: "light" })).toBe(
			"light",
		);
	});

	it("is dark where the browser cannot say, and never throws on blocked storage", () => {
		expect(run({ noMatchMedia: true })).toBe("dark");
		expect(run({ brokenStorage: true, system: "light" })).toBe("light");
	});
});

describe("manifest.webmanifest", () => {
	it("names the app and scopes it to the whole origin", () => {
		expect(manifest.name).toBe("neod");
		expect(manifest.short_name).toBe("neod");
		expect(manifest.id).toBe("/");
		expect(manifest.scope).toBe("/");
		expect(manifest.lang).toBe("en");
	});

	it("starts at the shell's start app and marks the launch as a PWA one", () => {
		expect(manifest.start_url).toBe("/?source=pwa");
	});

	it("is standalone, with minimal-ui as the fallback", () => {
		expect(manifest.display).toBe("standalone");
		expect(manifest.display_override).toEqual(["standalone", "minimal-ui"]);
	});

	it("is black until the page paints", () => {
		expect(manifest.background_color).toBe("#000000");
		expect(manifest.theme_color).toBe("#000000");
	});

	it("has the icons, one of them maskable", () => {
		const purposes = manifest.icons.map(
			(i) => `${i.sizes}:${i.purpose ?? "any"}`,
		);
		expect(purposes).toContain("192x192:any");
		expect(purposes).toContain("512x512:any");
		expect(purposes).toContain("512x512:maskable");
		expect(manifest.icons.filter((i) => i.purpose === "maskable")).toHaveLength(
			1,
		);
	});

	it("has shortcuts to the Terminal, Docker and the Assistant, by their page addresses", () => {
		expect(manifest.shortcuts.map((s) => [s.name, s.url])).toEqual([
			["Terminal", "/terminal/sessions"],
			["Docker", "/docker"],
			["Assistant", "/assistant"],
		]);
	});

	it("every icon of the manifest and of index.html exists under public/", () => {
		const paths = [
			...manifest.icons.map((i) => i.src),
			link("apple-touch-icon")[0]?.href,
			link("icon")[0]?.href,
		];
		for (const path of paths) {
			expect(path, "a path").toBeDefined();
			expect(existsSync(web(`public${path}`)), `public${path}`).toBe(true);
		}
	});
});

describe("the Drop share target", () => {
	it("posts a multipart form (title, text, link and any files) to /drop/share", () => {
		expect(manifest.share_target).toEqual({
			action: "/drop/share",
			method: "POST",
			enctype: "multipart/form-data",
			params: {
				title: "title",
				text: "text",
				url: "url",
				files: [{ name: "files", accept: ["*/*"] }],
			},
		});
	});

	it("is answered by the one service worker, under the manifest's scope", () => {
		expect(existsSync(web("public/sw.js"))).toBe(true);
		expect(manifest.scope).toBe("/");
	});
});
