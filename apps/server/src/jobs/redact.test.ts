import { describe, expect, test } from "vitest";
import {
	LineRedactor,
	redact,
	redactFinding,
	ValueRedactor,
} from "./redact.js";

const PEM = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"QyNTUxOQAAACD0000000000000000000000000000000000000000000000AAAAAAAA",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");

describe("redact", () => {
	test("a PEM block is replaced by [redacted]", () => {
		const out = redact(`before\n${PEM}\nafter`);
		expect(out).toBe("before\n[redacted]\nafter");
		expect(out).not.toContain("b3BlbnNz");
	});

	test("an unterminated PEM block is redacted to the end", () => {
		expect(redact(`x\n-----BEGIN RSA PRIVATE KEY-----\nMIIE`)).toBe(
			"x\n[redacted]",
		);
	});

	test("password and bearer values are redacted", () => {
		expect(redact("password=hunter2hunter2 ok")).toBe("password=[redacted] ok");
		expect(redact('{"token": "abcd1234efgh"}')).toBe('{"token": "[redacted]"}');
		expect(redact("secret: s3cr3t-value")).toBe("secret: [redacted]");
		expect(redact("passwd=abcdef")).toBe("passwd=[redacted]");
		expect(redact("Authorization: Bearer abcdefgh12345678")).toBe(
			"Authorization: [redacted]",
		);
		expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe(
			"Authorization: [redacted]",
		);
		expect(redact("curl -H 'x: Bearer abcdefgh12345678'")).toBe(
			"curl -H 'x: Bearer [redacted]'",
		);
	});

	test("URL userinfo is redacted", () => {
		expect(redact("fetch https://user:pw0rd@example.org/a.iso")).toBe(
			"fetch https://[redacted]@example.org/a.iso",
		);
	});

	test("ordinary text is unchanged", () => {
		for (const text of [
			"Copying the disk 42%",
			"https://example.org/debian-13.iso",
			"vol-create-as neo-vms dev-disk0.qcow2 64MiB",
			"the token count is 5",
			"user@host",
			"",
		]) {
			expect(redact(text)).toBe(text);
		}
	});

	test("a key that names a secret is redacted inside a longer name (final review 2, m-E)", () => {
		for (const [text, expected] of [
			["access_token=abcd1234efgh", "access_token=[redacted]"],
			["client_secret: s3cr3tvalue", "client_secret: [redacted]"],
			['{"tunnel_token":"eyJhbGciOi"}', '{"tunnel_token":"[redacted]"}'],
			["GIT_TOKEN_VALUE=ghp_abcdef123", "GIT_TOKEN_VALUE=[redacted]"],
			["token=abcd1234", "token=[redacted]"],
			[
				"password=hunter22 secret=topsecret1",
				"password=[redacted] secret=[redacted]",
			],
		] as const)
			expect(redact(text), text).toBe(expected);
	});

	test("a password with a slash or an at sign is redacted whole; a port is not taken for a password", () => {
		expect(redact("db postgres://app:ab/cd+ef@db.lan/app")).toBe(
			"db postgres://[redacted]@db.lan/app",
		);
		expect(redact("db postgres://app:p@ss@db.lan/app")).toBe(
			"db postgres://[redacted]@db.lan/app",
		);
		expect(redact("see https://registry.lan:443/@scope/pkg")).toBe(
			"see https://registry.lan:443/@scope/pkg",
		);
		expect(redact("see http://host:8080/x?u=a@b.c")).toBe(
			"see http://host:8080/x?u=a@b.c",
		);
	});

	test("a token as the whole userinfo of a URL is redacted", () => {
		expect(redact("clone https://ghp_abcdef123456@github.com/x/y.git")).toBe(
			"clone https://[redacted]@github.com/x/y.git",
		);
		expect(redact("see https://user@example.org/")).toBe(
			"see https://user@example.org/",
		);
	});

	test("a long adversarial line is scanned in well under 200 ms (the unbounded key pattern took seconds)", () => {
		for (const long of [
			`${"a-".repeat(20_000)}z`,
			"token".repeat(8_000),
			`${"token-".repeat(6_700)}=`,
			`${"secretpassword".repeat(2_900)}=x`,
		]) {
			const start = performance.now();
			redact(long);
			expect(performance.now() - start, long.slice(0, 12)).toBeLessThan(200);
		}
	});
});

