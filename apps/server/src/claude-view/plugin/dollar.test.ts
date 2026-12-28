import ts from "typescript";
import { describe, expect, it } from "vitest";
import { BUNDLE } from "./bundle.gen.js";

// Claude Code reads a plugin's modules before it loads them and refuses one that hands `$` to anything but a function
// declared at the top of the file or imported from a file of the plugin, or that does anything else with `$` than call
// through it. A refused module means no memory at all, and no test with a fake engine sees it. `claude plugin validate`
// says the same and needs Claude Code; this reads the same rule out of the built files.

/** Names `$` may be handed to in this file. */
function callees(source: ts.SourceFile): Set<string> {
	const names = new Set<string>();
	for (const node of source.statements) {
		if (ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);
		// Claude Code says it takes a const bound to a function too, and has refused one: declarations only
		if (ts.isImportDeclaration(node)) {
			const bound = node.importClause?.namedBindings;
			if (bound && ts.isNamedImports(bound))
				for (const one of bound.elements) names.add(one.name.text);
		}
	}
	return names;
}

export function refusedUses(path: string, content: string): string[] {
	const source = ts.createSourceFile(
		path,
		content,
		ts.ScriptTarget.Latest,
		true,
	);
	const allowed = callees(source);
	const refused: string[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isTypeNode(node)) return;
		if (ts.isIdentifier(node) && node.text === "$") {
			const parent = node.parent;
			const through =
				ts.isPropertyAccessExpression(parent) && parent.expression === node;
			const declared = ts.isParameter(parent) && parent.name === node;
			const handed =
				ts.isCallExpression(parent) &&
				parent.arguments.includes(node) &&
				ts.isIdentifier(parent.expression) &&
				allowed.has(parent.expression.text);
			if (!through && !declared && !handed) {
				const { line } = source.getLineAndCharacterOfPosition(node.pos);
				refused.push(`${path}:${line + 1}: ${parent.getText().slice(0, 80)}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return refused;
}

const modules = BUNDLE.files.filter(
	(file) => file.path.startsWith("neo/hooks/") && file.path.endsWith(".ts"),
);

describe("what Claude Code loads", () => {
	it("hands `$` only to declared or imported functions", () => {
		expect(modules.length).toBeGreaterThan(10);
		expect(
			modules.flatMap((file) => refusedUses(file.path, file.content)),
		).toEqual([]);
	});

	it("sees what was refused before", () => {
		const bad = `
			function outer($, take) { return take($); }
			const later = { run: ($) => $ };
		`;
		expect(refusedUses("x.ts", bad)).toHaveLength(2);
	});
});
