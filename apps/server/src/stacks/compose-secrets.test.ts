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
