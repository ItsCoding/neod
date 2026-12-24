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

	// what stands after a sign that may divide or begin a pattern, in a place taken for text, or behind another name
	it.each([
		["node", 'typeof /"/; fetch("../x"); //"'],
		["node", 'if (1) /"/.test("a"); fetch("../x"); //"'],
		["node", "let n = {}/1; fetch(1); n = 1/1"],
		["node", "let n = 1; n = n++ / 2; fetch(1); n = 3 / 1"],
		["node", 'const f = [fs.readFileSync, 1][0]; f("../x")'],
		["node", 'const p = (f, x) => f(x); p(fs.readFileSync, "../x")'],
		[
			"node",
			'const { readFileSync } = require("fs"); const f = { readFileSync }; f',
		],
		["node", "`${1 // }\n + fetch(1)}`"],
		["node", "`${1 /* } */ + fetch(1)}`"],
		["node", '<!-- "\nfetch("../x") //"'],
		["node", "1 // a\u2028fetch(1)"],
		["python", "n = '../x'\nprint(f\"{(lambda p: open(p).read())(n)}\")"],
		["python", 'print(f"\\{open(n).read()}")'],
		["python", "print(f'''{1 # }\n + eval(n)}''')"],
		["python", "n = 1 # a\reval(n)"],
		["python", 't = 1; print(t"{open(n)}")'],
		["python", "import sys; print('{0.modules[os].environ}'.format(sys))"],
		// names that look as if the program made them
		["node", "for (;0;) console; fetch(1)"],
		["node", "async; fetch(1)"],
		["node", "function f(a = fetch) { a(1) }; fetch(1)"],
		["node", "const f = (a, b) => a; f(fetch, b = 1)(1)"],
		["node", "let b; [fetch, b = 1][0](1)"],
		["node", "const fetch = 1; { fetch }"],
		["python", "def f(g=globals): print(g())\nf()"],
		["python", "print(globals, end=''); print(globals())"],
		["python", "d = {}; d[globals] = 1; print(globals())"],
		["python", "if 0: vars = 1\nprint(vars())"],
		["node", "1..constructor"],
		["python", "x = 1 if 0else (1).__class__"],
	] as const)("%s hides nothing in %j", (language, code) => {
		expect(readCode(language, code)).toBeNull();
	});

	it.each([
		[
			"node",
			'const { readFileSync, existsSync } = require("fs"); existsSync("a")',
			["a"],
		],
		[
			"node",
			'import { readFileSync } from "node:fs"; readFileSync("a")',
			["a"],
		],
		[
			"node",
			"const f = async (a, b = 2) => a + b; const [c, d] = [1, 2]; let e; e = f(c, d)",
			[],
		],
		[
			"node",
			"for (const [k, v] of Object.entries({ a: 1 })) console.log(k, v)",
			[],
		],
		[
			"python",
			"a, b = 1, 2\ndef f(x, y=3):\n  return x + y\nfor i, j in [(a, b)]: print(f(i, y=j))",
			[],
		],
		["node", "console.log((1 + 2) / 3,\n/a\\/b/.test('x'), `${4 / 2} b`)", []],
		[
			"python",
			"x = 7\nprint(f'{x // 2:>10} {x:#x} {x!r}', '{:>5} {0}'.format(x))",
			[],
		],
	] as const)("%s still reads %j", (language, code, files) => {
		expect(readCode(language, code)).toEqual(files);
	});
});