describe("redact: more shapes of secrets", () => {
	test("a PGP private key block is replaced, also by the lines of a stream", () => {
		const pgp = [
			"-----BEGIN PGP PRIVATE KEY BLOCK-----",
			"",
			"lQOYBGV0ZXN0ZXN0ZXN0ZXN0ZXN0ZXN0ZXN0",
			"-----END PGP PRIVATE KEY BLOCK-----",
		].join("\n");
		expect(redact(`a\n${pgp}\nb`)).toBe("a\n[redacted]\nb");
		const lines = new LineRedactor();
		expect(`${lines.push(`a\n${pgp}\nb\n`)}${lines.flush()}`).toBe(
			"a\n[redacted]\nb\n",
		);
	});

	test("the keys of a tunnel, a pre-shared key and a passphrase are replaced", () => {
		for (const [text, expected] of [
			[
				"PrivateKey = yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=",
				"PrivateKey = [redacted]",
			],
			[
				"PresharedKey=FpCyhws9cxwWoV4xELtfJvjJN+zQVRPISllRWgeopVE=",
				"PresharedKey=[redacted]",
			],
			["private_key: abcdef0123456789", "private_key: [redacted]"],
			['psk="correct horse battery"', 'psk="[redacted]"'],
			["wpa_psk=0123456789abcdef", "wpa_psk=[redacted]"],
			["passphrase: abcd1234", "passphrase: [redacted]"],
		] as const)
			expect(redact(text), text).toBe(expected);
	});

	test("a quoted password is replaced whole, spaces and all", () => {
		for (const [text, expected] of [
			['password: "staple horse battery"', 'password: "[redacted]"'],
			["PASSWORD='staple horse battery' next", "PASSWORD='[redacted]' next"],
			[
				'{"password":"staple \\"horse\\" battery","n":1}',
				'{"password":"[redacted]","n":1}',
			],
		] as const)
			expect(redact(text), text).toBe(expected);
	});

	test("a password hash is replaced", () => {
		for (const [text, expected] of [
			[
				"root:$6$Zq1c9x2L$3b0vQqS9oY1nR7dXy3hF5mW8kT2jV4aE6uI0pL1sD9gH3fJ5lK7zX9cV1bN3mQ5wE7rT9yU2iO4pA6sD8fG0hJ1:19000:0:99999:7:::",
				"root:[redacted]:19000:0:99999:7:::",
			],
			[
				"u:$y$j9T$9yIxjmcHKNbjHKnbA1zqJ.$Cwb0NyhB0oF5Rxmc1nUQkGz9bJ6JqW3tQn8yPzJ7Ox:1",
				"u:[redacted]:1",
			],
			[
				"web:$2y$05$c4WoMPo3SXsafkva.HHa6uXQZWr7oboPiC2bT/r7q1BB8I2s0BRqC",
				"web:[redacted]",
			],
			[
				"hash = $argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG",
				"hash = [redacted]",
			],
		] as const)
			expect(redact(text), text).toBe(expected);
	});

	test("text that only looks a little like these stays as it is", () => {
		for (const text of [
			'echo "$1$2" "$5" $$HOME ${PATH}',
			"cost: $5$ per month",
			"PrivateKeyFile=/etc/wireguard/key",
			"private_key_path: ./keys/id_ed25519",
			"the passphrase is asked on start",
			"upskilling=enabled",
			"Set a PSK in the router's settings.",
			'password: ""',
			// code that handles keys and passwords is read and edited like any other text
			"privateKey: string;",
			"privateKey: keys.privateKey(),",
			"privateKeyEnc: encrypt(dataKey, made, name),",
			"passphrase: passphrase || undefined,",
			"passphrase: z.string().max(1024).optional(),",
			'found.privateKey = "Paste the private key or choose a file.";',
			'CONV_PASSWORD_MESSAGE = "it has to be typed twice";',
		])
			expect(redact(text), text).toBe(text);
	});

	test("says what it took out", () => {
		const found = redactFinding(
			`password: "staple horse" url https://app:pw0rd1@db.lan PrivateKey = abcdEFGH12345678`,
		).found;
		expect(found).toEqual(["pw0rd1", "staple horse", "abcdEFGH12345678"]);
		expect(redactFinding("nothing here").found).toEqual([]);
	});
});

