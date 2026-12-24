import type { ComposeModel } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	bindSourcesToResolve,
	boxRefusalFrom,
	boxRefusalStatus,
	boxRefusalText,
	boxStackRules,
	boxWrittenRules,
} from "./box-rules.js";

// What a stack on another box may use (D8 as the owner answered it): everything box 1 allows that stays in the stack's own folder
// and its own volumes, and the Docker socket. Each refusal stands beside a near miss that is allowed.

const DIR = "/srv/stacks/web";

const model = (service: object, top: object = {}): ComposeModel => ({
	name: "web",
	services: { app: { image: "nginx:1", ...service } },
	...top,
});

const codes = (
	m: ComposeModel,
	o: Parameters<typeof boxStackRules>[2] = {},
): string[] => boxStackRules(m, DIR, o).map((r) => r.code);

const bind = (source: string) => ({
	volumes: [{ type: "bind", source, target: "/x" }],
});

describe("boxStackRules", () => {
	test.each([
		["a build", { build: { context: DIR } }, "build"],
		["a local image", { image: "local/app:1" }, "build"],
		["a bind outside the folder", bind("/etc"), "outside"],
		["a bind of the home folder", bind("/home/user/photos"), "outside"],
		["a bind of a share", bind("/mnt/neo/media"), "outside"],
		["a bind of the folder above", bind("/srv/stacks"), "outside"],
		["a bind of another stack's folder", bind("/srv/stacks/web2"), "outside"],
		["a bind that walks out", bind(`${DIR}/../other`), "outside"],
		["a bind of the socket's folder", bind("/run"), "outside"],
		["a short bind outside", { volumes: ["/etc:/x:ro"] }, "outside"],
		["a short bind that walks out", { volumes: ["../x:/x"] }, "outside"],
		["an env_file in the folder", { env_file: ["x.env"] }, "env-file"],
		["a label_file", { label_file: "x.labels" }, "env-file"],
		["an env_file outside", { env_file: "/etc/shadow" }, "outside"],
		[
			"an env_file as an object",
			{ env_file: [{ path: "../x.env", required: false }] },
			"outside",
		],
	])("%s is refused", (_what, service, code) => {
		expect(codes(model(service))).toEqual([code]);
	});

	test.each([
		["an image from a registry", { image: "registry.example.com/app:1" }],
		["a bind of its own folder", bind(DIR)],
		["a bind below its own folder", bind(`${DIR}/data`)],
		["a short relative bind", { volumes: ["./data:/data"] }],
		["a named volume", { volumes: [{ type: "volume", source: "data" }] }],
		["the Docker socket", bind("/var/run/docker.sock")],
		["the Docker socket under /run", bind("/run/docker.sock")],
		[
			"what root may do, as on this server",
			{
				privileged: true,
				devices: ["/dev/dri:/dev/dri"],
				cap_add: ["SYS_ADMIN"],
				network_mode: "host",
				pid: "host",
				ipc: "host",
				userns_mode: "host",
				security_opt: ["seccomp:unconfined"],
			},
		],
	])("%s is allowed", (_what, service) => {
		expect(
			codes(model(service, { volumes: { data: { name: "web_data" } } })),
		).toEqual([]);
	});

	test.each([
		["driver options", { volumes: { d: { driver_opts: { device: "/" } } } }],
		["another driver", { volumes: { d: { driver: "sshfs" } } }],
		["an external volume", { volumes: { d: { external: true } } }],
		["an external network", { networks: { n: { external: true } } }],
	])("a volume or network with %s is refused", (_what, top) => {
		expect(codes(model({}, top))).toEqual(["volume"]);
	});

	test("a plain local volume and a network of its own are allowed", () => {
		expect(
			codes(
				model(
					{},
					{
						volumes: { d: { driver: "local", driver_opts: {} } },
						networks: { n: { driver: "bridge", external: false } },
					},
				),
			),
		).toEqual([]);
	});

	test.each(["configs", "secrets"])(
		"the file of a %s outside the folder is refused, inside it is not",
		(section) => {
			expect(
				codes(model({}, { [section]: { x: { file: "/etc/shadow" } } })),
			).toEqual(["outside"]);
			expect(
				codes(model({}, { [section]: { x: { file: `${DIR}/x` } } })),
			).toEqual([]);
			expect(
				codes(model({}, { [section]: { x: { environment: "X" } } })),
			).toEqual([]);
		},
	);

	test("what Compose merges away is read in the file as written", () => {
		const text = (body: string) => ({ composeText: body });
		expect(
			codes(
				model({}),
				text("include:\n  - other.yaml\nservices:\n  app:\n    image: a\n"),
			),
		).toEqual(["outside"]);
		expect(
			codes(
				model({}),
				text(
					"services:\n  app:\n    extends:\n      file: base.yaml\n      service: a\n",
				),
			),
		).toEqual(["outside"]);
		expect(
			codes(
				model({}),
				text("services:\n  app:\n    env_file: x.env\n    image: a\n"),
			),
		).toEqual(["env-file"]);
		// through a merge key, which Compose reads too
		expect(
			codes(
				model({}),
				text(
					"x-a: &a\n  env_file: /etc/shadow\nservices:\n  app:\n    <<: *a\n    image: a\n",
				),
			),
		).toEqual(["outside"]);
		expect(
			codes(
				model({}),
				text(
					"services:\n  base:\n    image: a\n  app:\n    extends:\n      service: base\n",
				),
			),
		).toEqual([]);
	});

	test("the sources whose real path the box looks at: every bind but the socket, and the files", () => {
		expect(
			bindSourcesToResolve(
				model(
					{
						volumes: [
							{ type: "bind", source: `${DIR}/data`, target: "/d" },
							{
								type: "bind",
								source: "/var/run/docker.sock",
								target: "/var/run/docker.sock",
							},
							{ type: "volume", source: "v", target: "/v" },
						],
					},
					{ secrets: { s: { file: `${DIR}/s` } } },
				),
				DIR,
			),
		).toEqual([`${DIR}/data`, `${DIR}/s`]);
	});

	test("the texts of the plan's table, with the names of both boxes", () => {
		const names = { box: "box-2", thisName: "neo-host" };
		expect(boxRefusalText({ code: "build", service: "app" }, names)).toBe(
			"Building images on box-2 comes in a later version. Use an image from a registry, or run this stack on neo-host.",
		);
		expect(boxRefusalText({ code: "outside", service: null }, names)).toBe(
			"On box-2, a stack can only use its own folder and Docker volumes. Files, shares and the home folder on box-2 come in a later version.",
		);
		expect(boxRefusalText({ code: "volume", service: null }, names)).toBe(
			"Volumes with driver options and external volumes or networks are not possible on box-2 yet.",
		);
		expect(boxRefusalText({ code: "env-file", service: "app" }, names)).toBe(
			"On box-2, an app cannot read an env_file or a label_file yet: put the variables in the stack's environment.",
		);
	});

	test("the box's short code is read back by this server, and nothing else is taken for one", () => {
		const refusal = { code: "outside" as const, service: "app" };
		expect(boxRefusalFrom(boxRefusalStatus(refusal))).toEqual(refusal);
		expect(
			boxRefusalFrom(boxRefusalStatus({ code: "volume", service: null })),
		).toEqual({ code: "volume", service: null });
		expect(boxRefusalFrom("refused:everything:app")).toBeNull();
		expect(boxRefusalFrom("refused:build:a b\nc")).toBeNull();
		expect(boxRefusalFrom("something else")).toBeNull();
	});
});

