import { describe, expect, test } from "vitest";
import { ouiLines, ouiModule, parseCsv } from "../../scripts/gen-oui.ts";

const CSV = `Registry,Assignment,Organization Name,Organization Address
MA-L,286FB9,"Nokia Shanghai Bell Co., Ltd.","No.388 Ning Qiao Road,Jin Qiao"
MA-L,3C22FB,Apple\u0000 Inc.,Cupertino
MA-S,70B3D5XXX,Small Assignment Ltd,Somewhere
MA-L,00000C,"Name with ""quotes"" and \`tick\` and \${x} and \\ slash that goes on and on past forty",x
MA-L,ZZZZZZ,Bad prefix,x
MA-L,AABBCC,,empty name
`;

describe("gen-oui", () => {
	test("parseCsv reads quoted fields, doubled quotes and line breaks in quotes", () => {
		expect(parseCsv('a,"b,c","d ""e"""\n1,"x\ny",3\n')).toEqual([
			["a", "b,c", 'd "e"'],
			["1", "x\ny", "3"],
		]);
	});

	test("only MA-L rows with a hex prefix and a name, names cut to 40 characters, sorted", () => {
		const lines = ouiLines(CSV);
		expect(lines.map((l) => l.split("\t")[0])).toEqual([
			"00000C",
			"286FB9",
			"3C22FB",
		]);
		expect(lines[1]).toBe("286FB9\tNokia Shanghai Bell Co., Ltd.");
		expect(lines[0]?.split("\t")[1]?.length).toBe(40);
		expect(lines[2]).toBe("3C22FB\tApple Inc.");
	});

	test("the module round-trips through a template literal", () => {
		const lines = ouiLines(CSV);
		const source = ouiModule(lines).replace(
			"export const OUI_DATA =",
			"return",
		);
		const value = new Function(source)() as string;
		expect(value.trimEnd().split("\n")).toEqual(lines);
	});
});