describe("redact: the names added later take nothing from the older ones", () => {
	test("a secret under an older name is hidden also where it stands behind a newer one", () => {
		for (const [text, secret] of [
			[
				"private_key: https://x.example.com/?token=abcdef123456",
				"abcdef123456",
			],
			["privateKey=id:password=hunter2222", "hunter2222"],
			["psk={password:abcd1234}", "abcd1234"],
			['private_key: "see ?token=abcdef123456"', "abcdef123456"],
			["passphrase: ask secret=zz-top-4411", "zz-top-4411"],
			["password:\n  swordfish99", "swordfish99"],
			["api_key = 'abcd1234' psk: none", "abcd1234"],
		] as const)
			expect(redact(text), text).not.toContain(secret);
	});

	test("a mark another scrubber left is no value", () => {
		for (const text of [
			"password: [secret removed: password]",
			'password: "[secret removed: password]"',
			"PrivateKey = [secret removed: private key]",
		])
			expect(redact(text), text).toBe(text);
	});

	test("a passphrase is not taken from the next line, nor from a word that describes it", () => {
		for (const text of [
			"Enter passphrase: \nIncorrect",
			"passphrase: required",
			"psk:\n  description",
		])
			expect(redact(text), text).toBe(text);
	});

	test("more ways a secret is written", () => {
		for (const [text, expected] of [
			["web:$apr1$aB3dEfGh$Zx9Qw8Er7Ty6Ui5Op4As3/ rest", "web:[redacted] rest"],
			[
				"auth=web:$$2y$$05$$c4WoMPo3SXsafkva.HHa6uXQZWr7oboPiC2bT/r7q1BB8I2s0BRqC",
				"auth=web:[redacted]",
			],
			[
				'"cfg":"PrivateKey = yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=\\nAddress = 10.0.0.2"',
				'"cfg":"PrivateKey = [redacted]\\nAddress = 10.0.0.2"',
			],
			[
				"[wifi-security]\npsk=correct horse battery\n",
				"[wifi-security]\npsk=[redacted]\n",
			],
			["wpa_passphrase=abc,def&ghi jkl", "wpa_passphrase=[redacted]"],
		] as const)
			expect(redact(text), text).toBe(expected);
	});

	test("lines that only look like a key file's stay", () => {
		for (const text of [
			"psk=$(cat /etc/psk)",
			"passphrase=read_passphrase()",
			"passphrase = args.passphrase or ''",
			"web:$apr1$",
		])
			expect(redact(text), text).toBe(text);
	});
});

describe("redact: more ways a secret is written", () => {
	test.each([
		["DB_PASS=s3cretpw", "DB_PASS=[redacted]"],
		["  db-pwd: s3cretpw", "  db-pwd: [redacted]"],
		["ENCRYPTION_KEY=9f8e7d6c5b4a39281706f5e4", "ENCRYPTION_KEY=[redacted]"],
		["AWS_ACCESS_KEY_ID=AKIAEXAMPLE1234567", "AWS_ACCESS_KEY_ID=[redacted]"],
		['{"db_pass": "s3cretpw"}', '{"db_pass": "[redacted]"}'],
		[
			"a:\n  password: |\n    first line\n    second line\n  b: 1",
			"a:\n  password: |\n    [redacted]\n    [redacted]\n  b: 1",
		],
		[
			"PrivateKey =\n  QUJDREVGR0hJSktMTU5PUFFSU1RVVldY\n",
			"PrivateKey =\n  [redacted]\n",
		],
		["login --password s3cretpw --yes", "login --password [redacted] --yes"],
		['login --password "s3 cret" now', 'login --password "[redacted]" now'],
		[
			"sshpass -p s3cretpw ssh user@neo-host",
			"sshpass -p [redacted] ssh user@neo-host",
		],
		["sshpass -p's3 cret' ssh x", "sshpass -p'[redacted]' ssh x"],
		["<password>s3cretpw</password>", "<password>[redacted]</password>"],
		[
			'"body": "{\\"password\\": \\"s3cretpw\\"}"',
			'"body": "{\\"password\\": \\"[redacted]\\"}"',
		],
		["curl -u user:s3cretpw https://x", "curl -u user:[redacted] https://x"],
		['curl --user "user:s3 cret" x', 'curl --user "user:[redacted]" x'],
		["mysql -ps3cretpw -u root", "mysql -p[redacted] -u root"],
	])("hides it: %s", (text, expected) => {
		expect(redact(text)).toBe(expected);
	});

	test.each([
		"db_passive: enabled",
		"ENCRYPTION_KEY_FILE=/etc/app/key",
		"mysql -p",
		"mysql -P 3306 -p",
		"ls -u a:b",
		"git push -u origin:main",
		"docker login --password-stdin",
		"psql --password -h neo-host",
		"login --password $PASSWORD",
		"<password></password>",
	])("leaves it: %s", (text) => {
		expect(redact(text)).toBe(text);
	});
});

