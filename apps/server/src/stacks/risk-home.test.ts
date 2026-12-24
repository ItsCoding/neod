// A bind of the login user's home folder is a finding of its own ("uses your home folder"), for every bind.
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel } from "@neo/host";
import { riskDetail } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DEFAULT_POLICY, homeRefsOf, type Policy, riskFlags } from "./risk.js";

const DIR = "/srv/stacks/photos";
const HOME = "/home/user";
const withHome: Policy = { ...DEFAULT_POLICY, home: HOME };
const bind = (
	source: string,
	over: Record<string, unknown> = {},
): ComposeModel => ({
	services: {
		web: { volumes: [{ type: "bind", source, target: "/data", ...over }] },
	},
});
const outside = (model: ComposeModel, policy = withHome) =>
	riskFlags(model, DIR, policy).filter((f) => f.code === "bind_outside_roots");

describe("a bind below the login user's home folder", () => {
	test("is a finding that names the home folder and the path", () => {
		const flags = outside(bind(`${HOME}/Pictures`));
		expect(flags).toEqual([
			{
				code: "bind_outside_roots",
				service: "web",
				message: `uses your home folder: ${HOME}/Pictures`,
				detail: riskDetail(`${HOME}/Pictures`, { level: "write" }),
			},
		]);
	});

	test("is one for every bind, read-only ones and several services included", () => {
		const model: ComposeModel = {
			services: {
				a: {
					volumes: [
						{ type: "bind", source: `${HOME}/Pictures`, target: "/p" },
						{
							type: "bind",
							source: `${HOME}/Documents`,
							target: "/d",
							read_only: true,
						},
					],
				},
				b: {
					volumes: [{ type: "bind", source: `${HOME}/Pictures`, target: "/p" }],
				},
			},
		};
		expect(outside(model).map((f) => `${f.service} ${f.detail}`)).toEqual([
			`a ${riskDetail(`${HOME}/Pictures`, { level: "write" })}`,
			`a ${riskDetail(`${HOME}/Documents`, { level: "read" })}`,
			`b ${riskDetail(`${HOME}/Pictures`, { level: "write" })}`,
		]);
	});

	test("is judged after `..` (a path written through another folder is still the home folder's)", () => {
		const flags = outside(bind(`${HOME}/Pictures/../Documents`));
		expect(flags.map((f) => f.message)).toEqual([
			`uses your home folder: ${HOME}/Documents`,
		]);
	});

	test("the finding needs the owner's word like any other (it is not a published port)", () => {
		expect(outside(bind(`${HOME}/Pictures`))[0]?.code).toBe(
			"bind_outside_roots",
		);
	});

	test("the home folder itself and another user's home keep the wording of a bind from outside", () => {
		for (const source of [HOME, "/home/other/Pictures"]) {
			const flags = outside(bind(source));
			expect(flags, source).toHaveLength(1);
			expect(flags[0]?.message, source).toContain(
				"from outside the project folder, /srv, /mnt and /media",
			);
		}
	});

	test("without a known home folder the wording is the old one", () => {
		const flags = outside(bind(`${HOME}/Pictures`), DEFAULT_POLICY);
		expect(flags).toHaveLength(1);
		expect(flags[0]?.message).toContain("from outside the project folder");
		expect(flags[0]?.detail).toContain(`${HOME}/Pictures`);
	});

	test("a bind below /srv is no home bind", () => {
		expect(outside(bind("/srv/data/photos"))).toEqual([]);
	});
});

describe("homeRefsOf", () => {
	test("finds the host paths in a home folder, as Docker reads them, and leaves the others", () => {
		const model: ComposeModel = {
			services: {
				web: {
					volumes: [
						{
							type: "bind",
							source: `${HOME}/Pictures/../Pictures/`,
							target: "/a",
						},
						{ type: "bind", source: `${HOME}/.ssh`, target: "/b" },
						{ type: "bind", source: HOME, target: "/c" },
						{ type: "bind", source: "/home/other/x", target: "/d" },
						{ type: "bind", source: "/srv/data", target: "/e" },
					],
				},
			},
		};
		expect(homeRefsOf(model, DIR, HOME).map((r) => r.path)).toEqual([
			`${HOME}/Pictures`,
			`${HOME}/.ssh`,
			HOME,
			"/home/other/x",
		]);
		expect(homeRefsOf(model, DIR, HOME).every((r) => r.mount)).toBe(true);
	});

	test("a relative path is read from the project folder", () => {
		expect(homeRefsOf(bind("./data"), DIR, HOME)).toEqual([]);
	});

	describe("a path outside /home that is a link into it", () => {
		let dir = "";
		beforeEach(() => {
			dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-risk-home-")));
			symlinkSync(HOME, join(dir, "home-link"));
			symlinkSync(`${HOME}/.ssh`, join(dir, "dot-link"));
			symlinkSync(`${HOME}/Pictures`, join(dir, "pics-link"));
			symlinkSync("/srv/data", join(dir, "srv-link"));
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		test("is a home path by its real path; the written one stays for the message", () => {
			const refs = homeRefsOf(bind(join(dir, "pics-link", "2024")), DIR, HOME);
			expect(refs).toMatchObject([
				{
					raw: join(dir, "pics-link", "2024"),
					path: `${HOME}/Pictures/2024`,
					real: `${HOME}/Pictures/2024`,
					mount: true,
				},
			]);
		});

		test.each([
			["the home itself", "home-link", HOME],
			["a dot folder", "dot-link", `${HOME}/.ssh`],
			[
				"a dot folder below the link to the home",
				"home-link/.ssh",
				`${HOME}/.ssh`,
			],
		])("%s is found", (_why, link, path) => {
			expect(
				homeRefsOf(bind(join(dir, link)), DIR, HOME).map((r) => r.path),
			).toEqual([path]);
		});

		test("a link to somewhere else, and a path that is in /home as written, are as before", () => {
			expect(homeRefsOf(bind(join(dir, "srv-link")), DIR, HOME)).toEqual([]);
			expect(homeRefsOf(bind(`${HOME}/Pictures`), DIR, HOME)).toMatchObject([
				{ path: `${HOME}/Pictures`, real: null },
			]);
		});
	});
});
