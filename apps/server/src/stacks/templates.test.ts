import type { ComposeModel } from "@neo/host";
import { STACK_TEMPLATES, StackName } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { riskFlags } from "./risk.js";

type Obj = Record<string, unknown>;

/** The model Compose would print for a template with no files around it: short volume syntax written out as `config` does. */
function modelOf(text: string): ComposeModel {
	const raw = parse(text) as { services: Record<string, Obj>; volumes?: Obj };
	const services = Object.fromEntries(
		Object.entries(raw.services).map(([name, service]) => [
			name,
			{
				...service,
				volumes: ((service.volumes as string[] | undefined) ?? []).map((v) => {
					const [source, target] = v.split(":");
					return { type: "volume", source, target };
				}),
			},
		]),
	);
	return {
		name: "template",
		services,
		volumes: raw.volumes ?? {},
	} as unknown as ComposeModel;
}

describe("the wizard's compose templates", () => {
	test.each(STACK_TEMPLATES.map((t) => [t.id, t] as const))(
		"%s: valid YAML, a pinned image, named volumes only, no privileges, no published port, and the risk check finds nothing",
		(_id, template) => {
			const doc = parse(template.compose) as {
				services: Record<string, Obj>;
				volumes?: Record<string, unknown>;
			};
			const services = Object.entries(doc.services);
			expect(services.length).toBeGreaterThan(0);
			for (const [name, service] of services) {
				// a pinned version tag: `name:tag`, no digest, no `latest`, no bare name
				expect(service.image, name).toMatch(/^[a-z0-9./_-]+:[A-Za-z0-9._-]+$/);
				expect(String(service.image).split(":").pop()).not.toBe("latest");
				// no way to the host: only named volumes that the file declares
				for (const entry of (service.volumes as string[] | undefined) ?? []) {
					expect(typeof entry).toBe("string");
					const source = String(entry).split(":")[0] ?? "";
					expect(source, `${name}: ${entry}`).toMatch(/^[a-z][a-z0-9_-]*$/);
					expect(Object.keys(doc.volumes ?? {})).toContain(source);
				}
				for (const key of [
					"privileged",
					"cap_add",
					"devices",
					"ports",
					"network_mode",
					"pid",
					"ipc",
					"userns_mode",
					"security_opt",
					"sysctls",
					"cgroup_parent",
					"build",
					"env_file",
				])
					expect(service[key], `${name}.${key}`).toBeUndefined();
			}
			expect(
				riskFlags(modelOf(template.compose), "/srv/stacks/template"),
			).toEqual([]);
		},
	);

	test("the check is not vacuous: the same reading of a privileged service with a host path is flagged", () => {
		const flags = riskFlags(
			modelOf(
				"services:\n  x:\n    image: busybox:1.37.0\n    privileged: true\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n",
			),
			"/srv/stacks/template",
		);
		expect(flags.map((f) => f.code)).toContain("privileged");
	});

	test("every pin has a comment that names it, and no template mentions latest", () => {
		for (const t of STACK_TEMPLATES) {
			expect(t.compose, t.id).toMatch(/# pinned: /);
			expect(t.compose.toLowerCase(), t.id).not.toContain("latest");
		}
	});

	test("a variable without a default is declared in the template, with a hint", () => {
		for (const t of STACK_TEMPLATES) {
			const required = [...t.compose.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map(
				(m) => m[1],
			);
			expect(t.variables.map((v) => v.name).sort(), t.id).toEqual(
				required.sort(),
			);
			for (const v of t.variables) expect(v.hint.length).toBeGreaterThan(10);
		}
	});

	test("the suggested stack name is a valid stack name", () => {
		for (const t of STACK_TEMPLATES)
			expect(StackName.safeParse(t.suggestedName).success, t.id).toBe(true);
	});
});