describe("redact stays quick on long text", () => {
	const quick = (text: string, ms: number) => {
		const start = performance.now();
		redact(text);
		expect(performance.now() - start, text.slice(0, 24)).toBeLessThan(ms);
	};

	test("on 256 KiB without a space, and on 2 MiB of it", () => {
		for (const unit of [
			"a://b",
			'{"u":"https://ex1.example.com","n":1},',
			"a://b:",
			"x://y@",
			"password:",
			'password:"',
			"-----BEGIN ",
			"$6$",
			"$y$j9T$",
			"Authorization:",
			"Bearer ",
			"psk-",
			"password: |\n",
			"  password: |\n  ",
			"PrivateKey =\n",
			"--password ",
			"sshpass -p ",
			"<password>",
			'\\"password\\": \\"',
			"\\\\",
			"curl -u a",
			"mysql -p",
		]) {
			quick(unit.repeat(Math.ceil((256 * 1024) / unit.length)), 300);
			quick(unit.repeat(Math.ceil((2 * 1024 * 1024) / unit.length)), 2000);
		}
	});
});

describe("LineRedactor", () => {
	test("lines pass through, a partial line waits for its newline", () => {
		const r = new LineRedactor();
		expect(r.push("hello ")).toBe("");
		expect(r.push("world\nnext")).toBe("hello world\n");
		expect(r.flush()).toBe("next");
	});

	test("a PEM block split across chunks is removed", () => {
		const r = new LineRedactor();
		let out = "";
		const text = `start\n${PEM}\nend\n`;
		for (let i = 0; i < text.length; i += 7)
			out += r.push(text.slice(i, i + 7));
		out += r.flush();
		expect(out).toBe("start\n[redacted]\nend\n");
	});

	test("a secret pair split across chunks is redacted once the line is complete", () => {
		const r = new LineRedactor();
		const out = r.push("password=hun") + r.push("ter2hunter2\n");
		expect(out).toBe("password=[redacted]\n");
	});

	test("a very long line without a newline is released redacted", () => {
		const r = new LineRedactor();
		const out = r.push(
			`password=abcdef${"x".repeat(LineRedactor.MAX_PARTIAL)}`,
		);
		expect(out).toContain("password=[redacted]");
		expect(out).not.toContain("abcdef");
	});
});

describe("ValueRedactor", () => {
	test("a learned value is hidden wherever it appears, other text is kept", () => {
		const r = new ValueRedactor();
		r.learn(["neo-t-secret-value-1"]);
		expect(r.apply("db password is neo-t-secret-value-1!")).toBe(
			"db password is [redacted]!",
		);
		expect(r.apply("nothing here")).toBe("nothing here");
	});

	test("the dollar-doubled and the JSON-escaped forms are hidden too", () => {
		const r = new ValueRedactor();
		const value = 'pa$word "x" y';
		r.learn([value]);
		expect(r.apply(`a ${value} b`)).toBe("a [redacted] b");
		expect(r.apply(`a ${value.replaceAll("$", "$$$$")} b`)).toBe(
			"a [redacted] b",
		);
		expect(r.apply(`{"k":${JSON.stringify(value)}}`)).not.toContain("word");
	});

	test("a multi-line value is hidden line by line", () => {
		const r = new ValueRedactor();
		r.learn(["line-one-secret\nline-two-secret"]);
		expect(r.apply("x line-two-secret y")).toBe("x [redacted] y");
	});

	test("values shorter than four characters are not learned", () => {
		const r = new ValueRedactor();
		r.learn(["a", "ab", "abc", ""]);
		expect(r.apply("abc abc a")).toBe("abc abc a");
	});

	test("the longer of two overlapping values wins", () => {
		const r = new ValueRedactor();
		r.learn(["secret", "secret-long"]);
		expect(r.apply("x secret-long y")).toBe("x [redacted] y");
	});
});

describe("a secret that is only spoken of", () => {
	test("leaves what follows a key header a command names", () => {
		const script = "grep -- '-----BEGIN PRIVATE KEY-----' \"$f\"\necho done";
		expect(redact(script)).toBe(script);
		expect(
			redact("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n"),
		).not.toContain("MIIEvQ");
	});

	test("takes no word of the next line for a prompt's value", () => {
		const out = "Enter password:\nWelcome to the server";
		expect(redact(out)).toBe(out);
		expect(redact("password:\n  hunter22")).not.toContain("hunter22");
	});
});
