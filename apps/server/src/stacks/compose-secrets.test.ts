import { describe, expect, test } from "vitest";
import { hideComposeSecrets } from "./compose-secrets.js";

// What the Assistant is shown of a compose file, also of one that does not parse: "why does my file not parse" is asked
// about exactly those.

const SECRET = "Zq7plantedPw93xk";
const share = (indent = "") => `${indent}volumes:
${indent}  share:
${indent}    driver_opts:
${indent}      type: cifs
${indent}      o: addr=192.168.1.9,username=user,pass=${SECRET},vers=3.0
${indent}      device: //user:${SECRET}@192.168.1.9/share
`;
const logging = `services:
  web:
    logging:
      driver: loki
      options:
        loki-url: http://192.168.1.9:3100/loki/api/v1/push?token=${SECRET}
        splunk-token: ${SECRET}
`;

const clean = (text: string) => {
	const shown = hideComposeSecrets(text);
	expect(shown).not.toContain(SECRET);
	// and hidden once more it is the same
	expect(hideComposeSecrets(shown)).toBe(shown);
	return shown;
};

describe("a compose file that does not parse", () => {
	test.each([
		["a key written twice", `${share()}volumes: {}\n`],
		["a tab", `${share()}services:\n\tweb: {}\n`],
		["a second document", `services: {}\n---\n${share()}`],
		["a line cut out of a flow map", `      o: "addr=1,pass=${SECRET}" } }\n`],
		[
			"a share in a line cut out of a flow map",
			`, device: //user:${SECRET}@nas/x, o: "addr=nas,secretword=${SECRET}" }\n`,
		],
		[
			"a log address in a broken file",
			`options: { loki-url: http://192.168.1.9:3100/push?token=${SECRET} }\n  - :\n`,
		],
		[
			"more alias uses than a parser takes",
			`x-a: &a { n: 1 }\nx-b: [${"*a, ".repeat(150)}*a]\n${logging}${share()}`,
		],
	])("%s", (_what, text) => {
		clean(text);
	});

	const broken = (text: string) => `x: "not closed\n${text}`;
	test.each([
		["in a flow map", `environment: {MODE: fast, DB_PASSWORD: ${SECRET}}`],
		["in a flow map without blanks", `{A: 1,"DB_PASSWORD":"${SECRET}"}`],
		["in a flow list", `environment: [MODE=fast, DB_PASSWORD=${SECRET}]`],
		["with a bracket in it", `{DB_PASSWORD: a}${SECRET}, MODE: fast}`],
		["in a block", `    DB_PASSWORD: >-\n      first\n      # ${SECRET}\n`],
		["in a block with a tag", `    DB_PASSWORD: !!str |\n      a ${SECRET}\n`],
		["on the next line", `    DB_PASSWORD:\n      ${SECRET}\n`],
		["on the next line, not indented", `    DB_PASSWORD:\n    ${SECRET}\n`],
		["on the next line, behind a tab", `    DB_PASSWORD:\n\t${SECRET}\n`],
		["over two lines", `    DB_PASSWORD: first\n      ${SECRET}\n`],
		["in quotes over two lines", `    - "DB_PASSWORD=a\n       ${SECRET}"\n`],
		["in an open quote", `    DB_PASSWORD: "a ${SECRET}\n`],
		["in a list", `    API_TOKENS:\n    - ${SECRET}\n    - b${SECRET}\n`],
		["that starts like a tag", `    DB_PASSWORD: !${SECRET}\n`],
		["behind an equals sign and a #", `    - DB_PASSWORD=#${SECRET}\n`],
		["in an open address", `    loki-url: "http://h:1/x?token=${SECRET}\n`],
	])("a value %s", (_what, text) => {
		clean(broken(text));
		clean(text);
	});

	test("what is beside such a value stays", () => {
		const shown = clean(
			broken(
				`    env:\n      DB_PASSWORD:\n        ${SECRET}\n      MODE: fast\n    list: {A: 1, B_TOKEN: ${SECRET}, C: 3}\nsecrets:\n  db_password:\n    file: ./db.txt\nservices:\n  a:\n    volumes:\n      - secrets:/run/x\n`,
			),
		);
		for (const kept of [
			"      MODE: fast",
			"{A: 1, B_TOKEN: [redacted], C: 3}",
			"    file: ./db.txt",
			"- secrets:/run/x",
		])
			expect(shown).toContain(kept);
	});

	test("a name the caller knows is a secret counts like one that sounds like it", () => {
		const text = broken(`environment: {CUSTOM: ${SECRET}}`);
		expect(hideComposeSecrets(text, new Set(["CUSTOM"]))).not.toContain(SECRET);
	});

	test("a value an alias puts under a secret name", () => {
		clean(`x-a: &a ${SECRET}\nservices:\n  web:\n    password: *a\n\tbroken\n`);
	});
});

describe("what stays readable", () => {
	test("hosts, harmless options and references", () => {
		const shown = clean(`${logging}${share()}`);
		expect(shown).toContain("addr=192.168.1.9,username=user,pass=[redacted]");
		expect(shown).toContain("http://192.168.1.9:3100/[redacted]");
		const text = `volumes:
  share:
    driver_opts:
      o: addr=\${NAS},username=user,password=\${PASS}
      device: //192.168.1.9/share
`;
		expect(hideComposeSecrets(text)).toBe(text);
	});
});

// neod reads what an app may write in its folder: no text may keep it busy.
describe("the time it takes grows with the text only", () => {
	const SIZE = 200_000;
	const fill = (piece: string) => piece.repeat(SIZE / piece.length);
	test.each([
		["blanks in a value", `o: a${fill(" ")}b`],
		["blanks behind a password", `pass=a${fill(" ")},`],
		["starts of an address", `x: "${fill("//a:")},@"`],
		["open names in a flow map", `x: {${fill("TOKEN: ")}`],
		["anchors", `x: {${fill("TOKEN:&,")}`],
		["open quotes", fill(`"o: `)],
		// a reference stays: the walk to the end of its line must not be made again from every head on it
		["references behind mount passwords", fill("pass=$ ")],
		["references behind mount options", fill("o=$ ")],
		["references behind shares", fill("device=$ ")],
		["references behind log addresses", fill("x-url=$ ")],
		["quoted references behind names", fill('{TOKEN: "$\\"')],
		["many aliases", `x-a: &a 1\nx-b:\n${"  - *a\n".repeat(20_000)}`],
		// a broken file has a mistake at every step
		["a mistake at every step", fill("o: } ")],
		[
			"a password in every line",
			Array.from({ length: 10_000 }, (_, i) => `A_TOKEN: secret${i}x`).join(
				"\n",
			),
		],
	])("%s", (_what, text) => {
		const start = performance.now();
		hideComposeSecrets(text);
		expect(performance.now() - start).toBeLessThan(3000);
	});

	test("a file with more passwords than can be looked for is not shown", () => {
		const text = Array.from(
			{ length: 20_000 },
			(_, i) => `A_TOKEN: secret${i}x`,
		).join("\n");
		expect(hideComposeSecrets(text)).not.toContain("secret");
	});
});

test("hides a password that is an everyday word only where it stands", () => {
	const shown = hideComposeSecrets(
		"services:\n  db:\n    environment:\n      DB_USER: admin\n      DB_PASSWORD: admin\n      SITE: http://admin.example.com\n",
	);
	expect(shown).toBe(
		"services:\n  db:\n    environment:\n      DB_USER: admin\n      DB_PASSWORD: [redacted]\n      SITE: http://admin.example.com\n",
	);
});
