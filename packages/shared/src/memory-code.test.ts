import { describe, expect, it } from "vitest";
import { readCode } from "./memory-code.js";

describe("small programs on the command line", () => {
	it.each([
		["python", 'print("a")', []],
		[
			"python",
			"import json; print(json.load(open('a.json'))['x'])",
			["a.json"],
		],
		[
			"python",
			"import json,sys\nd=json.load(sys.stdin)\nfor x in d: print(x['a'])",
			[],
		],
		[
			"node",
			'console.log(require("./package.json").version)',
			["./package.json"],
		],
		["node", "console.log(process.version)", []],
		["python", "print(f\"{open('../x').read()}\")", ["../x"]],
	] as const)("%s %s", (language, code, files) => {
		expect(readCode(language, code)).toEqual(files);
	});

	it.each([
		["python", "import os; print(os.environ)"],
		["python", "import subprocess"],
		["python", "print(open('a' + 'b').read())"],
		["python", "print(open(name).read())"],
		["python", "exec('x')"],
		["python", "eval('x')"],
		["python", "__import__('os')"],
		["python", "getattr(json, 'x')"],
		["python", "from pathlib import *"],
		["python", "o = open; print(o('../x').read())"],
		["python", "print(json.__builtins__)"],
		["node", 'require("fs").readdirSync("..")'],
		["node", 'require("child_process").execSync("cat ../x")'],
		["node", 'require("f"+"s")'],
		["node", 'import("fs")'],
		["node", "console.log(process.env)"],
		["node", 'process["env"]'],
		["node", 'const r = require; r("fs")'],
		["node", 'eval("x")'],
		["node", 'new Function("x")()'],
		["node", '[].constructor.constructor("x")()'],
		["node", "console.log(`${process.env.A}`)"],
		["node", 'fetch("http://example.com")'],
	] as const)("%s does not read %s", (language, code) => {
		expect(readCode(language, code)).toBeNull();
	});
});
