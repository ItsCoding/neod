import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDocker } from "@neo/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { formatReport, type ReportCompose, runReport } from "./report.js";

const FIXTURES = new URL(
	"../../../../packages/catalog/test-fixtures/coolify/",
	import.meta.url,
);
const root = mkdtempSync(join(tmpdir(), "neo-report-test-"));
const templates = join(root, "templates/compose");

beforeAll(() => {
	mkdirSync(templates, { recursive: true });
	cpSync(FIXTURES, templates, { recursive: true });
	writeFileSync(
		join(templates, "broken.yaml"),
		"services:\n  web:\n    image: a\n",
	);
	writeFileSync(
		join(templates, "takes-neo.yaml"),
		"services:\n  web:\n    image: a\n    volumes:\n      - /var/lib/neo:/x\n",
	);
	writeFileSync(
		join(root, "outside.yaml"),
		"services:\n  web:\n    image: a\n",
	);
	symlinkSync(join(root, "outside.yaml"), join(templates, "linked.yaml"));
	writeFileSync(join(templates, "empty.yaml"), "services: {}\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const mock = createMockDocker();
const compose: ReportCompose = async (project) => {
	if (project.name === "broken") throw new Error("yaml: line 1: no good");
	return mock.compose.config(project, { interpolate: true });
};

describe("runReport", () => {
	test("counts every template once", async () => {
		const report = await runReport({ dir: root, compose });
		expect(report).toMatchObject({
			templates: 9,
			converted: 8,
			noFlags: 3,
			needsConfirmation: 1,
			refused: 1,
			composeError: 1,
			manual: 2,
			skipped: 1,
		});
		expect(report.reasons.length).toBeGreaterThan(0);
		const text = formatReport(report);
		expect(text).toContain("no flags: 3");
		expect(text).toContain("docker_socket");
		expect(text).toContain("compose error: yaml: line 1: no good");
	});

	test("names every app of each outcome, so that two runs can be compared", async () => {
		const report = await runReport({ dir: root, compose });
		const { apps } = report;
		expect(apps.noFlags).toHaveLength(report.noFlags);
		expect(apps.noFlags).toContain("demo-gallery");
		expect(apps.confirm).toEqual([
			"docker-panel: docker_socket, bind_outside_roots",
		]);
		expect(apps.refused).toEqual(["takes-neo: refused-path"]);
		expect(apps.composeError).toEqual(["broken"]);
		expect(apps.manual.map((a) => a.split(":")[0])).toEqual([
			"signed-keys",
			"starter-files",
		]);
		expect(formatReport(report)).toContain("refused (1):\n  takes-neo");
	});

	test("never hands a manual app to Compose", async () => {
		const seen: string[] = [];
		await runReport({
			dir: root,
			compose: async (p) => {
				seen.push(p.name);
				return compose(p);
			},
		});
		expect(seen).not.toContain("starter-files");
		expect(seen).not.toContain("signed-keys");
		expect(seen).toContain("demo-gallery");
	});
});
test("Runtipi reports schema 2 separately from manual YAML-only templates", async () => {
	const folder = join(root, "apps", "notes");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "config.json"), '{"name":"Notes"}');
	writeFileSync(
		join(folder, "docker-compose.json"),
		'{"schemaVersion":2,"services":[{"name":"notes","image":"example/notes"}]}',
	);
	expect(
		await runReport({ source: "runtipi", dir: root, compose }),
	).toMatchObject({ templates: 1, converted: 1, noFlags: 1 });
});

test("reports a second CasaOS repository under its own source id", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-linuxserver-report-"));
	try {
		const folder = join(catalog, "Apps", "Firefox");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "docker-compose.yml"),
			"services: {firefox: {image: linuxserver/firefox}}\nx-casaos: {main: firefox, title: {en_US: Firefox}}\n",
		);
		expect(
			await runReport({ source: "linuxserver", dir: catalog, compose }),
		).toMatchObject({ templates: 1, converted: 1, noFlags: 1 });
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});

test("counts a YAML-only community Runtipi repository as manual", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-geiserx-report-"));
	try {
		const folder = join(catalog, "apps", "notes");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "config.json"), '{"name":"Notes"}');
		writeFileSync(
			join(folder, "docker-compose.yml"),
			"services: {notes: {image: geiserx/notes}}\n",
		);
		expect(
			await runReport({ source: "geiserx", dir: catalog, compose }),
		).toMatchObject({ templates: 1, converted: 1, manual: 1, yamlOnly: 0 });
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});

