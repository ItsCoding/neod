import { describe, expect, test } from "vitest";
import { hidden } from "./hidden.js";

describe("what is read inside a machine", () => {
	test("keeps a normal log readable", () => {
		const log = [
			"Dec 27 10:00:01 web sshd[812]: Accepted publickey for user from 192.168.1.9 port 50022",
			"Dec 27 10:00:02 web nginx: 2026/12/27 [error] password authentication failed for user",
			"2026-12-27T10:00:03Z info token expired, asking for a new one",
			"session opened for user root by (uid=0)",
		].join("\n");
		expect(hidden(log)).toBe(log);
	});

	test("hides values by the name before them and by their shape", () => {
		const found = hidden(
			[
				"MYSQL_ROOT_PASSWORD: s3cretpw",
				"-----BEGIN OPENSSH PRIVATE KEY-----",
				"b3BlbnNzaC1rZXktdjEAAAAA",
				"-----END OPENSSH PRIVATE KEY-----",
				"postgres://app:s3cretpw@db/app",
				"root:$6$abcdefgh$0123456789012345678901234567890123456789012:19000:0:99999:7:::",
			].join("\n"),
		);
		expect(found).not.toMatch(/s3cretpw|b3BlbnNz|0123456789012345/);
	});

	test.each([
		"cat: /etc/passwd: Permission denied",
		"useradd: cannot lock /etc/passwd: File exists",
		"tee: /etc/passwd: Permission denied (os error 13)",
		"passwd:         files systemd",
		"PASS: test_login",
		"--- PASS: TestLogin (0.00s)",
		"passed=44 failed=2",
		"Bypass=off",
		"PrivateTmp=true",
		"PrivateNetwork=yes",
		"PasswordAuthentication: no",
		"max_tokens: 4096",
		"password_max_age=99999",
		"PWD=/root",
		"OLDPWD=/home/user",
		"commit 4f9c2b7e1a8d3c6f5b0e9a2d7c4f1b8e6a3d0c9f",
		"Digest: sha256:9b0c5a1f3e7d2c8b4a6f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b",
		"UUID=3f2b1c9a-7d4e-4a8b-9c1f-2e6d5b4a3c21 / ext4 defaults 0 1",
		"Dec 27 10:00:04 web app[9]: password: expired for user",
	])("leaves %s as it is", (line) => {
		expect(hidden(line)).toBe(line);
	});

	test("hides a value on its own line and leaves the same word elsewhere", () => {
		expect(
			hidden("user: admin\npassword: admin\nurl: http://admin.example.com/"),
		).toBe("user: admin\npassword: [redacted]\nurl: http://admin.example.com/");
		expect(hidden("password: expired\nsession expired for user")).toBe(
			"password: [redacted]\nsession expired for user",
		);
	});

	test.each([
		"SMTP_PASS=hunter22",
		"DB_PASSWORD=hunter22 # the main one",
		"DBPASS=hunter22",
		"MYSQL_PWD=hunter22",
		"clientSecret: hunter22",
		"apiKey: hunter22",
		"AWS_SECRET_ACCESS_KEY=hunter22",
		"auth_token = hunter22",
		"password=12345678",
		"pass: hunter22",
		'  "password": "hunter22",',
		"  - POSTGRES_PASSWORD=hunter22",
		"password:\n  hunter22",
		"connect: password=hunter22 host=db",
		"{user: app, password: hunter22}",
	])("hides the value of %s", (line) => {
		expect(hidden(line)).not.toMatch(/hunter22|12345678/);
	});

	test("reads a compose file through for the same value elsewhere", () => {
		const compose =
			"services:\n  db:\n    environment:\n      DB_PASSWORD: hunter22\n    command: start --with hunter22\n";
		expect(hidden(compose)).not.toContain("hunter22");
	});

	test("reads an env file with the wider names a compose file has", () => {
		expect(hidden("PRIVATE_THING=hunter22", "/srv/app/.env")).toBe(
			"PRIVATE_THING=[redacted]",
		);
	});
});