// (neod's own reading of the file refuses these with its sentence; reading them here would keep the server busy)
describe("a text neod does not read as YAML is not read for the rules either", () => {
	const include = "include: [a.yaml]\n";

	test("an include in an ordinary text is found", () => {
		expect(boxWrittenRules(DIR, include).map((r) => r.code)).toHaveLength(1);
	});

	test.each([
		["include", "include: {path: /srv/x.yaml}\n"],
		["include", "include: [/srv/x.yaml]\n"],
		["extends", "services: {app: {image: a, extends: {file: /srv/x.yaml}}}\n"],
	])(
		"an %s in a form that neod's own walk refuses is found too",
		(_what, text) => {
			expect(boxWrittenRules(DIR, text).map((r) => r.code)).toEqual([
				"outside",
			]);
		},
	);

	test.each([
		["larger than neod reads", `${include}# ${"x".repeat(512 * 1024)}\n`],
		[
			"one that merges stand for too much in",
			`${include}x-a: &a\n${Array.from({ length: 3000 }, (_, i) => `  k${i}: 1\n`).join("")}x-b:\n${Array.from({ length: 90 }, (_, i) => `  s${i}: {<<: *a}\n`).join("")}`,
		],
	])("%s", (_what, text) => {
		expect(boxWrittenRules(DIR, text)).toEqual([]);
	});
});

describe("a seccomp profile on a second computer", () => {
	test.each([
		"seccomp:profile.json",
		"seccomp=./p.json",
		"seccomp:/etc/p.json",
		"seccomp:{p.json",
		"seccomp=BUILTIN",
		'seccomp={"defaultAction":"SCMP_ACT_ALLOW"}',
	])("%s is refused: the file is not there", (opt) => {
		expect(codes(model({ security_opt: [opt] }))).toEqual(["profile"]);
		expect(
			codes(model({}), {
				composeText: `services:\n  app:\n    security_opt: ['${opt}']\n`,
			}),
		).toEqual(["profile"]);
	});

	test.each([
		"seccomp:unconfined",
		"seccomp=builtin",
		"no-new-privileges:true",
	])("%s names no file", (opt) => {
		expect(codes(model({ security_opt: [opt] }))).toEqual([]);
	});

	test("the box's code for it is read back, with a sentence", () => {
		const refusal = { code: "profile" as const, service: "app" };
		expect(boxRefusalFrom(boxRefusalStatus(refusal))).toEqual(refusal);
		expect(
			boxRefusalText(refusal, { box: "box-2", thisName: "box-1" }),
		).toContain("seccomp profile");
	});
});