test("a LinuxServer desktop with shm_size, seccomp and /dev/dri asks for a confirmation and is not refused", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-desktop-report-"));
	try {
		const folder = join(catalog, "Apps", "Firefox");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "docker-compose.yml"),
			[
				"services:",
				"  app:",
				"    image: lscr.io/linuxserver/firefox:latest",
				"    shm_size: 1gb",
				"    security_opt: [seccomp:unconfined]",
				"    devices: ['/dev/dri:/dev/dri']",
				"    ports: [{target: 3000, published: 3000, protocol: tcp}]",
				"    volumes: ['/DATA/AppData/$AppID/config:/config']",
				"x-casaos: {main: app, title: {en_US: Firefox}, port_map: '3000'}",
				"",
			].join("\n"),
		);
		const report = await runReport({
			source: "linuxserver",
			dir: catalog,
			compose,
		});
		expect(report).toMatchObject({ converted: 1, refused: 0, noFlags: 0 });
		expect(report.apps.confirm).toHaveLength(1);
		expect(report.apps.confirm[0]).toMatch(/^firefox: /);
		expect(report.apps.confirm[0]).toContain("security_opt_unconfined");
		expect(report.apps.confirm[0]).toContain("devices");
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});

test("a LinuxServer desktop that binds other host devices is still refused", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-desktop-refused-"));
	try {
		const folder = join(catalog, "Apps", "Steamos");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "docker-compose.yml"),
			[
				"services:",
				"  app:",
				"    image: linuxserver/steamos:latest",
				"    ports: [{target: 3000, published: 3000, protocol: tcp}]",
				"    volumes:",
				"      - {type: bind, source: /dev/input, target: /dev/input}",
				"x-casaos: {main: app, title: {en_US: SteamOS}, port_map: '3000'}",
				"",
			].join("\n"),
		);
		const report = await runReport({
			source: "linuxserver",
			dir: catalog,
			compose,
		});
		expect(report.apps.refused).toEqual(["steamos: refused-path"]);
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});

test("reports a Dokploy catalog, with its mounted files and generated settings", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-dokploy-report-"));
	try {
		const folder = join(catalog, "blueprints", "notes");
		mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(folder, "docker-compose.yml"),
			"services:\n  web:\n    image: acme/notes\n    environment:\n      - TOKEN=${TOKEN}\n      - HOST=${HOST}\n",
		);
		writeFileSync(
			join(folder, "template.toml"),
			'[config.env]\nTOKEN = "${password:24}"\nHOST = "${domain}"\n[[config.domains]]\nserviceName = "web"\nport = 80\nhost = "x"\n',
		);
		writeFileSync(join(folder, "meta.json"), '{"id":"notes","name":"Notes"}');
		const odd = join(catalog, "blueprints", "odd");
		mkdirSync(odd);
		writeFileSync(
			join(odd, "docker-compose.yml"),
			"services: {web: {image: a}}",
		);
		writeFileSync(join(odd, "template.toml"), "");
		writeFileSync(join(odd, "meta.json"), '{"id":"another"}');
		const report = await runReport({
			source: "dokploy",
			dir: catalog,
			compose,
		});
		expect(report).toMatchObject({
			templates: 2,
			converted: 1,
			noFlags: 1,
			skipped: 1,
		});
		expect(report.apps.noFlags).toEqual(["notes"]);
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});

test("reports a CapRover catalog: one YAML file per app, converted and judged like any stack", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-caprover-report-"));
	try {
		const apps = join(catalog, "public", "v5", "apps");
		mkdirSync(apps, { recursive: true });
		writeFileSync(
			join(apps, "notes.yml"),
			`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes:$$cap_notes_version
        caproverExtra:
            containerHttpPort: '3000'
caproverOneClickApp:
    variables:
        - id: $$cap_notes_version
          label: Version
          defaultValue: '1.0'
`,
		);
		writeFileSync(
			join(apps, "old.yml"),
			"captainVersion: 4\nservices: {web: {image: a}}\n",
		);
		const report = await runReport({
			source: "caprover",
			dir: catalog,
			compose,
		});
		expect(report).toMatchObject({
			templates: 2,
			converted: 1,
			noFlags: 1,
			skipped: 1,
		});
		expect(report.apps.noFlags).toEqual(["notes"]);
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});

test("reports a plain Compose catalog: one folder per app, converted and judged like any stack", async () => {
	const catalog = mkdtempSync(join(tmpdir(), "neo-compose-report-"));
	try {
		const notes = join(catalog, "examples", "notes");
		mkdirSync(notes, { recursive: true });
		writeFileSync(
			join(notes, "docker-compose.yml"),
			"services:\n  notes:\n    image: acme/notes\n    volumes:\n      - ${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/notes/data:/data\n",
		);
		writeFileSync(join(notes, "README.md"), "# Notes\n\nA notes app.\n");
		const broken = join(catalog, "examples", "broken");
		mkdirSync(broken);
		writeFileSync(join(broken, "docker-compose.yml"), "services: [");
		const bare = join(catalog, "examples", "bare");
		mkdirSync(bare);
		writeFileSync(join(bare, "README.md"), "# Bare\n");
		const report = await runReport({
			source: "haxxnet",
			dir: catalog,
			compose,
		});
		expect(report).toMatchObject({
			templates: 2,
			converted: 1,
			noFlags: 1,
			skipped: 1,
		});
		expect(report.apps.noFlags).toEqual(["notes"]);
	} finally {
		rmSync(catalog, { recursive: true, force: true });
	}
});
