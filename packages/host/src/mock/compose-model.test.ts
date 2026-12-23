import { describe, expect, test } from "vitest";
import {
	buildModel,
	interpolate,
	parseComposeText,
	parseDotenv,
} from "./compose-model.js";

const model = (
	files: string[],
	envFiles: string[] = [],
	interpolateOn = true,
) =>
	buildModel({
		name: "p",
		directory: "/srv/stacks/p",
		files: files.map((text, i) => ({ name: `f${i}.yaml`, text })),
		envFiles,
		interpolate: interpolateOn,
	});

describe("interpolate", () => {
	const warnings: string[] = [];
	test("defaults, required and escapes", () => {
		expect(interpolate("${A:-x}", {}, warnings)).toBe("x");
		expect(interpolate("${A:-x}", { A: "" }, warnings)).toBe("x");
		expect(interpolate("${A-x}", { A: "" }, warnings)).toBe("");
		expect(interpolate("$$A", { A: "1" }, warnings)).toBe("$A");
		expect(interpolate("$A-${B}", { A: "1", B: "2" }, warnings)).toBe("1-2");
		expect(() => interpolate("${C:?need C}", {}, warnings)).toThrow(/need C/);
	});
	test("an unset variable becomes empty with one warning", () => {
		const w: string[] = [];
		expect(interpolate("a${Z}b${Z}", {}, w)).toBe("ab");
		expect(w).toEqual([
			'The "Z" variable is not set. Defaulting to a blank string.',
		]);
	});
});

describe("parseDotenv", () => {
	test("keys, quotes, comments", () => {
		expect(
			parseDotenv("A=1\n# c\nexport B='two words'\nC=\"x\\ny\"\nD=v # tail\n"),
		).toEqual({
			A: "1",
			B: "two words",
			C: "x\ny",
			D: "v",
		});
	});
});

describe("parseComposeText", () => {
	test("a syntax error is INVALID with the file and line", () => {
		expect(() =>
			parseComposeText("services:\n  a: [x\n", "compose.yaml"),
		).toThrow(/yaml: compose.yaml: line \d/);
	});
});

describe("buildModel", () => {
	test("a service needs an image or a build", () => {
		expect(() => model(["services:\n  web: {}\n"])).toThrow(
			/neither an image nor a build/,
		);
	});
	test("normalises short syntax", () => {
		const { model: m } = model([
			`services:
  web:
    image: busybox
    environment: ["A=1", "B"]
    ports: ["127.0.0.1:8080:80/udp", "9000"]
    volumes: ["./data:/d:ro", "named:/n"]
    env_file: .env
`,
		]);
		const web = m.services.web as Record<string, unknown>;
		expect(web.environment).toEqual({ A: "1", B: null });
		expect(web.ports).toEqual([
			{
				mode: "ingress",
				protocol: "udp",
				target: 80,
				host_ip: "127.0.0.1",
				published: "8080",
			},
			{ mode: "ingress", protocol: "tcp", target: 9000 },
		]);
		expect(web.volumes).toEqual([
			{
				type: "bind",
				source: "/srv/stacks/p/data",
				target: "/d",
				bind: { create_host_path: true },
				read_only: true,
			},
			{ type: "volume", source: "named", target: "/n", volume: {} },
		]);
		expect(web.env_file).toEqual([
			{ path: "/srv/stacks/p/.env", required: true },
		]);
	});
	test("interpolate false keeps the variable, true resolves it from the env files", () => {
		const text = "services:\n  web:\n    image: ${IMG:-busybox}\n";
		expect(model([text], [], false).model.services.web?.image).toBe(
			"${IMG:-busybox}",
		);
		expect(model([text], ["IMG=alpine\n"]).model.services.web?.image).toBe(
			"alpine",
		);
	});
	test("!reset empties and !override replaces, also in a service only the override adds", () => {
		const base =
			"services:\n  web:\n    image: b\n    ports: ['1:1']\n    volumes: ['a:/a']\n";
		const over =
			"services:\n  web:\n    ports: !reset []\n    volumes: !override ['z:/z']\n  extra:\n    image: c\n    ports: !reset []\n";
		const { model: m } = model([base, over]);
		expect((m.services.web as Record<string, unknown>).ports).toEqual([]);
		expect(
			(m.services.web as { volumes: { target: string }[] }).volumes.map(
				(v) => v.target,
			),
		).toEqual(["/z"]);
		expect((m.services.extra as Record<string, unknown>).ports).toEqual([]);
	});
	test("anchors and merge keys work", () => {
		const { model: m } = model([
			"x-base: &b\n  restart: always\nservices:\n  web:\n    <<: *b\n    image: i\n",
		]);
		expect((m.services.web as Record<string, unknown>).restart).toBe("always");
	});
	test("keys come sorted, as `docker compose config` prints the project and its maps", () => {
		const { model: m } = model([
			"volumes:\n  v: {}\nservices:\n  web:\n    ports: ['80']\n    image: i\n  db:\n    image: d\nnetworks:\n  n: {}\n",
		]);
		expect(Object.keys(m)).toEqual(["name", "networks", "services", "volumes"]);
		expect(Object.keys(m.services)).toEqual(["db", "web"]);
		expect(Object.keys(m.services.web ?? {})).toEqual(["image", "ports"]);
	});
});
