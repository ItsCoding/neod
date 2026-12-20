// Which area of the product a test belongs to, and the comparison of two counts per area (spec 14.3).

/**
 * @typedef {Record<string, number>} AreaCounts
 * @typedef {{ web: AreaCounts, e2e: { desktop: AreaCounts, phone: AreaCounts }, run?: { web: number } }} Counts
 */

const FEATURE_AREA = {
	home: "home",
	machines: "machines",
	docker: "docker",
	terminal: "terminal",
	files: "files",
	notes: "notes",
	activity: "activity",
	processes: "activity",
	connectivity: "activity",
	maintenance: "maintenance",
	assistant: "assistant",
	settings: "settings",
	backups: "settings",
	desktop: "shell",
	native: "shell",
	services: "shell",
	auth: "auth",
	setup: "auth",
};

/** @param {string} file a path under apps/web/src (relative or absolute) @returns {string} */
export function areaOfWebTest(file) {
	const marker = "apps/web/src/";
	const at = file.indexOf(marker);
	const path = at >= 0 ? file.slice(at + marker.length) : file;
	const parts = path.split("/");
	const top = parts[0] ?? "";
	if (top === "features") return FEATURE_AREA[parts[1] ?? ""] ?? "other";
	if (top === "components") return parts[1] === "shell" ? "shell" : "ui";
	if (top === "routes") {
		const name = parts[1] ?? "";
		return name.startsWith("login") || name.startsWith("setup")
			? "auth"
			: "shell";
	}
	if (top === "lib") {
		const name = parts[1] ?? "";
		return name.startsWith("view") || name.startsWith("window")
			? "shell"
			: "lib";
	}
	if (top === "test") return "lib";
	if (
		parts.length === 1 &&
		(top.startsWith("pages") ||
			top.startsWith("page-def") ||
			top.startsWith("page-routes") ||
			top.startsWith("router"))
	) {
		return "shell";
	}
	return "other";
}

/** @param {string} file an e2e spec (the folders are ignored) @returns {string} */
export function areaOfE2eSpec(file) {
	const name = (file.split("/").pop() ?? "").replace(
		/\.spec\.[cm]?[jt]sx?$/,
		"",
	);
	const is = (...prefixes) => prefixes.some((p) => name.startsWith(p));
	if (is("activity", "hardware", "connectivity")) return "activity";
	if (is("assistant")) return "assistant";
	if (is("backups", "settings-", "storage", "network", "web-address")) {
		return "settings";
	}
	if (is("machines", "console", "iso", "nas-iso")) return "machines";
	if (is("docker", "image-projects", "stack-files")) return "docker";
	if (is("files")) return "files";
	if (is("home")) return "home";
	if (is("maintenance")) return "maintenance";
	if (is("notes")) return "notes";
	if (is("terminal")) return "terminal";
	if (is("desktop", "layout", "native-shell")) return "shell";
	if (is("login", "csp", "setup-names")) return "auth";
	return "other";
}

/**
 * One entry per test: a file with 12 tests appears 12 times in `files`.
 * @param {string[]} files @param {(file: string) => string} areaOf @returns {AreaCounts}
 */
export function countByArea(files, areaOf) {
	/** @type {AreaCounts} */
	const out = {};
	for (const file of files) {
		const area = areaOf(file);
		out[area] = (out[area] ?? 0) + 1;
	}
	return out;
}

/**
 * Every area whose count went down. A new area is no drop; an area that is gone dropped to 0.
 * @param {Counts} before @param {Counts} after
 * @returns {{ scope: string; area: string; before: number; after: number }[]}
 */
export function regressions(before, after) {
	const scopes = [
		["web", before.web, after.web],
		["e2e desktop", before.e2e.desktop, after.e2e.desktop],
		["e2e phone", before.e2e.phone, after.e2e.phone],
	];
	const out = [];
	// `vitest list` misses the tests that are generated while the files run; the total of a real run
	// (`--run`) sees them. It is only compared when both sides have it.
	const ranBefore = before.run?.web;
	const ranAfter = after.run?.web;
	if (
		ranBefore !== undefined &&
		ranAfter !== undefined &&
		ranAfter < ranBefore
	) {
		out.push({
			scope: "web run total",
			area: "all",
			before: ranBefore,
			after: ranAfter,
		});
	}
	for (const [scope, was, now] of scopes) {
		for (const [area, count] of Object.entries(was)) {
			const next = now[area] ?? 0;
			if (next < count) out.push({ scope, area, before: count, after: next });
		}
	}
	return out;
}
