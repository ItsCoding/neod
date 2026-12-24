import { describe, expect, it } from "vitest";
import { namedPaths, programName } from "./memory-paths.js";

const HOME = "/home/user";
const CWD = `${HOME}/work/app`;
const WORK = `${HOME}/work`;

const named = (command: string) => namedPaths(command, CWD, HOME);
/** What the command names that is not below the folder it runs in. */
const outside = (command: string) =>
	named(command).paths.filter((p) => p !== CWD && !p.startsWith(`${CWD}/`));

describe("the paths a command names", () => {
	for (const [command, expected] of [
		["make test", []],
		["cat ../other/a.txt", [`${WORK}/other/a.txt`]],
		["ls ..", [WORK]],
		["cd ../other && cat a.txt", [`${WORK}/other`, `${WORK}/other/a.txt`]],
		["cd src && cat ../package.json", []],
		// without `&&` the change of folder may have failed: both folders count
		["cd src\ncat ../package.json", [`${WORK}/package.json`]],
		["(cd /tmp && ls); cat ../x", [`${WORK}/x`]],
		["cd /tmp | cat ../x", [`${WORK}/x`]],
		["git -C ../other log", [`${WORK}/other`]],
		["git --git-dir=../other/.git log", [`${WORK}/other/.git`]],
		["yarn --cwd ../other build", [`${WORK}/other`]],
		["npm --prefix ~/other run x", [`${HOME}/other`]],
		["tar -C/home/user/other -c .", [`${HOME}/other`]],
		["cd", [HOME]],
		["ls ~", [HOME]],
		["ls $HOME/x", [`${HOME}/x`]],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
		['cat "${HOME}/My Docs/a"', [`${HOME}/My Docs/a`]],
		["cat ../My\\ Docs/a", [`${WORK}/My Docs/a`]],
		["cat /etc/hosts", ["/etc/hosts"]],
		["wc -l < ../other/list", [`${WORK}/other/list`]],
		["echo x > ../other/out", [`${WORK}/other/out`]],
		[`python3 -c "print(open('../other/a').read())"`, [`${WORK}/other/a`]],
		["ls ../o*", [WORK]],
		["cat ../{a,b}/x", [WORK]],
		["cat ..\\other\\a.txt", [`${WORK}/other/a.txt`]],
		["curl https://example.com/a/../b", []],
		["grep -rn '// TODO' src", []],
		["ls # see ../other", []],
		["make -C sub", []],
		["diff a ../other/a", [`${WORK}/other/a`]],
		// two places with a `:` between them are not one path
		['docker run -v "$PWD":/app img', ["/app"]],
		["docker run -v ~/other:/data img", [`${HOME}/other`]],
		["scp a user@neo-host:../x", [`${WORK}/x`]],
	] as const)
		it(JSON.stringify(command), () => {
			const found = outside(command);
			for (const path of expected) expect(found).toContain(path);
			if (expected.length === 0) expect(found).toEqual([]);
		});

	it("does not read a pair of places as a folder beside this one", () => {
		expect(outside('docker run -v "$PWD":/app img')).toEqual(["/app"]);
	});

	it("names what stands before a `..`, which may be a link", () => {
		expect(named("cat link/../secret").paths).toContain(`${CWD}/link`);
	});

	it("names a plain word too, which may be a link", () => {
		expect(named("cat notes").paths).toContain(`${CWD}/notes`);
	});

	it("says when something in it cannot be followed", () => {
		// biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell text
		for (const command of [
			"cat $F",
			"cat ${F}/x",
			"cat $(ls)",
			"cat `ls`",
			'echo "$(cat a)"',
			'cd "$DIR" && cat a',
			"cd -",
			"popd",
			"find . -name x | xargs cat",
			"history | tail",
			"locate secret",
			"cat ~bob/x",
			"cat $'\\x2e\\x2e/x'",
			"cat sub/*/../../x",
			`cat > a.ts <<'EOF'\nimport x from "../y";\nEOF`,
		])
			expect(named(command).doubt, command).toBe(true);
		for (const command of [
			"echo $?",
			"awk '{print $1}' a.txt",
			"grep 'foo$' a",
			'grep "foo$" a',
			"echo $PWD/x",
			'cat "$HOME/x"',
			"cat > a.ts <<EOF\nconst a = 1;\nEOF",
		])
			expect(named(command).doubt, command).toBe(false);
		// biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell text
	});

	it("reads a path spelled out in what a heredoc feeds in", () => {
		expect(
			outside(`python3 <<EOF\nopen('${HOME}/other/a')\nEOF\nmake`),
		).toContain(`${HOME}/other/a`);
		expect(outside("cat > a <<-X\n\t~/other/b\n\tX\nls ../z").sort()).toEqual([
			`${HOME}/other/b`,
			`${WORK}/z`,
		]);
	});

	it("gives up on a command with more names than it can look at", () => {
		const many = Array.from({ length: 2000 }, (_, i) => `f${i}`).join(" ");
		expect(named(`ls ${many}`).tooMany).toBe(true);
		expect(named("ls a b").tooMany).toBe(false);
	});
});

describe("the program a command starts", () => {
	for (const [command, name] of [
		["cat ../x", "cat"],
		["cd ../x && make all", "make"],
		["FOO=1 sudo env BAR=2 ./bin/tool --x", "tool"],
		["../other/run.sh now", "run.sh"],
		["cd ..", "cd"],
		['"$TOOL" x', "command"],
		["(ls ../x)", "ls"],
		["cat<../x", "cat"],
		["C:\\tools\\thing.exe a", "thing.exe"],
		["", "command"],
	] as const)
		it(JSON.stringify(command), () => expect(programName(command)).toBe(name));
});

it("reads a long chain of changes of folder in one go, and then takes it for more than is looked at", () => {
	for (const unit of ["cd a && ", "cd a; ", "pushd x && "]) {
		const command = `${unit.repeat(Math.ceil(64_000 / unit.length))}ls`;
		const before = performance.now();
		const found = named(command);
		expect(performance.now() - before).toBeLessThan(500);
		// past what is looked at, such a command shows its program's name only
		expect(found.tooMany).toBe(true);
	}
});

it("says which paths stand in quotes only", () => {
	const found = named(`sed '/start/p' /srv/a "/srv/b" && cat "/srv/a"`);
	expect(found.paths).toEqual(
		expect.arrayContaining(["/start/p", "/srv/a", "/srv/b"]),
	);
	expect(found.quoted).toEqual(expect.arrayContaining(["/start/p", "/srv/b"]));
	expect(found.quoted).not.toContain("/srv/a");
});
