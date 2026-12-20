// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are Compose variables
import { readdirSync, readFileSync } from "node:fs";
import type { CatalogApp } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { CONVERTER_VERSION, convertCoolify } from "./coolify.js";
import { isKnownKind } from "./generate.js";
import { renderApp } from "./render.js";

const template = (body: string, header = "# port: 80") => `${header}\n${body}`;

function convert(text: string, file = "demo-app.yaml"): CatalogApp {
	const result = convertCoolify({ file, text });
	if ("skip" in result) throw new Error(`skipped: ${result.skip}`);
	return result;
}
const composeOf = (app: CatalogApp) =>
	parse(app.compose) as {
		services: Record<string, Record<string, unknown>>;
		volumes?: Record<string, unknown>;
		configs?: Record<string, { content: string }>;
	};
const service = (app: CatalogApp, name = "web") =>
	composeOf(app).services[name] as Record<string, unknown>;

const ONE = "services:\n  web:\n    image: nginx\n";

describe("convertCoolify header", () => {
	test("a template marked as ignored is offered, and marked as not maintained", () => {
		expect(convert(template(ONE, "# ignore: true")).unmaintained).toBe(true);
		expect(convert(template(ONE)).unmaintained).toBe(false);
	});

	test("reads name, summary, category, tags, icon and port", () => {
		const app = convert(
			template(
				ONE,
				[
					"# documentation: https://example.org",
					"# slogan: A demo app: small and quick.",
					"# category: media",
					"# tags: photo, video,,backup",
					"# logo: svgs/demo.svg",
					"# port: 8080",
				].join("\n"),
			),
			"demo-photo_app.yml",
		);
		expect(app).toMatchObject({
			key: "coolify.demo-photo_app",
			source: "coolify",
			appId: "demo-photo_app",
			name: "Demo Photo App",
			summary: "A demo app: small and quick.",
			category: "media",
			tags: ["photo", "video", "backup"],
			icon: "svgs/demo.svg",
			web: { service: "web", port: 8080 },
			level: "basic",
			manualReason: null,
			extraPermissions: false,
			converterVersion: CONVERTER_VERSION,
		});
		expect(app.sourceHash).toMatch(/^[0-9a-f]{64}$/);
	});

	test("the converter is at version 11, so stored apps are converted again with the passwords and desktop ports of round three", () => {
		expect(CONVERTER_VERSION).toBe(11);
	});

	test("a LinuxServer desktop of any format loses both of its desktop ports and is marked", () => {
		const text = [
			"services:",
			"  web:",
			"    image: lscr.io/linuxserver/firefox",
			"    ports: ['3000:3000', '3001:3001', '4713:4713']",
			"    environment: [SERVICE_FQDN_WEB_3000]",
		].join("\n");
		const app = convert(template(text, "# port: 3000"));
		expect(app.desktop).toBe(true);
		expect(app.notes?.[0]).toMatch(/no login of its own/);
		expect(service(app).ports).toEqual(["4713:4713"]);
		const plain = convert(
			template(
				text.replace("lscr.io/linuxserver/firefox", "acme/firefox"),
				"# port: 3000",
			),
		);
		expect(plain.desktop).toBeUndefined();
		expect(service(plain).ports).toEqual(["3001:3001", "4713:4713"]);
	});

	describe("every shape of a desktop leaves 3000 and 3001 unpublished", () => {
		const desktop = (
			image: string,
			ports: string,
			extra = "",
			header = "# port: 3000",
		) =>
			template(
				`services:\n  web:\n    image: ${image}\n    ports: ${ports}\n${extra}`,
				header,
			);
		const published = (app: CatalogApp, name = "web") =>
			composeOf(app).services[name]?.ports;

		test.each([
			["a range", "['3000-3001:3000-3001']"],
			["a range from 3001", "['3000:3000', '3001-3002:3001-3002']"],
			["an upper-case protocol", "['3000:3000', '3001:3001/TCP']"],
			["a udp entry", "['3000:3000', '3000:3000/udp']"],
			[
				"a long entry with a string target",
				"[{target: '3001', published: 3001}]",
			],
		])("%s", (_, ports) => {
			const app = convert(desktop("lscr.io/linuxserver/firefox", ports));
			expect(app.desktop).toBe(true);
			expect(published(app)).toBeUndefined();
		});

		test.each([
			"docker.io/linuxserver/firefox",
			"index.docker.io/linuxserver/chromium",
			"registry-1.docker.io/linuxserver/webtop",
			"ghcr.io/linuxserver/firefox",
			"LinuxServer/firefox",
			"${IMAGE:-lscr.io/linuxserver/firefox}",
			"${IMAGE}",
			"quay.io/linuxserver.io/firefox",
			"myregistry:5000/linuxserver/firefox",
			"lscr.io/linuxserver/firefox:${TAG:-latest}",
			"lscr.io/linuxserver/firefox@sha256:abcdef",
		])("the image %s is a desktop", (image) => {
			const app = convert(desktop(image, "['3000:3000', '3001:3001']"));
			expect(app.desktop).toBe(true);
			expect(published(app)).toBeUndefined();
		});

		test.each([
			["the same ports", "['3000:3000', '3001:3001', '8888:8888']", "3000"],
			["remapped ports", "['8080:3000', '8443:3001', '8888:8888']", "8080"],
		])(
			"a desktop behind a VPN sidecar that carries the ports (%s)",
			(_, ports, web) => {
				const app = convert(
					template(
						[
							"services:",
							"  vpn:",
							"    image: qmcgaw/gluetun",
							"    cap_add: [NET_ADMIN]",
							`    ports: ${ports}`,
							"  firefox:",
							"    image: lscr.io/linuxserver/firefox",
							"    network_mode: service:vpn",
						].join("\n"),
						`# port: ${web}`,
					),
				);
				expect(app.desktop).toBe(true);
				expect(published(app, "vpn")).toEqual(["8888:8888"]);
			},
		);

		test("the sidecar of a desktop that is not the web service is covered in the other direction too", () => {
			const app = convert(
				template(
					[
						"services:",
						"  proxy:",
						"    image: nginx",
						"    ports: ['80:80', '81:81']",
						"  vpn:",
						"    image: qmcgaw/gluetun",
						"    ports: ['3001:3001']",
						"  firefox:",
						"    image: lscr.io/linuxserver/firefox",
						"    network_mode: container:vpn",
						"    expose: ['3000']",
					].join("\n"),
					"# port: 80",
				),
			);
			expect(app.desktop).toBe(true);
			expect(published(app, "vpn")).toBeUndefined();
			expect(published(app, "proxy")).toEqual(["81:81"]);
		});

		test("CUSTOM_PORT written as a variable with a default moves the ports that are closed", () => {
			const app = convert(
				desktop(
					"lscr.io/linuxserver/webtop",
					"['3005:3005', '3006:3006', '9000:9000']",
					"    environment: {CUSTOM_PORT: '${CUSTOM_PORT:-3005}', CUSTOM_HTTPS_PORT: '${HTTPS:-3006}'}\n",
					"# port: 3005",
				),
			);
			expect(app.desktop).toBe(true);
			expect(published(app)).toEqual(["9000:9000"]);
		});

		test("a CUSTOM_PORT neo cannot read makes the desktop manual", () => {
			const app = convert(
				desktop(
					"lscr.io/linuxserver/webtop",
					"['3000:3000']",
					"    environment: {CUSTOM_PORT: '${CUSTOM_PORT}'}\n",
				),
			);
			expect(app.level).toBe("manual");
			expect(app.manualReason).toMatch(/CUSTOM_PORT/);
		});

		test.each([
			"ghcr.io/umami-software/umami:${UMAMI_VERSION:-latest}",
			"gitea/gitea:${GITEA_VERSION:-1.22}",
			"louislam/uptime-kuma:${VERSION:-1}@sha256:abc",
		])(
			"a variable tag (%s) is no unknown image: no desktop mark, no port dropped",
			(image) => {
				const app = convert(desktop(image, "['3000:3000', '3001:3001']"));
				expect(app.desktop).toBeUndefined();
				expect(published(app)).toEqual(["3001:3001"]);
			},
		);

		test("a sidecar that publishes the desktop's port loses it too", () => {
			const app = convert(
				template(
					[
						"services:",
						"  web:",
						"    image: lscr.io/linuxserver/firefox",
						"    network_mode: service:vpn",
						"    expose: ['3000']",
						"  vpn:",
						"    image: qmcgaw/gluetun",
						"    ports: ['3000:3000', '3001:3001', '8888:8888']",
					].join("\n"),
					"# port: 3000",
				),
			);
			expect(app.desktop).toBe(true);
			expect(published(app, "vpn")).toEqual(["8888:8888"]);
		});

		test("a service that is not the web service but listens on 3001 is a desktop", () => {
			const app = convert(
				template(
					[
						"services:",
						"  proxy:",
						"    image: nginx",
						"    ports: ['80:80']",
						"  desk:",
						"    image: lscr.io/linuxserver/firefox",
						"    ports: ['3000:3000', '3001:3001']",
					].join("\n"),
					"# port: 80",
				),
			);
			expect(app.desktop).toBe(true);
			expect(published(app, "desk")).toBeUndefined();
			expect(published(app, "proxy")).toBeUndefined();
		});

		test("the ports CUSTOM_PORT moves a desktop to are not published either", () => {
			const app = convert(
				desktop(
					"lscr.io/linuxserver/webtop",
					"['8080:8080', '8181:8181', '9000:9000']",
					"    environment: {CUSTOM_PORT: '8080', CUSTOM_HTTPS_PORT: '8181'}\n",
					"# port: 8080",
				),
			);
			expect(app.desktop).toBe(true);
			expect(published(app)).toEqual(["9000:9000"]);
		});

		test("a desktop on the host's network is manual", () => {
			const app = convert(
				desktop(
					"lscr.io/linuxserver/firefox",
					"[]",
					"    network_mode: host\n",
				),
			);
			expect(app).toMatchObject({ level: "manual", desktop: true });
			expect(app.manualReason).toMatch(/host's network/);
		});

		test("an image that is not LinuxServer's, or a LinuxServer app that is no desktop, keeps its ports", () => {
			const other = convert(
				desktop("acme/firefox", "['3000:3000', '3001:3001']"),
			);
			expect(other.desktop).toBeUndefined();
			expect(published(other)).toEqual(["3001:3001"]);
			const sonarr = convert(
				desktop(
					"lscr.io/linuxserver/sonarr",
					"['8989:8989', '9898:9898']",
					"",
					"# port: 8989",
				),
			);
			expect(sonarr.desktop).toBeUndefined();
			expect(published(sonarr)).toEqual(["9898:9898"]);
		});
	});

	test("keeps the documentation address (http or https) and the template's file name", () => {
		const app = convert(
			template(ONE, "# documentation: https://github.com/o/r/tree/main/docs"),
			"demo-app.yml",
		);
		expect(app.documentation).toBe("https://github.com/o/r/tree/main/docs");
		expect(app.templateFile).toBe("demo-app.yml");
	});

	test("repoHints: image labels first, then the repositories its comments link to; header lines and values are not read", () => {
		const text = [
			"# documentation: https://github.com/header/line",
			"# slogan: See https://github.com/slogan/line",
			"# port: 80",
			"",
			"# See https://github.com/pi-hole/docker-pi-hole#note-on-capabilities",
			"services:",
			"  web:",
			"    image: nginx",
			"    labels:",
			"      org.opencontainers.image.source: https://github.com/label/map.git",
			"      other.label: https://github.com/not/used",
			"    environment:",
			"      - URL=https://github.com/value/not-read",
			"  db:",
			"    image: postgres",
			"    labels:",
			"      - org.opencontainers.image.url=https://github.com/label/list",
			"    # https://github.com/label/map and https://github.com/second/comment",
		].join("\n");
		expect(convert(text).repoHints).toEqual([
			"https://github.com/label/map",
			"https://github.com/label/list",
			"https://github.com/pi-hole/docker-pi-hole",
		]);
		expect(convert(template(ONE)).repoHints).toEqual([]);
	});

	test.each([
		"javascript:alert(1)",
		"data:text/html,<script>1</script>",
		"file:///etc/passwd",
		"not a url",
		`https://example.org/${"a".repeat(300)}`,
	])("keeps no documentation address for %s", (documentation) => {
		expect(
			convert(template(ONE, `# documentation: ${documentation}`)).documentation,
		).toBeNull();
		expect(convert(template(ONE)).documentation).toBeNull();
	});

	test.each([
		"https://evil.example/x.svg",
		"svgs/../../etc/passwd",
		"svgs/x.webp",
		"../x.svg",
	])("keeps no icon for %s", (logo) => {
		expect(convert(template(ONE, `# logo: ${logo}`)).icon).toBeNull();
	});
});

describe("convertCoolify compose", () => {
	test("deletes the keys only Coolify reads", () => {
		const app = convert(
			template(`services:
  web:
    image: nginx
    exclude_from_hc: true
    volumes:
      - type: volume
        source: data
        target: /data
        is_directory: true
        isDirectory: true
`),
		);
		expect(app.compose).not.toContain("exclude_from_hc");
		expect(app.compose).not.toMatch(/is_?[dD]irectory/);
		expect(service(app).volumes).toEqual([
			{ type: "volume", source: "data", target: "/data" },
		]);
	});

	test("turns a file with content into a compose config and keeps it literal", () => {
		const app = convert(
			template(`services:
  web:
    image: nginx
    volumes:
      - type: bind
        source: ./nginx/default.conf
        target: /etc/nginx/conf.d/default.conf
        read_only: true
        content: |
          server { set $$host $host; }
      - type: bind
        source: ./entry.sh
        target: /entry.sh
        mode: '0755'
        content: "#!/bin/sh"
`),
		);
		const compose = composeOf(app);
		const mounts = service(app).configs as {
			source: string;
			target: string;
			mode?: string;
		}[];
		expect(mounts.map((m) => m.target)).toEqual([
			"/etc/nginx/conf.d/default.conf",
			"/entry.sh",
		]);
		expect(mounts[1]?.mode).toBe("0755");
		// `$` is doubled: Compose interpolates the content of a config, the file must arrive as written
		expect(compose.configs?.[mounts[0]?.source ?? ""]?.content).toBe(
			"server { set $$$$host $$host; }\n",
		);
		expect(service(app).volumes).toBeUndefined();
		expect(app.folders).toEqual([]);
		expect(app.level).toBe("basic");
	});

	test("declares every named volume", () => {
		const app = convert(
			template(`services:
  web:
    image: nginx
    volumes:
      - data:/data
      - type: volume
        source: cache
        target: /cache
      - /var/run/docker.sock:/var/run/docker.sock
  db:
    image: postgres
    volumes:
      - 'db-data:/var/lib/postgresql/data:rw'
volumes:
  data:
    driver: local
`),
		);
		expect(composeOf(app).volumes).toEqual({
			data: { driver: "local" },
			cache: {},
			"db-data": {},
		});
	});

	test("reads `name/` as the volume `name`", () => {
		const app = convert(
			template(
				"services:\n  web:\n    image: a\n    volumes:\n      - memos/:/var/opt\n",
			),
		);
		expect(service(app).volumes).toEqual(["memos:/var/opt"]);
		expect(composeOf(app).volumes).toEqual({ memos: {} });
	});

	test("is manual when a volume's name is a variable without a default", () => {
		expect(
			convert(
				template(
					"services:\n  web:\n    image: a\n    volumes:\n      - '${COOLIFY_VOLUME_APP}:/data'\n",
				),
			).level,
		).toBe("manual");
		expect(
			convert(
				template(
					"services:\n  web:\n    image: a\n    volumes:\n      - '${DATA:-/data/x}:/data'\n",
				),
			).level,
		).toBe("basic");
	});

	test("removes the published ports of the web port and keeps others", () => {
		const app = convert(
			template(
				`services:
  web:
    image: gitea
    ports:
      - '8080:3000'
      - '22222:22'
      - '3000:3000/udp'
      - target: 3000
        published: 80
    expose:
      - '9100'
  other:
    image: x
    ports:
      - '3000:3000'
`,
				"# port: 3000",
			),
		);
		expect(service(app).ports).toEqual(["22222:22", "3000:3000/udp"]);
		expect(service(app, "other").ports).toEqual(["3000:3000"]);
		expect(app.services).toEqual([
			{ name: "web", image: "gitea", ports: [22, 3000, 9100] },
			{ name: "other", image: "x", ports: [3000] },
		]);
	});

	test("drops the ports key when only the web port was published", () => {
		const app = convert(
			template("services:\n  web:\n    image: a\n    ports: ['80:80']\n"),
		);
		expect(service(app).ports).toBeUndefined();
	});

	test("takes the web service from the service's address declaration", () => {
		const app = convert(
			template(
				`services:
  db:
    image: postgres
  dashboard:
    image: ui
    environment:
      - SERVICE_URL_DASH_3000
      - OTHER=1
`,
				"# port: 3000",
			),
		);
		expect(app.web).toEqual({ service: "dashboard", port: 3000 });
		expect(service(app, "dashboard").environment).toEqual(["OTHER=1"]);
	});

	test("takes the port from a FQDN declaration when the header has none", () => {
		const app = convert(
			"services:\n  db:\n    image: a\n  api:\n    image: b\n    environment:\n      SERVICE_FQDN_API_3000:\n      A: b\n",
		);
		expect(app.web).toEqual({ service: "api", port: 3000 });
		expect(service(app, "api").environment).toEqual({ A: "b" });
	});

	test("takes the declaration's port when no declaration has the header's", () => {
		const app = convert(
			template(
				"services:\n  web:\n    image: a\n    environment:\n      - SERVICE_URL_CAP_3000\n",
				"# port: 5679",
			),
		);
		expect(app.web).toEqual({ service: "web", port: 3000 });
	});

	test("has no web service without a port anywhere", () => {
		expect(convert("services:\n  web:\n    image: a\n").web).toBeNull();
	});

	test("lists one folder for each persistent mount, user data apart", () => {
		const app = convert(
			template(`services:
  web:
    image: a
    volumes:
      - demo-photos:/srv/pictures
      - demo-data:/data
      - web-files:/var/www/uploads
      - /etc/localtime:/etc/localtime:ro
`),
		);
		expect(app.folders).toEqual([
			{
				id: "web:/srv/pictures",
				label: "Demo photos",
				service: "web",
				target: "/srv/pictures",
				volume: "demo-photos",
				kind: "user",
			},
			{
				id: "web:/data",
				label: "Demo data",
				service: "web",
				target: "/data",
				volume: "demo-data",
				kind: "app",
			},
			{
				id: "web:/var/www/uploads",
				label: "Web files",
				service: "web",
				target: "/var/www/uploads",
				volume: "web-files",
				kind: "user",
			},
		]);
	});
});

describe("convertCoolify levels and permissions", () => {
	test.each([
		["build", "services:\n  web:\n    build: .\n"],
		["env_file", "services:\n  web:\n    image: a\n    env_file: .env\n"],
		[
			"extends",
			"services:\n  web:\n    image: a\n    extends:\n      service: x\n",
		],
		["include", "include:\n  - other.yml\nservices:\n  web:\n    image: a\n"],
		[
			"a folder outside the compose file's own",
			"services:\n  web:\n    image: a\n    volumes:\n      - ../data:/data\n",
		],
		[
			"a folder of the home directory",
			"services:\n  web:\n    image: a\n    volumes:\n      - ~/data:/data\n",
		],
		[
			"the whole folder of the compose file",
			"services:\n  web:\n    image: a\n    volumes:\n      - .:/app\n",
		],
		[
			"a file the template does not ship",
			"services:\n  web:\n    image: a\n    volumes:\n      - ./config.toml:/etc/a/config.toml\n",
		],
		[
			"a file the template does not ship, long form",
			"services:\n  web:\n    image: a\n    volumes:\n      - type: bind\n        source: ./init\n        target: /init\n        is_directory: false\n",
		],
		[
			"a database in a file next to the compose file",
			'services:\n  web:\n    image: a\n    volumes:\n      - type: bind\n        source: ./app.db\n        target: /app.db\n        content: ""\n',
		],
		[
			"folders inside one another",
			"services:\n  web:\n    image: a\n    volumes:\n      - ./data:/data\n      - ./data/cache:/cache\n",
		],
		[
			"a relative folder named by a variable",
			"services:\n  web:\n    image: a\n    volumes:\n      - './${NAME}:/data'\n",
		],
		[
			"a file next to the compose file",
			"configs:\n  c:\n    file: ./c.conf\nservices:\n  web:\n    image: a\n",
		],
		[
			"an unknown SERVICE variable",
			"services:\n  web:\n    image: a\n    environment:\n      - KEY=${SERVICE_SUPABASEANON_KEY}\n",
		],
		[
			"an unknown bare SERVICE variable",
			"services:\n  web:\n    image: a\n    environment:\n      - SERVICE_SUPABASEANON_KEY\n",
		],
	])("is manual with %s", (_what, body) => {
		const app = convert(template(body));
		expect(app.level).toBe("manual");
		expect(app.manualReason).toEqual(expect.any(String));
	});

	test("does not take an app's own SERVICE_ name or a container variable for a magic one", () => {
		const app = convert(
			template(`services:
  web:
    image: a
    environment:
      - 'SERVICE_ROLE_NAME=admin'
      - 'P=\${SERVICE_PASSWORD_64_KEY}'
    command: 'echo $$SERVICE_SOMETHING_ELSE'
`),
		);
		expect(app.level).toBe("basic");
	});

	test("rewrites a bare SERVICE value so that it is read from the stack's variables", () => {
		const app = convert(
			template(
				"services:\n  web:\n    image: a\n    environment:\n      - SERVICE_PASSWORD_ADMIN\n",
			),
		);
		expect(service(app).environment).toEqual([
			"SERVICE_PASSWORD_ADMIN=${SERVICE_PASSWORD_ADMIN}",
		]);
	});

	test.each([
		["privileged", "    privileged: true\n"],
		[
			"the Docker socket",
			"    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock:ro\n",
		],
		["host networking", "    network_mode: host\n"],
		["devices", "    devices:\n      - /dev/dri:/dev/dri\n"],
		["capabilities", "    cap_add:\n      - NET_ADMIN\n"],
	])("flags %s as extra permissions", (_what, extra) => {
		const app = convert(template(`services:\n  web:\n    image: a\n${extra}`));
		expect(app.extraPermissions).toBe(true);
		expect(app.level).toBe("basic");
	});
});

describe("convertCoolify refuses", () => {
	const skip = (text: string, file = "a.yaml") => {
		const result = convertCoolify({ file, text });
		return "skip" in result ? result.skip : null;
	};

	test("a file over 256 KiB", () => {
		expect(skip(template(`${ONE}# ${"x".repeat(262_144)}\n`))).toMatch(/large/);
	});

	test("invalid YAML, a duplicate key and a file without services", () => {
		expect(skip("services: [a\n")).toMatch(/YAML/);
		expect(skip("services:\n  a:\n    image: x\n  a:\n    image: y\n")).toMatch(
			/YAML/,
		);
		expect(skip("volumes: {}\n")).toMatch(/no services/);
		expect(skip("services: {}\n")).toMatch(/no services/);
		expect(skip("services:\n  web: 3\n")).toEqual(expect.any(String));
		expect(skip("")).toEqual(expect.any(String));
	});

	test("an alias bomb", () => {
		const bomb = [
			"a: &a [x, x, x, x, x, x, x, x, x]",
			"b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]",
			"c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]",
			"d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]",
			"e: &e [*d, *d, *d, *d, *d, *d, *d, *d, *d]",
			"services:",
			"  web:",
			"    image: a",
			"    environment: *e",
		].join("\n");
		expect(skip(bomb)).toEqual(expect.any(String));
	});

	test("an anchor that contains itself", () => {
		expect(
			skip("x-a: &a\n  self: *a\nservices:\n  web:\n    image: a\n"),
		).toEqual(expect.any(String));
	});

	test("a __proto__ service, without polluting anything", () => {
		expect(
			skip("services:\n  __proto__:\n    image: a\n    polluted: true\n"),
		).toMatch(/service name/);
		expect(({} as Record<string, unknown>).image).toBeUndefined();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	test("a __proto__ volume name, without polluting anything", () => {
		const result = convertCoolify({
			file: "a.yaml",
			text: "services:\n  web:\n    image: a\n    volumes:\n      - '__proto__:/data'\n",
		});
		expect("skip" in result).toBe(true);
		expect(({} as Record<string, unknown>).driver).toBeUndefined();
	});

	test("a file name that is no app id", () => {
		expect(skip(ONE, "../x.yaml")).toMatch(/file name/);
		expect(skip(ONE, "Upper.yaml")).toMatch(/file name/);
	});
});

describe("isKnownKind", () => {
	test("knows the kinds neod can fill", () => {
		for (const name of [
			"SERVICE_PASSWORD_ADMIN",
			"SERVICE_PASSWORD_64_X",
			"SERVICE_HEX_32_X",
			"SERVICE_REALBASE64_128_X",
			"SERVICE_URL_APP_3000",
			"SERVICE_FQDN_APP",
		])
			expect(isKnownKind(name), name).toBe(true);
		for (const name of ["SERVICE_SUPABASEANON_KEY", "SERVICE_HEX_X", "OTHER"])
			expect(isKnownKind(name), name).toBe(false);
	});
});

describe("test fixtures", () => {
	const dir = new URL("../test-fixtures/coolify/", import.meta.url);

	test("every fixture converts or is skipped as marked", () => {
		const out = Object.fromEntries(
			readdirSync(dir).map((file) => {
				const result = convertCoolify({
					file,
					text: readFileSync(new URL(file, dir), "utf8"),
				});
				return [
					file,
					"skip" in result
						? "skip"
						: `${result.level}${result.extraPermissions ? " extra" : ""}`,
				];
			}),
		);
		expect(out).toEqual({
			"demo-gallery.yaml": "basic",
			"docker-panel.yaml": "basic extra",
			"old-app.yaml": "basic",
			"signed-keys.yaml": "manual",
			"starter-files.yaml": "manual",
			"web-server.yaml": "basic",
		});
	});
});

describe("convertCoolify secret names", () => {
	const fieldsFor = (names: string[]) =>
		convert(
			template(
				`services:\n  web:\n    image: a\n    environment:\n${names
					.map((n) => `      - ${n}=\${${n}}`)
					.join("\n")}\n`,
			),
		);

	test("a name that holds a secret makes a secret field, and its value is stored as one", () => {
		const names = [
			"DB_PASS",
			"SMTP_PASS",
			"MAILPASS",
			"MAIL_PASSWD",
			"DB_PWD",
			"PASSPHRASE",
			"PRIVATE_PEM",
			"GH_CREDENTIALS",
			"PASSWORD_SALT",
			"BASIC_AUTH",
			"AUTH",
			"APIKEY",
			"API_TOKEN",
			"APP_SECRET",
		];
		const app = fieldsFor(names);
		expect(app.fields.map((f) => [f.key, f.type])).toEqual(
			names.map((n) => [n, "secret"]),
		);
		const { env } = renderApp(
			app,
			{
				values: Object.fromEntries(names.map((n) => [n, "typed"])),
				folders: [],
				address: { primaryUrl: "http://web", primaryHost: "web" },
			},
			(n) => new Uint8Array(n),
		);
		expect(env.map((e) => e.kind)).toEqual(names.map(() => "secret"));
	});

	test("other names stay readable", () => {
		const names = [
			"TITLE",
			"DB_USER",
			"AUTHOR_NAME",
			"OAUTH_CLIENT_ID",
			"HOST",
		];
		expect(fieldsFor(names).fields.map((f) => f.type)).toEqual(
			names.map(() => "text"),
		);
	});
});

describe("convertCoolify folders next to the compose file", () => {
	const mounts = (app: CatalogApp, name = "web") => service(app, name).volumes;

	test("app data becomes a named volume, shared by the services that share the folder", () => {
		const app = convert(
			template(`services:
  web:
    image: a
    volumes:
      - ./data:/data
      - ./custom-templates/:/templates
  worker:
    image: a
    volumes:
      - "./data:/srv/data"
`),
		);
		expect(app.level).toBe("basic");
		expect(mounts(app)).toEqual([
			"demo-app-data:/data",
			"demo-app-custom-templates:/templates",
		]);
		expect(mounts(app, "worker")).toEqual(["demo-app-data:/srv/data"]);
		expect(Object.keys(composeOf(app).volumes ?? {}).sort()).toEqual([
			"demo-app-custom-templates",
			"demo-app-data",
		]);
		expect(app.folders.map((f) => [f.id, f.kind])).toEqual([
			["web:/data", "app"],
			["web:/templates", "app"],
			["worker:/srv/data", "app"],
		]);
	});

	test("the owner's files are folders the wizard offers, read only where the template says so", () => {
		const app = convert(
			template(`services:
  web:
    image: a
    volumes:
      - "./music:/music:ro"
      - type: bind
        source: ./consume
        target: /usr/src/consume
        is_directory: true
      - type: bind
        source: ./export
        target: /out
        read_only: true
        isDirectory: true
`),
		);
		expect(app.folders.map((f) => [f.label, f.kind])).toEqual([
			["Demo app music", "user"],
			["Demo app consume", "user"],
			["Demo app export", "user"],
		]);
		expect(mounts(app)).toEqual([
			"demo-app-music:/music:ro",
			{
				type: "volume",
				source: "demo-app-consume",
				target: "/usr/src/consume",
			},
			{
				type: "volume",
				source: "demo-app-export",
				target: "/out",
				read_only: true,
			},
		]);
		// a chosen folder replaces the volume, and keeps "read only"
		const rendered = renderApp(
			app,
			{
				values: {},
				folders: [{ id: "web:/music", path: "/srv/data/music" }],
				address: { primaryUrl: "http://web", primaryHost: "web" },
			},
			(n) => new Uint8Array(n),
		);
		expect(rendered.compose).toContain("source: /srv/data/music");
		expect(rendered.compose).toContain("read_only: true");
	});

	test("does not take over a volume the template has under that name", () => {
		const app = convert(
			template(`services:
  web:
    image: a
    volumes:
      - demo-app-data:/var/lib/a
      - ./data:/data
`),
		);
		expect(mounts(app)).toEqual([
			"demo-app-data:/var/lib/a",
			"demo-app-data-2:/data",
		]);
	});

	test("a shipped file inside such a folder stays a file of the compose file", () => {
		const app = convert(
			template(`services:
  web:
    image: a
    volumes:
      - ./config:/app/config
      - type: bind
        source: ./config/app.yml
        target: /app/config/app.yml
        content: "a: 1"
`),
		);
		expect(app.level).toBe("basic");
		expect(mounts(app)).toEqual(["demo-app-config:/app/config"]);
		expect(service(app).configs).toEqual([
			{ source: "web-app-yml-1", target: "/app/config/app.yml" },
		]);
	});
});

describe("convertCoolify values neod cannot make", () => {
	const app = convert(
		template(`services:
  web:
    image: a
    environment:
      - KEY=\${SERVICE_OPENAI_API_KEY}
      - ORG=$SERVICE_ORG_INFLUXDB
      - HOOK=\${SERVICE_WEBHOOK_URL_SLACK}
      - DB=\${SERVICE_DB_NAME:-ente_db}
      - EXTRA=\${SERVICE_DISABLE_SIGNUPS:-}
      - SERVICE_BUCKET_INFLUXDB
`),
	);

	test("are settings the owner fills in: required without a default, secret where the name says so", () => {
		expect(app.level).toBe("basic");
		expect(
			app.fields.map((f) => [f.label, f.type, f.required, f.default]),
		).toEqual([
			["Openai api key", "secret", true, null],
			["Org influxdb", "text", true, null],
			["Webhook url slack", "secret", true, null],
			["Db name", "text", false, "ente_db"],
			["Disable signups", "text", false, null],
			["Bucket influxdb", "text", true, null],
		]);
	});

	test("are asked for before anything is installed", () => {
		const render = (
			values: Record<string, string>,
			confirmedEmpty: string[] = [],
		) =>
			renderApp(
				app,
				{
					values,
					confirmedEmpty,
					folders: [],
					address: { primaryUrl: "http://web", primaryHost: "web" },
				},
				(n) => new Uint8Array(n),
			);
		expect(() => render({})).toThrow("Openai api key is needed");
		const { env } = render(
			{
				SERVICE_OPENAI_API_KEY: "sk-1",
				SERVICE_ORG_INFLUXDB: "home",
				SERVICE_WEBHOOK_URL_SLACK: "https://hooks.example/x",
				SERVICE_BUCKET_INFLUXDB: "b",
			},
			["SERVICE_DISABLE_SIGNUPS"],
		);
		expect(env.map((e) => [e.key, e.kind])).toEqual([
			["SERVICE_OPENAI_API_KEY", "secret"],
			["SERVICE_ORG_INFLUXDB", "plain"],
			["SERVICE_WEBHOOK_URL_SLACK", "secret"],
			["SERVICE_BUCKET_INFLUXDB", "plain"],
		]);
	});

	test.each([
		["a signed key", "${SERVICE_SUPABASEANON_KEY}"],
		["a signed service key", "${SERVICE_SUPABASESERVICE_KEY}"],
		["a name Coolify fills in", "${SERVICE_NAME_DB}"],
		["an address without its name", "${SERVICE_URL}"],
	])("stay manual for %s", (_what, value) => {
		const other = convert(
			template(
				`services:\n  web:\n    image: a\n    environment:\n      - 'X=${value}'\n`,
			),
		);
		expect(other.level).toBe("manual");
	});
});

describe("convertCoolify volumes written as name/folder", () => {
	const mounts = (...volumes: string[]) =>
		template(
			`services:\n  web:\n    image: a\n    volumes:\n${volumes
				.map((v) => `      - ${v}`)
				.join("\n")}\n`,
		);

	test("each folder becomes a volume of its own", () => {
		const app = convert(
			mounts("data/config:/config:z", "data/media/files:/files"),
		);
		expect(service(app).volumes).toEqual([
			"data-config:/config:z",
			"data-media-files:/files",
		]);
		expect(Object.keys(composeOf(app).volumes ?? {})).toEqual([
			"data-config",
			"data-media-files",
		]);
		expect(app.level).toBe("basic");
	});

	test.each([
		["a folder inside another", ["data:/all", "data/config:/config"]],
		["two that would get one name", ["data/config:/a", "data-config:/b"]],
		["a step up", ["data/../../etc:/a"]],
		["an empty part", ["data//config:/a"]],
	])("is skipped with %s", (_, volumes) => {
		const result = convertCoolify({ file: "a.yaml", text: mounts(...volumes) });
		expect(result).toHaveProperty("skip");
	});
});

describe("convertCoolify placeholders and empty defaults", () => {
	const env = (...lines: string[]) =>
		convert(
			template(
				`services:\n  web:\n    image: nginx\n    environment:\n${lines.map((l) => `      - '${l}'`).join("\n")}\n`,
			),
		);
	const field = (app: CatalogApp, key: string) =>
		app.fields.find((f) => f.key === key);

	test("a default that is a placeholder is dropped: the variable is a required secret, and the text is nowhere", () => {
		const app = env("TOKEN=${TOKEN:-YOUR_RD_API_TOKEN_HERE}");
		expect(field(app, "TOKEN")).toMatchObject({
			type: "secret",
			required: true,
			default: null,
		});
		expect(JSON.stringify(app)).not.toContain("YOUR_RD_API_TOKEN_HERE");
	});

	test("a placeholder that is not a secret is a required text", () => {
		const app = env("SITE=${SITE:-<your site>}", "OTHER=${OTHER-changeme}");
		expect(field(app, "SITE")).toMatchObject({
			type: "text",
			required: true,
			default: null,
		});
		expect(field(app, "OTHER")).toMatchObject({
			required: true,
			default: null,
		});
		expect(JSON.stringify(app)).not.toMatch(/your site|changeme/);
	});

	test("a placeholder inside a longer text is dropped, a real default beside it stays", () => {
		const app = env("A=x-${A:-changeme}-${B:-real}");
		expect(field(app, "A")).toMatchObject({ required: true, default: null });
		expect(field(app, "B")).toMatchObject({ required: false, default: "real" });
		expect(app.compose).toContain("${B:-real}");
	});

	test("a literal placeholder value is the variable itself, needed", () => {
		const app = env("API_KEY=<insert key>", "NAME=changeme");
		expect(field(app, "API_KEY")).toMatchObject({
			type: "secret",
			required: true,
			default: null,
		});
		expect(field(app, "NAME")).toMatchObject({ required: true });
		expect(JSON.stringify(app)).not.toMatch(/insert key|changeme/);
	});

	test.each([["FOO="], ["FOO=${FOO:-}"], ["FOO=${FOO-}"]])(
		"%s is an empty default the owner has to confirm",
		(line) => {
			const app = env(line);
			expect(field(app, "FOO")).toMatchObject({
				required: false,
				default: null,
				emptyNeedsConfirm: true,
			});
		},
	);

	describe("a placeholder default outside the services", () => {
		const outside = (head: string, extra = "") =>
			convert(template(`${head}services:\n  web:\n    image: nginx\n${extra}`));
		test.each([
			[
				"volumes",
				"volumes:\n  data:\n    labels:\n      note: ${NOTE:-changeme}\n",
				"NOTE",
				"changeme",
			],
			[
				"networks",
				"networks:\n  n:\n    name: ${NETNAME:-YOUR_NAME_HERE}\n",
				"NETNAME",
				"YOUR_NAME_HERE",
			],
			[
				"an x- anchor",
				"x-env: &env\n  TOKEN: ${TOKEN:-YOUR_X_TOKEN_HERE}\n",
				"TOKEN",
				"YOUR_X_TOKEN_HERE",
			],
		])(
			"in %s is asked for, and the text is nowhere",
			(_where, head, key, text) => {
				const app = outside(head);
				expect(field(app, key)).toMatchObject({
					required: true,
					default: null,
				});
				expect(JSON.stringify(app)).not.toContain(text);
			},
		);

		test("the content of a config is left as it is", () => {
			const app = outside(
				"configs:\n  c:\n    content: |\n      x=$${Y:-changeme}\n",
			);
			expect(app.compose).toContain("changeme");
		});
	});

	test("an empty value in a map is the same", () => {
		const app = convert(
			template(
				'services:\n  web:\n    image: nginx\n    environment:\n      FOO: ""\n',
			),
		);
		expect(field(app, "FOO")).toMatchObject({ emptyNeedsConfirm: true });
	});

	test("a real default, no default and a required variable are not confirmed", () => {
		const app = env("A=${A:-1}", "B=${B}", "C=${C:?needed}", "D=real");
		for (const key of ["A", "B", "C"])
			expect(field(app, key)?.emptyNeedsConfirm).toBeUndefined();
		expect(field(app, "D")).toBeUndefined();
	});

	test("an empty value in one place and a default in another is the default", () => {
		const app = env("A=${A:-}", "B=${A:-5}");
		expect(field(app, "A")).toMatchObject({ default: "5" });
		expect(field(app, "A")?.emptyNeedsConfirm).toBeUndefined();
	});

	test("the placeholder stays out of what is installed", () => {
		const app = env("TOKEN=${TOKEN:-YOUR_RD_API_TOKEN_HERE}");
		const out = renderApp(
			app,
			{
				values: { TOKEN: "abc" },
				folders: [],
				address: { primaryUrl: "http://web", primaryHost: "web" },
			},
			(n) => new Uint8Array(n),
		);
		expect(out.compose).not.toContain("YOUR_RD_API_TOKEN_HERE");
		expect(JSON.stringify(out.env)).not.toContain("YOUR_RD_API_TOKEN_HERE");
	});
});
