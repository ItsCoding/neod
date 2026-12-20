import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertCasaOS } from "@neo/catalog";
import { createMockDocker } from "@neo/host";
import type { CatalogApp } from "@neo/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import { discoverStores } from "./discover.js";
import type { ReportCompose } from "./report.js";

// Synthetic only: no upstream store content.
const LIST = `---
title: Stores
---

## 1. Good Store

Synthetic store.

\`\`\`bash
https://github.com/Good-Owner/Store/archive/refs/heads/main.zip
\`\`\`

## 2. Empty Store

\`\`\`bash
https://github.com/empty/store/archive/refs/heads/main.zip
\`\`\`

## 3. Zip Only

\`\`\`bash
https://apps.example.org/zip-only.zip
\`\`\`

## 4. LinuxServer Copy

\`\`\`bash
https://github.com/WisdomSky/LinuxServer-AppStore/archive/refs/heads/main.zip
\`\`\`
`;

const GOOD = "https://github.com/good-owner/store";
const EMPTY = "https://github.com/empty/store";

let root: string;

function app(id: string, compose: string) {
	const folder = join(root, "Apps", id);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "docker-compose.yml"), compose);
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-discover-test-"));
	app(
		"notes",
		"services:\n  notes:\n    image: acme/notes\n    ports: ['8080:80']\nx-casaos: {main: notes, port_map: 8080, title: {en_US: Notes}}\n",
	);
	app(
		"docker",
		"services:\n  panel:\n    image: acme/panel\n    volumes: ['/var/run/docker.sock:/var/run/docker.sock']\nx-casaos: {main: panel, title: {en_US: Panel}}\n",
	);
	app(
		"takes-neo",
		"services:\n  web:\n    image: acme/web\n    volumes: ['/var/lib/neo:/x']\n",
	);
	app(
		"custom",
		"services:\n  app:\n    image: acme/custom\n    frobnicate: 1\n",
	);
	app("broken", "services:\n  web:\n    image: acme/broken\n");
	app("junk", "a: [\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const mock = createMockDocker();
const compose: ReportCompose = async (project) => {
	if (project.name === "broken") throw new Error("yaml: line 1: no good");
	return mock.compose.config(project, { interpolate: true });
};

const known: CatalogApp[] = [
	convertCasaOS({
		id: "Notes",
		config: "",
		compose: "services:\n  notes:\n    image: acme/notes\n",
	}),
].filter((a): a is CatalogApp => !("skip" in a));

test("reports each candidate once, with the outcome counts of its apps", async () => {
	const checked: string[] = [];
	const rows = await discoverStores({
		list: LIST,
		known,
		compose,
		checkout: async (repo) => {
			checked.push(repo);
			return repo === GOOD ? root : null;
		},
	});
	expect(rows.map((r) => [r.name, r.problem])).toEqual([
		["Good Store", null],
		["Empty Store", "could not be checked out"],
		["Zip Only", "no GitHub repository"],
		["LinuxServer Copy", "already a neod catalog source"],
	]);
	expect(checked).toEqual([GOOD, EMPTY]);
	expect(rows[0]).toMatchObject({
		repo: GOOD,
		ref: { kind: "branch", name: "main" },
		apps: 6,
		converted: 5,
		noFlags: 1,
		confirm: 2,
		refused: 1,
		composeError: 1,
		manual: 0,
		duplicates: 1,
	});
	expect(rows[1]).toMatchObject({ apps: 0, converted: 0, noFlags: 0 });
});

test("counts risk codes and unreviewed options per app", async () => {
	const [good] = await discoverStores({
		list: LIST,
		known,
		compose,
		checkout: async (repo) => (repo === GOOD ? root : null),
	});
	expect(good?.unusual).toMatchObject({
		docker_socket: 1,
		"unreviewed_option: frobnicate": 1,
	});
});

test("a store that is not a CasaOS folder has no apps", async () => {
	const empty = mkdtempSync(join(tmpdir(), "neo-discover-empty-"));
	try {
		const [good] = await discoverStores({
			list: LIST,
			known,
			compose,
			checkout: async () => empty,
		});
		expect(good).toMatchObject({ problem: null, apps: 0, converted: 0 });
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});
