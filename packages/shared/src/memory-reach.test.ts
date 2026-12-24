// What a command reaches, as the reading alone sees it. What may be told of it is decided by the plugin's gate, whose big table is
// in apps/server/src/claude-view/mod-memory-gate-table.ts.

import { describe, expect, it } from "vitest";
import { programName, readCommand, touchesSecretFile } from "./memory-reach.js";

const at = {
	cwd: "/home/user/shop",
	home: "/home/user",
	root: "/home/user/shop",
	temps: ["/tmp"],
};
const read = (command: string) => readCommand(command, at);
const paths = (command: string) => {
	const { understood, reaches } = read(command);
	return understood
		? reaches
				.map((r) =>
					r.pattern === undefined ? r.path : `${r.path} : ${r.pattern}`,
				)
				.filter((path) => path !== at.cwd)
		: null;
};

describe("paths", () => {
	it.each([
		["cat src/a.ts", ["/home/user/shop/src/a.ts"]],
		["cat ../b", ["/home/user/b"]],
		["cd src && cat ../../b", ["/home/user/shop/src", "/home/user/b"]],
		["cat ~/b", ["/home/user/b"]],
		["sort < ../b", ["/home/user/b"]],
		["A=../b; cat $A/c", ["/home/user/b/c"]],
		["true || cd src && cat ../b", ["/home/user/b"]],
		["! cd src/none && cat ../b", ["/home/user/b"]],
		["cat s[r]c/a.ts", ["/home/user/shop : s[r]c/a.ts"]],
		["cat src/*.ts", ["/home/user/shop/src : *.ts"]],
	])("%s", (command, expected) => {
		expect(paths(command)).toEqual(expect.arrayContaining(expected));
	});

	it.each([
		"cat $UNKNOWN/a",
		"cat .[e]nv",
		"frobnicate src",
		"cat a; frobnicate",
		"eval cat a",
		"cd $(git rev-parse --show-toplevel)/..; frobnicate",
		"xargs -I{} sh -c '{}'",
		"cat <(ls)",
		"HOME=/x cat ~/a",
	])("does not understand %s", (command) => {
		expect(paths(command)).toBeNull();
	});
});

describe("the name of a program", () => {
	it.each([
		["git log", "git"],
		["cd /x && git log", "git"],
		["FOO=bar npm test", "npm"],
		["/usr/bin/git log", "git"],
		["sudo docker ps", "docker"],
		["acme-client-export --all", "a command"],
		["./deploy-acme.sh", "a command"],
		["PASSWORD=abc ./x", "a command"],
		["", "a command"],
		["'", "a command"],
	])("%s: %s", (command, name) => {
		expect(programName(command)).toBe(name);
	});
});

it("knows a command that touches a file of secrets", () => {
	for (const command of ["cat .env", "sort < ../x/.env", "base64 id_rsa"])
		expect(touchesSecretFile(command), command).toBe(true);
	for (const command of ["cat a.ts", "git status", "echo env"])
		expect(touchesSecretFile(command), command).toBe(false);
});

it("takes its time by the length of the command only", () => {
	const start = Date.now();
	readCommand("cd a && ".repeat(5_000).concat("cat b"), at);
	readCommand(`cat ${"../".repeat(20_000)}a`, at);
	readCommand(`echo ${"a/b ".repeat(20_000)}`, at);
	readCommand("A=$A$A; ".repeat(2_000), at);
	readCommand(`A=x; ${"A=$A/$A; ".repeat(40)} cat $A`, at);
	readCommand(
		`${"for a in 1 2 3; do ".repeat(7)}cat $a${"; done".repeat(7)}`,
		at,
	);
	readCommand(`sed -n '${"1,2p;".repeat(5_000)}' a`, at);
	readCommand(`awk '${"{print $1} ".repeat(5_000)}' a`, at);
	readCommand(`awk '${"(".repeat(20_000)}' a`, at);
	readCommand(`awk '${"://".repeat(60_000)}' a`, at);
	readCommand(`cat ${"x ".repeat(90_000)}`, at);
	readCommand(`cat ${"[".repeat(150_000)}`, at);
	readCommand(`cat ${"{a,b}x".repeat(30_000)}`, at);
	readCommand(`grep '${"(a*)*".repeat(5_000)}' a`, at);
	expect(Date.now() - start).toBeLessThan(5_000);
});
