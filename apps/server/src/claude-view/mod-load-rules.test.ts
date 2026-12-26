// Claude Code reads a mod's modules before it loads them, and loads none of a plugin where one breaks its rules. Two of
// them: a function that is handed `$` is known by its name, so that name is never assigned to in the same module (as a
// local variable or otherwise), and it is a function declaration. `claude plugin validate` says the same; this holds the
// two rules where no Claude Code is.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const HOOKS = fileURLToPath(new URL("./mod/hooks", import.meta.url));

const modules = readdirSync(HOOKS, {
	recursive: true,
	encoding: "utf8",
}).filter((file) => file.endsWith(".ts"));

/** What one module does with names: which it hands `$` to, which it assigns, which it binds to a function expression. */
function names(source: string) {
	const handed = new Set<string>();
	const assigned = new Set<string>();
	const expressions = new Set<string>();
	/** By the name it has here, the module of this mod it comes from. */
	const imports = new Map<string, string>();
	const visit = (node: ts.Node) => {
		if (
			ts.isImportDeclaration(node) &&
			ts.isStringLiteral(node.moduleSpecifier) &&
			node.moduleSpecifier.text.startsWith(".") &&
			node.importClause?.namedBindings &&
			ts.isNamedImports(node.importClause.namedBindings)
		)
			for (const { name } of node.importClause.namedBindings.elements)
				imports.set(
					name.text,
					node.moduleSpecifier.text.replace(/\.js$/, ".ts"),
				);
		if (
			ts.isVariableDeclaration(node) &&
			// one of the module's own, not a local of a function in it
			ts.isSourceFile(node.parent.parent.parent) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			(ts.isArrowFunction(node.initializer) ||
				ts.isFunctionExpression(node.initializer))
		)
			expressions.add(node.name.text);
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.arguments.some((a) => ts.isIdentifier(a) && a.text === "$")
		)
			handed.add(node.expression.text);
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
			node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
			ts.isIdentifier(node.left)
		)
			assigned.add(node.left.text);
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true));
	return { handed, assigned, expressions, imports };
}

/** The names of one module that are both handed `$` and assigned to. */
function clashes(source: string): string[] {
	const { handed, assigned } = names(source);
	return [...handed].filter((name) => assigned.has(name)).sort();
}

const read = (file: string) => names(readFileSync(join(HOOKS, file), "utf8"));

/** The property `name` of an object written out, if it is one. */
function written(
	node: ts.Node | undefined,
	name: string,
): ts.Expression | undefined {
	if (!node || !ts.isObjectLiteralExpression(node)) return;
	for (const each of node.properties)
		if (ts.isPropertyAssignment(each) && each.name.getText() === name)
			return each.initializer;
}

/**
 * The names of the rows one module adds with `$.session.append`, as written at the call: `""` for a row without one,
 * undefined for a call whose row is not written out, which Claude Code reads no name of and so refuses one.
 */
function rows(source: string): (string | undefined)[] {
	const found: (string | undefined)[] = [];
	const visit = (node: ts.Node) => {
		if (
			ts.isCallExpression(node) &&
			node.expression.getText() === "$.session.append"
		) {
			const message = written(node.arguments[0], "message");
			const name = written(message, "name");
			found.push(
				!message || !ts.isObjectLiteralExpression(message)
					? undefined
					: !name
						? ""
						: ts.isStringLiteral(name)
							? name.text
							: undefined,
			);
		}
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true));
	return found;
}

describe("the rules Claude Code holds a mod's modules to", () => {
	it("finds the modules", () => {
		expect(modules).toContain("register.ts");
		expect(modules).toContain(join("memory", "notes.ts"));
	});

	it.each(modules)("%s assigns no name it hands $ to", (file) => {
		expect(clashes(readFileSync(join(HOOKS, file), "utf8"))).toEqual([]);
	});

	// `$` is followed only into a function declaration, also in the module the name comes from
	it.each(modules)("%s hands $ to function declarations only", (file) => {
		const of = read(file);
		expect(
			[...of.handed].filter((name) => {
				const from = of.imports.get(name);
				const home = from ? read(join(dirname(file), from)) : of;
				return home.expressions.has(name);
			}),
		).toEqual([]);
	});

	it("would see one that does", () => {
		const source =
			"import { later } from './send.js';\nexport async function due($) { let later; later = 5; await later($); }";
		expect(clashes(source)).toEqual(["later"]);
	});

	// a row's name counts only where it is a string literal in the call that adds the row
	it("writes each row it adds at the call, a name as a literal", () => {
		const added = modules.flatMap((file) =>
			rows(readFileSync(join(HOOKS, file), "utf8")),
		);
		expect(added).toContain("neo.memory");
		expect(added.filter((name) => name !== "")).toEqual(["neo.memory"]);
	});

	it("would see a row that is put together before the call", () => {
		expect(
			rows(
				"async function add($) { const message = { name: 'neo.memory' }; await $.session.append({ message }); }",
			),
		).toEqual([undefined]);
	});
});
