import type { ContainerRecord } from "@neo/host";
import { describe, expect, it } from "vitest";
import { changeVolume, hasOneBind, planStack } from "./immich-stack.js";

const OLD = "/mnt/neo/nas/Pictures/iCloud";
const NEW = "/mnt/neo/private/Pictures/iCloud";

const compose = (volume: string) => `services:
  immich-server:
    image: ghcr.io/immich-app/immich-server:release
    volumes:
      - upload:/usr/src/app/upload
${volume}
volumes:
  upload:
`;

describe("changeVolume", () => {
	it("changes the host side of the one bind of the folder and keeps the rest of the line", () => {
		const text = compose(`      - "${OLD}:/external/icloud:ro"`);
		const change = changeVolume(text, OLD, NEW);
		expect(change?.newLine).toBe(`- "${NEW}:/external/icloud:ro"`);
		expect(change?.oldLine).toBe(`- "${OLD}:/external/icloud:ro"`);
		expect(change?.text).toBe(compose(`      - "${NEW}:/external/icloud:ro"`));
	});

	it("keeps an unquoted line unquoted and a comment where it was", () => {
		const text = compose(`      - ${OLD}:/external/icloud:ro # photos`);
		expect(changeVolume(text, OLD, NEW)?.text).toContain(
			`- ${NEW}:/external/icloud:ro # photos`,
		);
	});

	it("changes the source of a long-syntax bind", () => {
		const text = compose(
			`      - type: bind\n        source: ${OLD}\n        target: /external/icloud\n        read_only: true`,
		);
		const change = changeVolume(text, OLD, NEW);
		expect(change?.text).toContain(`source: ${NEW}\n`);
		expect(change?.text).toContain("target: /external/icloud");
	});

	it("never changes a longer path that only starts like the old one", () => {
		const text = compose(`      - "${OLD}-more:/x"`);
		expect(changeVolume(text, OLD, NEW)).toBeNull();
	});

	it("is not sure with no line or with two: the owner changes it by hand", () => {
		expect(changeVolume(compose(""), OLD, NEW)).toBeNull();
		const two = compose(`      - "${OLD}:/a:ro"\n      - "${OLD}:/b:ro"`);
		expect(changeVolume(two, OLD, NEW)).toBeNull();
	});

	it("leaves a path with a quote, a backslash or a line break to the owner", () => {
		const text = compose(`      - "${OLD}:/external/icloud:ro"`);
		for (const odd of ['/mnt/a"b', "/mnt/a\\b", "/mnt/a\nb"])
			expect(changeVolume(text, OLD, odd)).toBeNull();
	});

	it("quotes a path that YAML would read differently", () => {
		const text = compose(`      - ${OLD}:/external/icloud:ro`);
		expect(changeVolume(text, OLD, "/mnt/neo/x #1/p")?.newLine).toBe(
			`- "/mnt/neo/x #1/p:/external/icloud:ro"`,
		);
	});

	it("knows a file that has the bind once", () => {
		expect(hasOneBind(compose(`      - ${OLD}:/x`), OLD)).toBe(true);
		expect(hasOneBind(compose(""), OLD)).toBe(false);
	});
});

const container = (
	source: string,
	target = "/external/icloud",
): ContainerRecord =>
	({
		name: "immich_server",
		image: "ghcr.io/immich-app/immich-server:release",
		project: "immich",
		service: "immich-server",
		mounts: [{ type: "bind", source, target }],
	}) as unknown as ContainerRecord;

describe("planStack", () => {
	const inline = (text: string) => ({
		name: "immich",
		kind: "inline" as const,
		deployedRev: 3,
		text,
	});

	it("needs no change to the file when the container sees the new folder already (a wider bind)", () => {
		const wide = container("/mnt/neo", "/data");
		const out = planStack({
			container: wide,
			oldHost: OLD,
			newHost: NEW,
			stack: null,
		});
		expect(out.auto).toBeNull();
		expect(out.change).toMatchObject({
			mode: "none",
			newImportPath: "/data/private/Pictures/iCloud",
		});
	});

	it("is automatic for an inline stack with one line for the old folder, and says the path the container sees stays", () => {
		const text = compose(`      - "${OLD}:/external/icloud:ro"`);
		const out = planStack({
			container: container(OLD),
			oldHost: OLD,
			newHost: NEW,
			stack: inline(text),
		});
		expect(out.change).toMatchObject({
			mode: "auto",
			stack: "immich",
			oldLine: `- "${OLD}:/external/icloud:ro"`,
			newLine: `- "${NEW}:/external/icloud:ro"`,
			oldImportPath: "/external/icloud",
			newImportPath: "/external/icloud",
		});
		expect(out.auto?.text).toContain(NEW);
	});

	it("only deploys when the file has the new line already", () => {
		const text = compose(`      - "${NEW}:/external/icloud:ro"`);
		const out = planStack({
			container: container(OLD),
			oldHost: OLD,
			newHost: NEW,
			stack: inline(text),
		});
		expect(out.change?.mode).toBe("auto");
		expect(out.auto?.text).toBe(text);
	});

	it("is by hand for a git or directory stack, a stack of another tool and a file without the line", () => {
		const git = planStack({
			container: container(OLD),
			oldHost: OLD,
			newHost: NEW,
			stack: { name: "immich", kind: "git", deployedRev: 1, text: null },
		});
		expect(git.change).toMatchObject({
			mode: "manual",
			stack: "immich",
			newLine: `- "${NEW}:/external/icloud:ro"`,
		});
		expect(git.change?.why).toMatch(/repository/);
		expect(git.auto).toBeNull();
		const none = planStack({
			container: container(OLD),
			oldHost: OLD,
			newHost: NEW,
			stack: null,
		});
		expect(none.change).toMatchObject({ mode: "manual", stack: null });
		const missing = planStack({
			container: container(OLD),
			oldHost: OLD,
			newHost: NEW,
			stack: inline(compose("")),
		});
		expect(missing.change?.mode).toBe("manual");
	});
});
