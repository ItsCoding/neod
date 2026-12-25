import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
	isSecretFile,
	isSettingsFile,
	namesSecretFile,
	namesSecretPath,
	removeSecrets,
} from "./memory-secrets.js";

// Every secret here is made up while the test runs, out of pieces: a scanner that reads this file finds nothing.

const j = (...parts: string[]) => parts.join("");
const cycle = (alphabet: string, length: number) =>
	alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
const mixed = (n: number) => cycle("aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xYzZ", n);
const hex = (n: number) => cycle("0a1b2c3d4e5f6789", n);
const alpha = (n: number) => cycle("aBcDeFgHiJkLmNoPqRsTuVwXyZ", n);
const base32 = (n: number) => cycle("abcdefgh234567", n);
const bech = (n: number) => cycle("QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L", n);

/** A made-up password with letters, digits and a sign. */
const PW = j("Hu", "nter2", "!zQ");
/** A made-up opaque value without any vendor shape. */
const OPAQUE = j("q7Zr", "T2mX9b", "Lk4Vw8");

const vendors: Record<string, () => string> = {
	anthropic: () => j("sk-", "ant-api03-", mixed(93), "AA"),
	anthropicAdmin: () => j("sk-", "ant-admin01-", mixed(93), "AA"),
	anthropicOauth: () => j("sk-", "ant-oat01-", mixed(95)),
	openaiProject: () => j("sk-", "proj-", mixed(58), "T3Blbk", "FJ", mixed(58)),
	openaiService: () => j("sk-", "svcacct-", mixed(74)),
	openaiLegacy: () => j("sk-", mixed(20), "T3Blbk", "FJ", mixed(20)),
	openRouter: () => j("sk-", "or-v1-", hex(64)),
	githubPat: () => j("gh", "p_", mixed(36)),
	githubOauth: () => j("gh", "o_", mixed(36)),
	githubUser: () => j("gh", "u_", mixed(36)),
	githubServer: () => j("gh", "s_", mixed(36)),
	githubRefresh: () => j("gh", "r_", mixed(36)),
	githubStateless: () =>
		j(
			"gh",
			"s_",
			"12345_ey",
			"J",
			mixed(30),
			".ey",
			"J",
			mixed(300),
			".",
			mixed(90),
		),
	githubFineGrained: () => j("github", "_pat_", mixed(22), "_", mixed(59)),
	gitlabPat: () => j("gl", "pat-", mixed(20)),
	gitlabRoutable: () => j("gl", "pat-", mixed(40), ".01.", "1a2b3c4d5"),
	gitlabRunner: () => j("gl", "rt-", mixed(20)),
	gitlabDeploy: () => j("gl", "dt-", mixed(20)),
	gitlabTrigger: () => j("gl", "ptt-", hex(40)),
	gitlabRegistration: () => j("GR134", "8941", mixed(20)),
	npm: () => j("np", "m_", mixed(36)),
	pypi: () => j("pyp", "i-AgEIcHlwaS5vcmc", mixed(70)),
	slackBot: () => j("xo", "xb-", "1234567890-1234567890123-", mixed(24)),
	slackUser: () => j("xo", "xp-", "1234567890-1234567890-1234567890-", hex(32)),
	slackApp: () => j("xap", "p-1-A0B1C2D3E-1234567890123-", hex(64)),
	slackRefresh: () => j("xo", "xe-1-", bech(146)),
	slackWebhook: () =>
		j("https://hooks.sl", "ack.com/services/T00000000/B00000000/", mixed(24)),
	discordWebhook: () =>
		j("https://disc", "ord.com/api/webhooks/123456789012345678/", mixed(68)),
	discordBot: () => j("M", mixed(23), ".", mixed(6), ".", mixed(38)),
	telegram: () => j("123456789", ":", "AA", mixed(33)),
	googleApiKey: () => j("AI", "za", mixed(35)),
	googleAccess: () => j("ya", "29.", mixed(120)),
	googleRefresh: () => j("1/", "/0", mixed(100)),
	googleClientSecret: () => j("GOC", "SPX-", mixed(28)),
	awsAccessKeyId: () => j("AK", "IA", cycle("Q7ZXW2P4", 16)),
	awsSessionKeyId: () => j("AS", "IA", cycle("Q7ZXW2P4", 16)),
	stripeLive: () => j("sk_", "live_", mixed(24)),
	stripeRestricted: () => j("rk_", "test_", mixed(24)),
	stripeWebhook: () => j("wh", "sec_", mixed(32)),
	sendgrid: () => j("SG", ".", mixed(22), ".", mixed(43)),
	twilioKey: () => j("S", "K", hex(32)),
	cloudflareUser: () => j("cf", "ut_", mixed(48)),
	cloudflareAccount: () => j("cf", "at_", mixed(48)),
	cloudflareGlobal: () => j("cf", "k_", mixed(48)),
	cloudflareAccess: () => j("cf", "ast_", mixed(48)),
	cloudflareOrigin: () => j("v1.0", "-", hex(24), "-", hex(146)),
	cloudflareTunnel: () => j("eyJh", "Ijoi", mixed(150)),
	tailscaleAuth: () => j("tsk", "ey-auth-k", mixed(10), "CNTRL-", mixed(30)),
	tailscaleApi: () => j("tsk", "ey-api-k", mixed(10), "CNTRL-", mixed(30)),
	huggingFace: () => j("h", "f_", alpha(34)),
	huggingFaceOrg: () => j("api_", "org_", alpha(34)),
	digitalOceanPat: () => j("dop", "_v1_", hex(64)),
	digitalOceanOauth: () => j("doo", "_v1_", hex(64)),
	digitalOceanRefresh: () => j("dor", "_v1_", hex(64)),
	age: () => j("AGE-SECRET-", "KEY-1", bech(58)),
	neod: () => j("ne", "o_", base32(52)),
	jwt: () => j("ey", "J", mixed(20), ".ey", "J", mixed(40), ".", mixed(43)),
};

const pemBegin = (label: string) => j("-----BEGIN ", label, "-----");
const pemEnd = (label: string) => j("-----END ", label, "-----");
const BODY = [
	j("b3BlbnNzaC1r", mixed(52)),
	j("QyNTUxOQAAAC", mixed(52)),
	j("AAAEDxm", mixed(30), "=="),
];
const pem = (label: string, eol = "\n") =>
	[pemBegin(label), ...BODY, pemEnd(label)].join(eol);

type Kind = "private key" | "token" | "password" | "connection" | "cookie";

interface Case {
	name: string;
	text: string;
	secrets: string[];
	kind: Kind;
	keep?: string[];
}

const c = (
	name: string,
	text: string,
	secrets: string | string[],
	kind: Kind,
	keep: string[] = [],
): Case => ({
	name,
	text,
	secrets: Array.isArray(secrets) ? secrets : [secrets],
	kind,
	keep,
});

const pemCases: Case[] = [
	c("OpenSSH block", pem("OPENSSH PRIVATE KEY"), BODY, "private key"),
	c(
		"RSA block with text around it",
		`here\n${pem("RSA PRIVATE KEY")}\nand after`,
		BODY,
		"private key",
		["here", "and after"],
	),
	c("EC block", pem("EC PRIVATE KEY"), BODY, "private key"),
	c("encrypted block", pem("ENCRYPTED PRIVATE KEY"), BODY, "private key"),
	c("PGP block", pem("PGP PRIVATE KEY BLOCK"), BODY, "private key"),
	c(
		"cut off at the end of the text",
		`$ head -3 key\n${pemBegin("PRIVATE KEY")}\n${BODY[0]}\n${BODY[1]}`,
		BODY.slice(0, 2),
		"private key",
		["head -3 key"],
	),
	c(
		"newlines written as two characters in JSON",
		JSON.stringify({ private_key: pem("PRIVATE KEY"), id: "7" }),
		BODY,
		"private key",
		['"id":"7"'],
	),
	c(
		"cut off inside JSON",
		`{"k":"${pemBegin("PRIVATE KEY")}\\n${BODY[0]}\\n${BODY[1]}`,
		BODY.slice(0, 2),
		"private key",
	),
	c(
		"lines of a diff",
		pem("OPENSSH PRIVATE KEY")
			.split("\n")
			.map((line) => `+${line}`)
			.join("\n"),
		BODY,
		"private key",
	),
	c("Windows line ends", pem("RSA PRIVATE KEY", "\r\n"), BODY, "private key"),
	c(
		"end line without a begin line (tail of a key file)",
		`$ tail -n 3 id\n${BODY[1]}\n${BODY[2]}\n${pemEnd("OPENSSH PRIVATE KEY")}\n$ ls`,
		[BODY[1] as string, BODY[2] as string],
		"private key",
		["$ ls"],
	),
	c(
		"SSH2 style markers",
		`---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\n${BODY[0]}\n---- END SSH2 ENCRYPTED PRIVATE KEY ----`,
		BODY[0] as string,
		"private key",
	),
	c(
		"PuTTY key file",
		`PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\n${BODY[0]}\nPrivate-MAC: ${hex(64)}\nnext`,
		BODY[0] as string,
		"private key",
		["next"],
	),
];

const vendorCases: Case[] = Object.entries(vendors).map(([name, make]) => {
	const value = make();
	return c(
		`vendor ${name}`,
		`I ran it with ${value} and it worked`,
		value,
		"token",
		["I ran it with", "and it worked"],
	);
});

const AWS_SECRET = j("wJalrXUtnFEMI/K7MD", "ENG+bPxRfiCYzz9Q8k3TmV");
const TWILIO_AUTH = hex(32);

const labelled: Case[] = [
	c("env", `DB_PASSWORD=${PW}`, PW, "password", ["DB_PASSWORD="]),
	c("env export, double quotes", `export API_KEY="${OPAQUE}"`, OPAQUE, "token"),
	c("env single quotes", `SMTP_PASS='${PW}'`, PW, "password"),
	c("env secret key", `SECRET_KEY=${OPAQUE}`, OPAQUE, "token"),
	c("env with _KEY", `APP_ENCRYPTION_KEY=${OPAQUE}`, OPAQUE, "token"),
	c("env PAT", `GH_PAT=${OPAQUE}`, OPAQUE, "token"),
	c(
		"env password with ; and &",
		`DB_PASSWORD=ab;${OPAQUE}&zz`,
		OPAQUE,
		"password",
	),
	c(
		"env password starting with $",
		`PASSWORD=$ecretPa55w`,
		"ecretPa55w",
		"password",
	),
	c(
		"YAML",
		`services:\n  db:\n    password: ${PW}\n    port: 5432`,
		PW,
		"password",
		["port: 5432"],
	),
	c(
		"YAML block scalar",
		`password: |\n  ${PW}\n  ${OPAQUE}\nuser: a`,
		[PW, OPAQUE],
		"password",
		["user: a"],
	),
	c(
		"YAML value on the next line",
		`password:\n  ${PW}\nuser: a`,
		PW,
		"password",
		["user: a"],
	),
	c("label alone, value below", `Passwort:\n${PW}`, PW, "password"),
	c("JSON", `{"client_secret": "${OPAQUE}", "n": 1}`, OPAQUE, "token", [
		'"n": 1',
	]),
	c("JSON without spaces", `{"apiKey":"${OPAQUE}"}`, OPAQUE, "token"),
	c(
		"JSON inside a string",
		JSON.stringify({ body: JSON.stringify({ password: PW }) }),
		PW,
		"password",
	),
	c("TOML", `[auth]\ntoken = "${OPAQUE}"`, OPAQUE, "token"),
	c("INI", `[db]\npasswd = ${PW}`, PW, "password"),
	c("flag with a space", `tool --password ${PW} --verbose`, PW, "password", [
		"--verbose",
	]),
	c("flag with =", `tool --password=${PW}`, PW, "password"),
	c("flag token", `cli login --token ${OPAQUE}`, OPAQUE, "token"),
	c("flag api-key", `cli --api-key '${OPAQUE}' run`, OPAQUE, "token", ["run"]),
	c(
		"flag over a line continuation",
		`cli --password \\\n  ${PW}`,
		PW,
		"password",
	),
	c("mysql -p", `mysql -u root -p${PW} shop`, PW, "password", [
		"mysql -u root",
		"shop",
	]),
	c(
		"mysqldump -p quoted",
		`mysqldump -h db -p'${PW}' shop > a.sql`,
		PW,
		"password",
	),
	c("sshpass -p", `sshpass -p '${PW}' ssh user@neo-host`, PW, "password", [
		"user@neo-host",
	]),
	c(
		"docker login -p",
		`docker login -u user -p ${OPAQUE} example.com`,
		OPAQUE,
		"password",
	),
	c("curl -u", `curl -u admin:${PW} https://example.com/x`, PW, "password", [
		"https://example.com/x",
	]),
	c("PGPASSWORD", `PGPASSWORD=${PW} psql -h db`, PW, "password", [
		"psql -h db",
	]),
	c("echo into sudo", `echo '${PW}' | sudo -S apt update`, PW, "password"),
	c("echo into chpasswd", `echo "root:${PW}" | chpasswd`, PW, "password"),
	c("German Passwort", `Passwort: ${PW}`, PW, "password"),
	c("German Kennwort", `Kennwort = ${PW}`, PW, "password"),
	c("German compound", `WLAN-Passwort: ${PW}`, PW, "password"),
	c("German Zugangsdaten", `Zugangsdaten: admin / ${PW}`, PW, "password"),
	c("German sentence", `Das Passwort ist ${PW}, bitte merken`, PW, "password"),
	c("German sentence lautet", `Das Kennwort lautet: ${PW}`, PW, "password"),
	c("English sentence", `the password is ${PW} for now`, PW, "password"),
	c("label without a colon", `Passwort ${PW}`, PW, "password"),
	c(
		"passphrase of words",
		`passphrase: correct horse battery staple`,
		"battery",
		"password",
	),
	c("Markdown bold", `**Password:** ${PW}`, PW, "password"),
	c("Markdown bold, colon outside", `**Passwort**: ${PW}`, PW, "password"),
	c(
		"Markdown table",
		`| Name | Value |\n|---|---|\n| Password | ${PW} |`,
		PW,
		"password",
	),
	c(
		"Markdown table column",
		`| User | Password | Note |\n|---|---|---|\n| admin | ${PW} | x |`,
		PW,
		"password",
		["admin"],
	),
	c("Markdown code", `- API key: \`${OPAQUE}\``, OPAQUE, "token"),
	c("Markdown code label", `\`token\`: \`${OPAQUE}\``, OPAQUE, "token"),
	c("two-word label", `Client Secret: ${OPAQUE}`, OPAQUE, "token"),
	c("upper case label", `PASSWORD: ${PW}`, PW, "password"),
	c("spaces around =", `api_key    =    ${OPAQUE}`, OPAQUE, "token"),
	c("arrow", `'password' => '${PW}',`, PW, "password"),
	c("walrus", `token := "${OPAQUE}"`, OPAQUE, "token"),
	c("comparison with a literal", `if (password === "${PW}") {`, PW, "password"),
	c("string literal in code", `const password = "${PW}";`, PW, "password", [
		"const password",
	]),
	c(
		"Python keyword argument",
		`connect(user="a", password="${PW}")`,
		PW,
		"password",
	),
	c("Authorization Bearer", `Authorization: Bearer ${OPAQUE}`, OPAQUE, "token"),
	c(
		"Authorization Basic",
		`authorization: basic ${j("dXNlcjpo", "dW50ZXIy")}`,
		j("dXNlcjpo", "dW50ZXIy"),
		"token",
	),
	c("Authorization bare", `Authorization: ${OPAQUE}`, OPAQUE, "token"),
	c(
		"curl header keeps the address",
		`curl -H "Authorization: token ${OPAQUE}" https://example.com/api`,
		OPAQUE,
		"token",
		["https://example.com/api"],
	),
	c(
		"Digest header",
		`Authorization: Digest username="a", nonce="${OPAQUE}", response="${hex(32)}"`,
		[OPAQUE, hex(32)],
		"token",
	),
	c(
		"Proxy-Authorization",
		`Proxy-Authorization: Basic ${OPAQUE}`,
		OPAQUE,
		"token",
	),
	c("Bearer alone", `send Bearer ${OPAQUE} with it`, OPAQUE, "token"),
	c("header in JSON", `{"Authorization": "Bearer ${OPAQUE}"}`, OPAQUE, "token"),
	c("X-Api-Key", `X-Api-Key: ${OPAQUE}`, OPAQUE, "token"),
	c(
		"Cookie header",
		`Cookie: sid=${OPAQUE}; theme=${PW}`,
		[OPAQUE, PW],
		"cookie",
	),
	c(
		"Set-Cookie header",
		`< Set-Cookie: id=${OPAQUE}; Path=/; HttpOnly`,
		OPAQUE,
		"cookie",
	),
	c(
		"curl -H cookie",
		`curl -H 'Cookie: sid=${OPAQUE}' https://example.com`,
		OPAQUE,
		"cookie",
		["https://example.com"],
	),
	c(
		"curl -b",
		`curl -b 'sid=${OPAQUE}' https://example.com`,
		OPAQUE,
		"cookie",
		["https://example.com"],
	),
	c("neod session cookie", `__Host-neo_session=${OPAQUE}`, OPAQUE, "cookie"),
	c(
		"cookie file line",
		`.example.com\tTRUE\t/\tTRUE\t1893456000\tsid\t${OPAQUE}`,
		OPAQUE,
		"cookie",
	),
	c("postgres URL", `postgres://app:${PW}@db:5432/shop`, PW, "connection", [
		"postgres://",
		"db:5432/shop",
	]),
	c(
		"mongodb srv",
		`mongodb+srv://u:${OPAQUE}@a.example.com/x`,
		OPAQUE,
		"connection",
	),
	c(
		"redis without user",
		`redis://:${OPAQUE}@192.168.1.5:6379`,
		OPAQUE,
		"connection",
	),
	c(
		"password with @ and /",
		`amqp://u:pa/ss@${OPAQUE}@host/v`,
		OPAQUE,
		"connection",
	),
	c(
		"e-mail as user name",
		`smtp://me@example.com:${PW}@mail.example.com`,
		PW,
		"connection",
	),
	c(
		"token as user info",
		`git clone https://${OPAQUE}@example.com/a.git`,
		OPAQUE,
		"connection",
	),
	c("URL query", `GET /cb?access_token=${OPAQUE}&page=2`, OPAQUE, "token", [
		"&page=2",
	]),
	c(
		"signed URL",
		`https://example.com/f?X-Amz-Signature=${hex(64)}&a=1`,
		hex(64),
		"token",
		["&a=1"],
	),
	c(
		"URL-encoded pair",
		`redirect=%2Fx%3Fpassword%3D${OPAQUE}%26a%3D1`,
		OPAQUE,
		"password",
	),
	c("URL-encoded colon", `q=token%3A${OPAQUE}`, OPAQUE, "token"),
	c(
		"netrc",
		`machine example.com login user password ${OPAQUE}`,
		OPAQUE,
		"password",
	),
	c("pgpass line", `db.example.com:5432:shop:app:${PW}`, PW, "password"),
	c("PowerShell env", `$env:API_TOKEN = "${OPAQUE}"`, OPAQUE, "token"),
	c(
		"PowerShell secure string",
		`ConvertTo-SecureString "${PW}" -AsPlainText -Force`,
		PW,
		"password",
	),
	c("XML element", `<password>${PW}</password>`, PW, "password", [
		"</password>",
	]),
	c("HTML entities", `&quot;password&quot;: &quot;${PW}&quot;`, PW, "password"),
	c(
		"docker config auth",
		`{"auths":{"example.com":{"auth":"${OPAQUE}"}}}`,
		OPAQUE,
		"token",
	),
	c(
		"Kubernetes secret",
		`kind: Secret\nmetadata:\n  name: a\ndata:\n  user: ${j("dXNl", "cg==")}\n  blob: ${OPAQUE}\ntype: Opaque`,
		OPAQUE,
		"token",
		["type: Opaque"],
	),
	c(
		"Azure storage string",
		`DefaultEndpointsProtocol=https;AccountName=a;AccountKey=${OPAQUE}==;`,
		OPAQUE,
		"token",
		["AccountName=a"],
	),
	c(
		"SQL connection string",
		`Server=db;User Id=sa;Password=${PW};Encrypt=true`,
		PW,
		"password",
		["Server=db"],
	),
	c("ODBC Pwd", `Driver=x;Uid=sa;Pwd=${PW};`, PW, "password"),
	c(
		"AWS secret, labelled",
		`aws_secret_access_key = ${AWS_SECRET}`,
		AWS_SECRET,
		"token",
	),
	c(
		"AWS secret beside the key id, no label",
		`${vendors.awsAccessKeyId?.()},${AWS_SECRET}`,
		AWS_SECRET,
		"token",
	),
	c(
		"Twilio auth token beside the account id",
		`${j("A", "C", hex(32))} ${TWILIO_AUTH.split("").reverse().join("")}`,
		TWILIO_AUTH.split("").reverse().join(""),
		"token",
	),
	c(
		"legacy Cloudflare token, labelled",
		`CF_API_TOKEN=${mixed(40)}`,
		mixed(40),
		"token",
	),
	c(
		"GitHub token as an env value",
		`GITHUB_TOKEN=${vendors.githubPat?.()}`,
		vendors.githubPat?.() ?? "",
		"token",
	),
	c(
		"vendor token in a diff line",
		`+const k = "${vendors.stripeLive?.()}";`,
		vendors.stripeLive?.() ?? "",
		"token",
	),
	c(
		"diff line with a password",
		`-  "password": "${PW}",\n+  "password": "${OPAQUE}",`,
		[PW, OPAQUE],
		"password",
	),
	c(
		"Windows line ends",
		`user=a\r\npassword=${PW}\r\nport=1\r\n`,
		PW,
		"password",
		["\r\nport=1\r\n"],
	),
	c("old Mac line ends", `user=a\rpassword=${PW}\rport=1`, PW, "password", [
		"port=1",
	]),
	c(
		"colour codes between label and value",
		`\x1b[1mpassword\x1b[0m: \x1b[32m${PW}\x1b[0m`,
		PW,
		"password",
	),
	c(
		"colour codes inside a token",
		`match: ${j("gh", "p_")}\x1b[01;31m\x1b[K${mixed(18)}\x1b[m\x1b[K${mixed(18)}`,
		mixed(18),
		"token",
	),
	c(
		"colour codes written out in JSON",
		`"out":"\\u001b[36mtoken\\u001b[0m=\\u001b[1m${OPAQUE}\\u001b[0m"`,
		OPAQUE,
		"token",
	),
	c(
		"zero-width space inside a token",
		`${j("gh", "p_")}${mixed(10)}\u200b${mixed(26)}`,
		mixed(26),
		"token",
	),
	c(
		"several in one line",
		`a=1 password=${PW} token=${OPAQUE} b=2`,
		[PW, OPAQUE],
		"password",
		["a=1", "b=2"],
	),
	c(
		"two vendor tokens in one line",
		`${vendors.npm?.()} ${vendors.neod?.()}`,
		[vendors.npm?.() ?? "", vendors.neod?.() ?? ""],
		"token",
	),
	c(
		"at the start of the text",
		`${vendors.githubPat?.()} is mine`,
		vendors.githubPat?.() ?? "",
		"token",
		[" is mine"],
	),
	c(
		"at the end of the text",
		`mine is ${vendors.neod?.()}`,
		vendors.neod?.() ?? "",
		"token",
		["mine is "],
	),
	c("very long value", `token=${mixed(200_000)}`, mixed(40), "token"),
	c(
		"quoted value with spaces",
		`password: "my ${PW} phrase"`,
		["phrase", PW],
		"password",
	),
	c(
		"quoted value with an escaped quote",
		`"password": "ab\\"${OPAQUE}"`,
		OPAQUE,
		"password",
	),
	c("short weak password", `password=changeme`, "changeme", "password"),
	c("digits as password", `password: 12345678`, "12345678", "password"),
	c(
		"password equal to the label",
		`PASSWORD=password`,
		"=password",
		"password",
	),
	c(
		"Telegram address",
		`https://api.telegram.org/bot${vendors.telegram?.()}/getMe`,
		vendors.telegram?.() ?? "",
		"token",
		["/getMe"],
	),
	c(
		"token after %3D",
		`x%3D${vendors.githubPat?.()}`,
		vendors.githubPat?.() ?? "",
		"token",
	),
	c(
		"token after a written-out newline",
		`"a\\n${vendors.awsAccessKeyId?.()}\\nb"`,
		vendors.awsAccessKeyId?.() ?? "",
		"token",
	),
	c(
		"token glued into a longer word",
		`prefix_${vendors.githubPat?.()}_suffix`,
		vendors.githubPat?.() ?? "",
		"token",
	),
];

const attacked: Case[] = [
	c(
		"token continued with a backslash",
		`API_TOKEN=${OPAQUE.slice(0, 6)}\\\n${OPAQUE.slice(6)}`,
		OPAQUE.slice(6),
		"token",
	),
	c("doubled quotes", `password=''${PW}''`, PW, "password"),
	c(
		"joined literals",
		`password = "${PW.slice(0, 4)}" + "${PW.slice(4)}"`,
		PW.slice(4),
		"password",
	),
	c(
		"fallback literal",
		`const password = process.env.PW ?? "${PW}";`,
		PW,
		"password",
	),
	c("typed literal", `const password: string = "${PW}";`, PW, "password"),
	c(
		"URL-encoded address",
		`u=postgres%3A%2F%2Fapp%3A${encodeURIComponent(PW)}%40db`,
		encodeURIComponent(PW),
		"connection",
	),
	c(
		"key id glued to text",
		`xx${j("AK", "IA", "Q7ZXW2P4Q7ZXW2P4")}`,
		"Q7ZXW2P4Q7ZXW2P4",
		"token",
	),
	c("login code", `Login code: ${OPAQUE}`, OPAQUE, "token"),
	c("bare key with a random value", `key: ${OPAQUE}`, OPAQUE, "token"),
	c("French label", `mot de passe: ${PW}`, PW, "password"),
	c("Spanish label", `contraseña: ${PW}`, PW, "password"),
	c("one last word", "the password is swordfish", "swordfish", "password"),
	c("use as the password", `use ${PW} as the password`, PW, "password"),
	c(
		"password for someone",
		`password for the admin user: ${PW}`,
		PW,
		"password",
	),
	c(
		"German, words between",
		`mein Passwort für den Router ist ${PW}`,
		PW,
		"password",
	),
	c("token to", `set the token to ${OPAQUE}`, OPAQUE, "token"),
	c("CSV column", `name,password\nuser,${PW}`, PW, "password"),
	c(
		"SQL identified by",
		`CREATE USER a IDENTIFIED BY '${PW}';`,
		PW,
		"password",
	),
	c(
		"SQL insert",
		`INSERT INTO users (name, password) VALUES ('a', '${PW}');`,
		PW,
		"password",
	),
	c("setter call", `client.setPassword("${PW}")`, PW, "password"),
	c("getenv default", `os.getenv("API_KEY", "${OPAQUE}")`, OPAQUE, "token"),
	c("PHP define", `define('DB_PASSWORD', '${PW}');`, PW, "password"),
	c("call-like env value", "PASSWORD=ab.cd(e)", "ab.cd(e)", "password"),
	c("dotted YAML value", "password: Xy.zzy", "Xy.zzy", "password"),
	c(
		"name and value lines",
		`- name: DB_PASSWORD\n  value: ${PW}`,
		PW,
		"password",
	),
	c(
		"name and value in JSON",
		`{"name":"API_TOKEN","value":"${OPAQUE}"}`,
		OPAQUE,
		"token",
	),
	c("useradd -p", `useradd -p ${PW} a`, PW, "password"),
	c("zip -P", `zip -P ${PW} a.zip b`, PW, "password"),
	c("smbclient -U", `smbclient //h/s -U a%${PW}`, PW, "password"),
	c("openssl -k", `openssl enc -aes-256-cbc -k ${PW}`, PW, "password"),
	c("net use", `net use Z: \\\\srv\\share ${PW} /user:a`, PW, "password"),
	c("vault login", `vault login ${OPAQUE}`, OPAQUE, "password"),
	c("gh secret set", `gh secret set X --body ${OPAQUE}`, OPAQUE, "password"),
	c("echo into a token file", `echo ${OPAQUE} > ~/.token`, OPAQUE, "password"),
	c("wpa_passphrase", `wpa_passphrase MyNet ${PW}`, PW, "password"),
	c(
		"long digits as token",
		"token=1234567890123456",
		"1234567890123456",
		"token",
	),
	c("value in angle brackets", `password=<${PW}>`, PW, "password"),
	c("value like a path", "api_key=/abc/def/ghi", "/abc/def/ghi", "token"),
	c("full-width colon", `Passwort：${PW}`, PW, "password"),
	c(
		"table without outer pipes",
		`Name | Password\n--- | ---\nadmin | ${PW}`,
		PW,
		"password",
	),
	c(
		"heading, then the value",
		`## API Token\n\n\`${OPAQUE}\``,
		OPAQUE,
		"token",
	),
	c("dash after the label", `Password - ${PW}`, PW, "password"),
	c("two words on an env line", `DB_PASSWORD=abc ${PW}`, PW, "password"),
	c(
		"unknown Authorization scheme",
		`Authorization: Klingon ${OPAQUE}`,
		OPAQUE,
		"token",
	),
	c(
		"Basic alone",
		`use Basic ${j("YWRtaW46SHVu", "dGVyMiF6UQ==")}`,
		j("YWRtaW46SHVu", "dGVyMiF6UQ=="),
		"token",
	),
	c(
		"JSON list",
		`"passwords": ["${PW}", "${OPAQUE}"]`,
		[PW, OPAQUE],
		"password",
	),
	c("YAML list", `tokens:\n  - ${OPAQUE}\n  - ${OPAQUE}z`, OPAQUE, "token"),
];

attacked.push(
	c(
		"spaces in a quoted pair",
		`docker run -e "DB_PASSWORD=abc ${PW} end" img`,
		[PW, " end"],
		"password",
		["img"],
	),
	c(
		"quoted value over two lines",
		`export APP_SECRET="${OPAQUE}\n${PW}"\necho ok`,
		[OPAQUE, PW],
		"token",
		["echo ok"],
	),
	c(
		"exported value that looks like a call",
		"export DB_PASSWORD=ab.cd(e)",
		"ab.cd(e)",
		"password",
	),
	c(
		"flag value that looks like a call",
		"tool --password=ab.cd(e)",
		"ab.cd(e)",
		"password",
	),
	c(
		"ini value that looks like a call",
		"[db]\npassword=ab.cd(e)",
		"ab.cd(e)",
		"password",
	),
	c(
		"curl -u with the key as user",
		`curl -u ${OPAQUE}: https://example.com`,
		OPAQUE,
		"password",
	),
);

attacked.push(
	c("table drawn with box lines", `│ password │ ${PW} │`, PW, "password"),
	c("token is now", `the token is now ${OPAQUE}.`, OPAQUE, "token"),
);

const secretCases = [...attacked, ...pemCases, ...vendorCases, ...labelled];

const harmless: [string, string][] = [
	["commit id", "commit 9f9331ae4c2b7d6e8a1f0b3c5d7e9f1a2b4c6d8e"],
	["short commit ids", "b65439a7 chore: x\nad87d941 test: y"],
	["UUID", "id: 550e8400-e29b-41d4-a716-446655440000"],
	[
		"SHA-256 checksum",
		`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  a.iso`,
	],
	["image digest", `FROM debian@sha256:${hex(64)}`],
	["lock file integrity", `integrity: sha512-${mixed(86)}==`],
	["file hash in JSON", `{"hash":"${hex(32)}","path":"a/b"}`],
	["base64 picture name", "![](/media/aGVsbG8gd29ybGQgdGhpcw==.png)"],
	[
		"data picture",
		"<img src='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE='>",
	],
	[
		"angle placeholder",
		"curl -H 'Authorization: Bearer <token>' https://example.com",
	],
	["xxx placeholder", "API_KEY=xxxxxxxx"],
	["star placeholder", "password: ********"],
	["dollar placeholder", "Authorization: Bearer $TOKEN"],
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the text under test is a template
	["braces placeholder", "API_KEY=${API_KEY}"],
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the text under test is a template
	["placeholder in a URL", "postgres://user:${DB_PASSWORD}@db:5432/x"],
	["upper case placeholder URL", "postgres://USER:PASSWORD@HOST:5432/db"],
	["process.env", "const key = process.env.API_KEY;"],
	["process.env in an object", "apiKey: process.env.ANTHROPIC_API_KEY,"],
	["your-api-key", "API_KEY=your-api-key"],
	["your token here", 'token: "your_token_here"'],
	["template braces", "password: {{ .Values.password }}"],
	["windows variable", "set TOKEN=%MY_TOKEN%"],
	["code assignment", "const password = input.value"],
	["code call", "const token = await getToken();"],
	[
		"code element",
		'const passwordInput = document.getElementById("password");',
	],
	[
		"type annotation",
		"interface A {\n  password: string;\n  token?: string | null;\n}",
	],
	["zod schema", "password: z.string().min(8),"],
	["this assignment", "this.token = token;"],
	[
		"object shorthand",
		"const body = { username: name, password: userPassword };",
	],
	["request body", "const password = req.body.password;"],
	["python input", 'password = getpass.getpass("Password: ")'],
	["python environ", 'token = os.environ["TOKEN"]'],
	[
		"function signature",
		"function resetPassword(userId: string): Promise<void>",
	],
	["comparison of variables", "if (password !== confirmPassword) return;"],
	["password length", "if (password.length >= 8) ok();"],
	["import line", "import { Token } from './token.js';"],
	[
		"html field",
		'<input type="password" name="password" autocomplete="current-password" />',
	],
	["English prose", "the password is wrong"],
	["German prose", "Token abgelaufen"],
	["German sentence", "Das Passwort ist falsch, bitte erneut versuchen."],
	["error text", "error: invalid token"],
	["request text", "Please enter your password."],
	[
		"explanation",
		"We rotate the API key every month and store the token in the settings.",
	],
	["status word", "Token: expired"],
	["bearer prose", "Bearer token authentication is required"],
	["cookie prose", "Cookie: we use them to keep you signed in"],
	["token counts", "max_tokens: 4096\ninput_tokens=1234 output_tokens=56"],
	["token type", '{"token_type": "Bearer", "expires_in": 3600}'],
	["secret file path", "TOKEN_FILE=/run/secrets/token"],
	["password from stdin", "docker login --username user --password-stdin"],
	["secret name", "secretName: my-tls-cert"],
	["password rule", "password_min_length = 8"],
	["working directory", "PWD=/home/user/project\nOLDPWD=/home/user"],
	["mkdir -p", "mkdir -p /srv/data && ssh -p 22 user@example.com"],
	["scp address", "git@github.com:user/repo.git"],
	["e-mail", "write to user@example.com"],
	["URL with a port", "http://192.168.1.5:3000/path?page=2"],
	[
		"minified JSON with URL and e-mail",
		'{"url":"http://neo-host:3000","mail":"user@example.com"}',
	],
	[
		"css classes",
		"sk-spinner-wave-container-element-large task-master-config-default-value",
	],
	["npm variable", "npm_config_registry=https://registry.npmjs.org/"],
	[
		"certificate",
		`${pemBegin("CERTIFICATE")}\nMIIB${mixed(60)}\n${pemEnd("CERTIFICATE")}`,
	],
	[
		"public key",
		`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${mixed(43)} user@neo-host`,
	],
	[
		"key prefix prose",
		"AWS access key ids start with AKIA and GitHub ones with ghp_.",
	],
	["command substitution", "TOKEN=$(gh auth token)"],
	["compiler output", "src/a.ts:12:34: error TS2322: nope"],
	["test summary", "pass: 12, fail: 0, skipped: 3"],
	["tokenizer", "tokenizer: bert-base-uncased"],
	[
		"diff of code",
		"+  const token = tokens.authenticate(header);\n-  let secret: SecretStore;",
	],
	["ternary", 'return ok ? "pass" : "fail";'],
	[
		"storage key constant",
		'const THEME_KEY = "neo.theme";\nexport const ITEMS_KEY = ["drop", "items"] as const;',
	],
	[
		"kind of sign-in",
		'if (route.auth !== "forward") auth: "forward" | "none";',
	],
	["kind comparison", 'if (token.kind !== "drop-upload") return;'],
	[
		"arrow in a type",
		"\tsecretsOf: (row) => string[];\n\ttoken: (sessionId: string) => void;",
	],
	[
		"generic type",
		"export type ApiTokenState = z.infer<typeof ApiTokenState>;\nsecrets: Record<string, string>;",
	],
	[
		"JSX braces",
		"<Wizard sessionId={sessionId} password={password.value} appKey={params.key} />",
	],
	["call with an object", "privateKey: keys.privateOf({ ...row }),"],
	["index access", "sessionId: m[2] as string,"],
	[
		"type annotation in parameters",
		"const expiryText = (token: ApiTokenView) => text;",
	],
	["object with a variable", "set({ totpLastStep: step })"],
	[
		"template of variables",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the text under test is a template
		"const token = `${id}:${v.size}`;\nauthorization: `Bearer ${config.token}`,",
	],
	[
		"prompt in a shell script",
		"read -rsp 'Repository password: ' RESTIC_PASSWORD; export RESTIC_PASSWORD",
	],
	["prose with pass", "// Second pass: down."],
	[
		"prose about passwords",
		"Refused before the default login. A password that was changed on the server",
	],
	[
		"variable with a path",
		"NEO_CLOUDFLARED_TOKEN=$NEO_CLOUDFLARED_DIR/tunnel.token",
	],
	[
		"Caddy placeholder",
		'"api_token": "{file./var/lib/neo-gateway/caddy/cf-dns-token}"',
	],
	[
		"python keyword argument from the environment",
		'client = Client(\n    token=os.environ["TOKEN"],\n)',
	],
	["search for a label", 'grep "password=" app.log'],
	["size constant", "const PASSWORD_MAX_BYTES = 1023;"],
	["fetch option", 'credentials: "same-origin",'],
	[
		"an already removed text",
		"password: [secret removed: password]\n[secret removed: token]",
	],
];

describe("removeSecrets", () => {
	test("has enough cases", () => {
		expect(secretCases.length).toBeGreaterThanOrEqual(80);
		expect(harmless.length).toBeGreaterThanOrEqual(40);
	});

	test.each(secretCases)("removes: $name", ({ text, secrets, kind, keep }) => {
		const result = removeSecrets(text);
		for (const secret of secrets) expect(result.text).not.toContain(secret);
		expect(result.removed).toBeGreaterThan(0);
		expect(result.text).toContain(`[secret removed: ${kind}]`);
		for (const rest of keep ?? []) expect(result.text).toContain(rest);
		expect(removeSecrets(result.text)).toEqual({
			text: result.text,
			removed: 0,
		});
	});

	test.each(harmless)("keeps: %s", (_name, text) => {
		expect(removeSecrets(text)).toEqual({ text, removed: 0 });
	});

	test("counts every secret", () => {
		expect(removeSecrets(`password=${PW}\ntoken=${OPAQUE}\nok=1`).removed).toBe(
			2,
		);
	});

	test("gives one mark for one secret that two rules see", () => {
		expect(removeSecrets(`GITHUB_TOKEN=${vendors.githubPat?.()}`).text).toBe(
			"GITHUB_TOKEN=[secret removed: token]",
		);
	});
});

/** A small seeded generator, so that a failure can be repeated. */
function random(seed: number) {
	let state = seed;
	return (below: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % below;
	};
}

const WORDS = [
	"run",
	"the",
	"build",
	"and",
	"then",
	"open",
	"port",
	"8080",
	"value",
	"config",
	"file",
	"server",
	"ok",
	"=",
	":",
	",",
	'"',
	"'",
	"(",
	")",
	"{",
	"}",
	"|",
	"password",
	"token",
	"https://example.com",
	"--help",
];
const GLUE = [
	" ",
	" ",
	"\n",
	"\r\n",
	"\t",
	"=",
	": ",
	'"',
	"'",
	"`",
	"(",
	"%3D",
	"\\n",
	">",
	";",
];

describe("removeSecrets, random placement", () => {
	test.each(Object.entries(vendors))(
		"a %s token never survives",
		(_name, make) => {
			const token = make();
			const pick = random(token.length * 31 + token.charCodeAt(0));
			for (let round = 0; round < 40; round++) {
				const words = Array.from(
					{ length: pick(30) },
					() => WORDS[pick(WORDS.length)],
				);
				const spot = pick(words.length + 1);
				const before = words.slice(0, spot).join(" ");
				const after = words.slice(spot).join(" ");
				const text = `${before}${before ? GLUE[pick(GLUE.length)] : ""}${token}${after ? GLUE[pick(GLUE.length)] : ""}${after}`;
				const out = removeSecrets(text).text;
				// Not the token, and not a long piece of its end either.
				expect(out, text).not.toContain(token.slice(-16));
				expect(removeSecrets(out).removed, text).toBe(0);
			}
		},
	);

	test("running it twice changes nothing more, on random mixtures", () => {
		const pick = random(7);
		const pieces = [
			...secretCases.filter((x) => x.text.length < 2000).map((x) => x.text),
			...harmless.map(([, text]) => text),
		];
		for (let round = 0; round < 1500; round++) {
			const parts = Array.from({ length: 1 + pick(5) }, () => {
				const piece = pieces[pick(pieces.length)] as string;
				const from = pick(3) === 0 ? pick(piece.length) : 0;
				const to = pick(3) === 0 ? from + pick(piece.length) : piece.length;
				return piece.slice(from, to);
			});
			const text = parts.join(GLUE[pick(GLUE.length)]);
			const once = removeSecrets(text);
			expect(removeSecrets(once.text), JSON.stringify(text)).toEqual({
				text: once.text,
				removed: 0,
			});
		}
	});
});

const MB = 1024 * 1024;
const fill = (unit: string) =>
	unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);

const hostile = [
	"a",
	"A",
	"0",
	"=",
	":",
	'"',
	"'",
	"`",
	"-",
	"_",
	".",
	" ",
	"\n",
	"\r",
	"\\",
	"/",
	"@",
	"%",
	"<",
	">",
	"|",
	"*",
	"$",
	"{",
	"[",
	"(",
	"#",
	"\t",
	"\x1b",
	"\u200b",
	"a=",
	"a:",
	"= ",
	": ",
	"a.",
	"a-",
	"a_",
	"a@",
	"://",
	"a://",
	"a://a:",
	"a://a@",
	"a:a@",
	"a ",
	"password",
	"password=",
	"password:",
	"password ",
	"password = ",
	'password="',
	'password="x" ',
	"password=$",
	"password=<",
	"password: |\n",
	"password:\n",
	"password\n",
	"pass.",
	"token=a;",
	"token=x ",
	"secret: a\n",
	"the password is ",
	"key=",
	"--password ",
	"--password \\\n",
	"-p ",
	"mysql -p",
	"mysql ",
	"curl -u ",
	"curl ",
	"Authorization: ",
	"Authorization: Bearer ",
	"Bearer ",
	"Cookie: ",
	"Cookie: a=",
	"Set-Cookie: a=b; ",
	"eyJ",
	"eyJ.",
	"eyJaaaaaaaaaa.",
	"eyJ-",
	"sk-",
	"sk-a",
	"ghp_",
	"gh",
	"SG.",
	"xoxb-",
	"AKIA",
	j("AK", "IA", "Q7ZXW2P4Q7ZXW2P4 "),
	j("AC", "0a1b2c3d4e5f67890a1b2c3d4e5f6789 "),
	"1:",
	"123456:A",
	"Mabcdefghijklmnopqrstuvwx.",
	"discord.com/api/webhooks/1/",
	"hooks.slack.com/services/",
	"neo_",
	"glpat-",
	"v1.0-",
	"1//0",
	"-----",
	"-----BEGIN ",
	`${pemBegin("PRIVATE KEY")}\n`,
	`${pemEnd("PRIVATE KEY")}\n`,
	"PuTTY-User-Key-File-2: x\n",
	"\x1b[",
	"\x1b]",
	"\\u001b[",
	"&quot;",
	"%3D",
	"%22",
	'\\"',
	"| password ",
	"| password |\n",
	"|\n",
	"<password>",
	"kind: Secret\ndata:\n",
	"data:\n  a: b\n",
	"  a: b\n",
	"\tTRUE\t",
	"echo a | ",
	"echo ",
	"a:1234:b:c:",
	"password: a\nb ",
	'password="a\n',
	"password ist ",
	"value ",
	"value=",
	"- name: DB_PASSWORD\n  value: x\n",
	"name: password value: ",
	"as the password ",
	"abcdef1 as password ",
	"# Token\n",
	"a,password\n",
	"password,a\nxyzabc1,y\n",
	"INSERT INTO a (password) VALUES ('",
	'password" , "',
	'setPassword("',
	"echo ",
	"echo x > ~/.token ",
	"> ",
	"net use \\\\a ",
	"\\",
	"vault login ",
	"tokens:\n- abc123def\n",
	"password: [",
	'["',
	'password: ["a",',
	'password = "a" + ',
	"%3A%2F%2F",
	"%40",
	"u%3A%2F%2Fa%3Ab%40 ",
	"a\\\n",
	"Basic ",
	"password=''",
	"DB_PASSWORD=a b\n",
	"\\npassword: a",
	"password)",
	"password=a)",
	"key=aaaaaaaaaaaaaaaaaaaaaaaa1;",
	"useradd -p ",
	"wpa_passphrase ",
	"htpasswd -b ",
	"docker ",
	"mysql ",
	'"name":"token",',
];

describe("speed", () => {
	const took = (work: () => void) => {
		const start = performance.now();
		work();
		return performance.now() - start;
	};
	// The promise is one second for the worst text: one long run of one sign, or of `=`.
	const runs = hostile.filter((unit) => /^(.)\1*$|^[a ]?=[ a]?$/s.test(unit));
	test.each(runs.map((unit) => [JSON.stringify(unit), unit]))(
		"1 MB of %s in under a second",
		(_shown, unit) => {
			const text = fill(unit);
			expect(took(() => removeSecrets(text))).toBeLessThan(1000);
		},
	);
	// Texts built against one rule each, tens of thousands of hits. The bound only has to tell linear from
	// quadratic (which takes minutes at this size), so it leaves room for a loaded machine.
	const built = hostile.filter((unit) => !runs.includes(unit));
	test.each(built.map((unit) => [JSON.stringify(unit), unit]))(
		"1 MB of %s does not hang",
		(_shown, unit) => {
			const text = fill(unit);
			expect(took(() => removeSecrets(text))).toBeLessThan(5000);
		},
	);

	test("1 MB of long words after a label", () => {
		for (const text of [
			`password=${fill("a.")}`,
			`password=${fill("a(")}`,
			`token: ${fill("x")}`,
			`${fill("a")}password=${fill("b")}`,
			`curl ${fill("-u ")}`,
			`postgres://${fill("a:")}`,
			`password=a${fill(")")}`,
			`htpasswd -b ${fill(" ")}x y`,
			`curl ${fill("\\")}`,
			`net use ${fill("\\")}`,
		]) {
			expect(took(() => removeSecrets(text))).toBeLessThan(2000);
		}
	});

	test("1 MB command for namesSecretFile", () => {
		for (const unit of [
			"a",
			" ",
			";",
			"env ",
			'"',
			"docker ",
			"kubectl get ",
			"a/",
		]) {
			const text = fill(unit);
			expect(
				took(() => {
					namesSecretFile(text);
					isSecretFile(text);
				}),
			).toBeLessThan(2000);
		}
	});
});

describe("isSecretFile", () => {
	test.each([
		".env",
		"/srv/app/.env",
		".ENV",
		".env.local",
		".env.example",
		"prod.env",
		"a/b/Prod.ENV",
		".envrc",
		".env.bak",
		".env~",
		"server.pem",
		"SERVER.PEM",
		"tls.key",
		"c.p12",
		"c.pfx",
		"c.jks",
		"c.keystore",
		"db.kdbx",
		"id_rsa",
		"/home/user/.ssh/id_ed25519",
		"id_ecdsa",
		"id_dsa",
		"id_rsa_work",
		"id_ed25519-github",
		"id_rsa.old",
		"~/.netrc",
		"_netrc",
		".pgpass",
		".npmrc",
		".pypirc",
		".git-credentials",
		"credentials",
		"credentials.json",
		".credentials.json",
		"secrets.yaml",
		"secrets.json",
		"terraform.tfstate",
		"terraform.tfstate.backup",
		".htpasswd",
		"kubeconfig",
		"/home/user/.ssh/config",
		"/Users/user/.ssh/known_hosts",
		"~/.gnupg/pubring.kbx",
		".aws/config",
		"/home/user/.kube/config",
		"/home/user/.docker/config.json",
		"C:\\Users\\user\\.ssh\\id_rsa",
		"C:\\Users\\user\\.AWS\\credentials",
		"C:\\proj\\.env",
		".\\secrets.ini",
		"/home/user/.ssh",
		".env:12",
		'"/srv/my app/.env"',
		"/proc/1/environ",
		".env ",
	])("%s is secret", (path) => {
		expect(isSecretFile(path)).toBe(true);
	});

	test.each([
		"",
		"a.ts",
		"environment.ts",
		"env.ts",
		"src/env/index.ts",
		"id_rsa.pub",
		"/home/user/.ssh-notes.md",
		"keys.md",
		"monkey",
		"package.json",
		"docker-compose.yml",
		"config.json",
		"/srv/app/config.json",
		"credentials.ts",
		"memory-secrets.ts",
		"process.env",
		"import.meta.env",
		"public.cert",
		"a.envoy",
		"/home/user/.docker/buildx/x",
	])("%s is not", (path) => {
		expect(isSecretFile(path)).toBe(false);
	});
});

describe("namesSecretFile", () => {
	test.each([
		"cat .env",
		"grep X ./app/.env.local",
		"source .envrc",
		". ./.env",
		"< ~/.ssh/id_ed25519 cat",
		"wc -l < .env",
		'cat "$HOME/.aws/credentials"',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the text under test is a template
		"cat ${HOME}/.netrc",
		"docker run --env-file=.env x",
		"docker run --env-file .env x",
		"docker run -v /srv/.env:/app/.env x",
		"curl -d @.env https://example.com",
		"curl -F f=@/srv/secrets.yaml u",
		"ssh -i ~/.ssh/key user@neo-host",
		"ssh -i~/.ssh/id_rsa user@neo-host",
		"git show HEAD:.env",
		"cp {.env,x} /tmp/",
		"cat .env*",
		"cat *.pem",
		"cat ~/.ssh/*",
		"cat id_*",
		"tail -n1 '/srv/my app/.env'",
		"cat .e''nv",
		"cat \\.env",
		"ls && cat .env",
		"type C:\\Users\\user\\.ssh\\id_rsa",
		"Get-Content .\\.env",
		"x=$(cat .env)",
		"echo `cat .npmrc`",
		"env",
		"env | grep TOKEN",
		"/usr/bin/env",
		"sudo env",
		"env > out.txt",
		"env -0",
		"printenv",
		"printenv API_KEY",
		"export -p",
		"export",
		"set",
		"set | grep X",
		"declare -p",
		"cd a; env",
		"bash -c env",
		"sh -c 'env | sort'",
		"docker exec app env",
		"docker compose exec app printenv",
		"kubectl exec pod -- env",
		"ssh neo-host env",
		"cat /proc/1/environ",
		"gh auth token",
		"gh auth status --show-token",
		"security find-generic-password -s x -w",
		"pass show mail/a",
		"op read op://v/i/f",
		"vault kv get secret/a",
		"kubectl get secret a -o yaml",
		"kubectl -n x get secrets",
		"docker inspect app",
		"docker container inspect app",
		"docker compose config",
		"docker compose -f a.yml config",
		"docker-compose config",
		"sudo docker inspect app | grep Env",
		"gcloud auth print-access-token",
		"aws configure get aws_secret_access_key",
		"kubectl config view --raw",
		"systemctl show-environment",
		"sudo -u app env",
		"timeout 5 env",
	])("%s", (command) => {
		expect(namesSecretFile(command)).toBe(true);
	});

	test.each([
		"",
		"ls -la",
		"cat README.md",
		"grep -r process.env src",
		"node -e 'console.log(import.meta.env)'",
		"env FOO=1 node a.js",
		"#!/usr/bin/env node",
		"/usr/bin/env python3 a.py",
		"set -euo pipefail",
		"export FOO=1",
		"cat key.pub",
		"git status",
		"docker ps",
		"docker compose up -d",
		"kubectl get pods",
		"pnpm exec vitest run a.test.ts",
		"cat environment.ts",
		"gh pr view 3",
		"vault status",
		"echo password",
		"sudo -u app ls",
		"timeout 5 env A=1 node a.js",
	])("not: %s", (command) => {
		expect(namesSecretFile(command)).toBe(false);
	});
});

// Names beyond `.env` and key files, both ways: what holds secrets by its name, and the code and settings that must not go
// missing for looking like it.
describe("isSecretFile: more files that hold secrets", () => {
	test.each([
		"wg0.conf",
		"/etc/wireguard/office.conf",
		"wg-home.conf",
		"terraform.tfvars",
		"infra/prod.auto.tfvars",
		"env.tfvars.json",
		"plan.tfplan",
		"service-account.json",
		"keys/my-app-service-account.json",
		"serviceAccountKey.json",
		"demo-firebase-adminsdk-abc12.json",
		"client_secret_123.apps.example.com.json",
		"application_default_credentials.json",
		"/home/user/.config/gcloud/legacy_credentials/a/adc.json",
		"auth.json",
		"/home/user/.codex/auth.json",
		"/home/user/.config/composer/auth.json",
		"/home/user/work/shop/auth.json",
		"token.json",
		"/home/user/.config/gh/hosts.yml",
		"/home/user/.config/glab-cli/config.yml",
		"/home/user/.config/rclone/rclone.conf",
		"vault.yml",
		"group_vars/all/vault.yaml",
		"prod.vault.yml",
		"/home/user/.vault_pass",
		"/home/user/.vault-token",
		"secrets",
		".secrets",
		"deploy/secrets/db_password",
		"secrets/prod/api",
		"/run/secrets/db",
		"/var/run/secrets/kubernetes.io/serviceaccount/token",
		"config/secrets.yml",
		"secrets.json",
		"secrets.toml",
		"k8s/db.secrets.yaml",
		"application-prod.properties",
		"src/main/resources/application-production.yml",
		"appsettings.Production.json",
		"local.settings.json",
		"wp-config.php",
		"/home/user/.m2/settings.xml",
		"/home/user/.gradle/gradle.properties",
		"/home/user/.smbcredentials",
		"/home/user/.s3cfg",
		"/home/user/.boto",
		"/home/user/.my.cnf",
		"/home/user/.terraformrc",
		"/home/user/.terraform.d/credentials.tfrc.json",
		"/home/user/.dockercfg",
		"/home/user/.authinfo",
		"/home/user/.password-store/mail.gpg",
		"/home/user/.config/sops/age/keys.txt",
		"kubeconfig.yaml",
		"admin-kubeconfig",
		"/etc/shadow",
		"/etc/gshadow-",
		"/etc/ssl/private/site",
		"/etc/ssh/ssh_host_ed25519_key",
		"/etc/NetworkManager/system-connections/home.nmconnection",
		"/etc/wpa_supplicant/wpa_supplicant.conf",
		"client.ovpn",
		"deploy.ppk",
		"AuthKey_ABC.p8",
		"user.keytab",
		"private_key.json",
		"master.agekey",
		"htpasswd",
	])("%s", (path) => {
		expect(isSecretFile(path)).toBe(true);
	});

	test.each([
		"src/secrets.ts",
		"secrets.test.ts",
		"secrets.py.md",
		"docs/secrets.md",
		"apps/server/src/secrets/store.ts",
		"src/secrets/index.js",
		"internal/secrets/client.go",
		"src/locales/en/auth.json",
		"app/i18n/auth.json",
		"src/auth.json",
		"web/src/lang/token.json",
		"tsconfig.json",
		"hosts.yml",
		"ansible/hosts.yml",
		"nginx.conf",
		"postgresql.conf",
		"application.properties",
		"application-test.yml",
		"appsettings.json",
		"appsettings.Development.json",
		"settings.xml",
		"gradle.properties",
		"vault.ts",
		"src/vault/index.ts",
		"service-account.ts",
		"tokens.json",
		"keys.txt",
		"shadow",
		"src/shadow",
		"id_generator.ts",
		"wgpu.conf",
	])("not %s", (path) => {
		expect(isSecretFile(path)).toBe(false);
	});

	test.each([
		"docker exec app cat /run/secrets/db",
		"cat secrets/db",
		"cat ./secrets/*",
		"sudo cat /etc/wireguard/wg0.conf",
		"cat /etc/shadow",
		"cat terraform.tfvars",
		"jq . service-account.json",
		"cat ~/.config/gh/hosts.yml",
		"ansible-vault view group_vars/all/vault.yml",
	])("a command that names one: %s", (command) => {
		expect(namesSecretFile(command)).toBe(true);
	});

	test.each([
		"cat src/secrets.ts",
		"git log -- apps/server/src/secrets/store.ts",
		"docker secret ls",
		"cat src/locales/en/auth.json",
	])("a command that names none: %s", (command) => {
		expect(namesSecretFile(command)).toBe(false);
	});
});

describe("key lines and password hashes", () => {
	const gone = (text: string, secret: string) => {
		const out = removeSecrets(text).text;
		expect(out).not.toContain(secret);
		expect(removeSecrets(out).text).toBe(out);
	};
	const b = (...parts: string[]) => parts.join("");

	test("WireGuard keys", () => {
		const key = b("Kj8sLq2mPz9x", "Wv4nTr6yHb1cFd3gAe5uIo7pQs0tXz2wVy8kMj4=");
		gone(`[Peer]\nPresharedKey = ${key}\nAllowedIPs = 10.0.0.2/32`, key);
		gone(`preshared_key: ${key}`, key);
		gone(`PrivateKey = ${key}`, key);
	});

	const salt = "Zq8aPv3x";
	const long =
		"Kj8sLq2mPz9xWv4nTr6yHb1cFd3gAe5uIo7pQs0tXz2wVy8kMj4nBv6cRt1yUi3oPa5sDf7gHj9k";
	test.each([
		["apr1 (htpasswd)", b("$apr1$", salt, "$", long.slice(0, 22))],
		["md5 crypt", b("$1$", salt, "$", long.slice(0, 22))],
		["bcrypt 2y", b("$2y$", "10$", long.slice(0, 53))],
		["bcrypt 2b", b("$2b$", "12$", long.slice(0, 53))],
		["sha256 crypt", b("$5$", salt, "$", long.slice(0, 43))],
		["sha512 crypt (shadow)", b("$6$", salt, "$", long, long.slice(0, 10))],
		[
			"sha512 with rounds",
			b("$6$rounds=5000$", salt, "$", long, long.slice(0, 10)),
		],
		["yescrypt", b("$y$", "j9T$", salt, "Ab12Cd34$", long.slice(0, 43))],
		[
			"argon2id",
			b("$argon2id$v=19$m=65536,t=3,p=4$", "c29tZXNhbHQ$", long.slice(0, 43)),
		],
		["{SHA} of htpasswd", b("{SHA}", long.slice(0, 27), "=")],
	])("%s", (_name, hash) => {
		gone(`anna:${hash}:19000:0:99999:7:::`, hash);
		gone(`the file holds ${hash} and more`, hash);
	});

	test("shell variables that only look like a hash stay", () => {
		for (const text of [
			'echo "$1$2 costs $5"',
			"awk '{print $1$6}'",
			"price is $5$ today",
			"$y$x",
		])
			expect(removeSecrets(text).text).toBe(text);
	});

	const password = "Kj8sLq2mPz9x";
	test.each([
		[
			"psql",
			` id | username | password\n----+----------+----------\n  1 | anna     | ${password}\n(1 row)`,
		],
		[
			"mysql",
			`+----+------+--------------+\n| id | user | password     |\n+----+------+--------------+\n|  1 | anna | ${password} |\n+----+------+--------------+`,
		],
		[
			"box drawing",
			`┌──────┬──────────────┐\n│ user │ password     │\n├──────┼──────────────┤\n│ anna │ ${password} │\n└──────┴──────────────┘`,
		],
		[
			"a database shell's list with headers",
			`id|username|password\n1|anna|${password}\n`,
		],
	])("a password column of a printed table: %s", (_name, text) => {
		gone(text, password);
		expect(removeSecrets(text).text).toContain("anna");
	});
});

describe("the module", () => {
	test("imports nothing", () => {
		const source = readFileSync(
			new URL("./memory-secrets.ts", import.meta.url),
			"utf8",
		);
		expect(source).not.toMatch(/^\s*(?:import|export\s[^;]*\sfrom)\s/m);
		expect(source).not.toMatch(/\b(?:require|import)\s*\(/);
	});
});

describe("ordinary code named like a secret", () => {
	test.each([
		"crates/secrets/Cargo.toml",
		"src/secrets/go.mod",
		"packages/secrets/package.json",
		"tools/secrets/Makefile",
		"src/secrets/Dockerfile",
		"./internal/secrets/...",
	])("is not a secret file: %s", (path) => {
		expect(isSecretFile(path)).toBe(false);
	});

	test.each([
		"secrets/db_password",
		"deploy/secrets/prod.yaml",
		"/run/secrets/db",
	])("is one: %s", (path) => {
		expect(isSecretFile(path)).toBe(true);
	});

	test.each([
		"go test ./internal/secrets/...",
		"cargo test --manifest-path crates/secrets/Cargo.toml",
		"jq '.event.key' data.json",
		"yq .server.key config.yaml",
	])("a command that names none: %s", (command) => {
		expect(namesSecretPath(command)).toBe(false);
	});

	test.each(["jq . .env.local", "jq -r .key secrets/a.json", "cat .event.key"])(
		"a command that names one: %s",
		(command) => {
			expect(namesSecretPath(command)).toBe(true);
		},
	);
});

describe("long lines", () => {
	test.each([
		["dashes", `a|b\n${"-".repeat(64_000)}x\n`],
		["drawn", `a|b\n${"─".repeat(64_000)}x\n`],
		["plus and dashes", `|\n+${"- ".repeat(32_000)}x\n`],
		["spaces", `|\n${" ".repeat(64_000)}x\n`],
		["spaces and a pipe", `a|b\n${" ".repeat(64_000)}-x\n`],
		["marks of a diff", `|\n${"+ ".repeat(32_000)}x\n`],
	])("are read in one pass: %s", (_name, text) => {
		const before = performance.now();
		removeSecrets(text);
		expect(performance.now() - before).toBeLessThan(500);
	});
});

describe("files that hold secrets, by names that came later", () => {
	test.each([
		".dev.vars",
		".dev.vars.production",
		".token",
		"token.txt",
		"passwords.txt",
		"values-secrets.yaml",
		"deploy/db.secrets.yaml",
	])("%s is one", (name) => {
		expect(isSecretFile(name)).toBe(true);
	});

	test.each([
		"appsettings.json",
		"appsettings.Development.json",
		".mcp.json",
		"config/database.yml",
		"docker-compose.override.yml",
		"compose.yaml",
		"application.yml",
	])("%s is an ordinary file whose secret values are cut", (name) => {
		expect(isSecretFile(name)).toBe(false);
		expect(isSettingsFile(name)).toBe(true);
	});

	test.each(["src/token.ts", "docs/compose.md", "package.json", "tokens.css"])(
		"%s is neither",
		(name) => {
			expect(isSecretFile(name)).toBe(false);
			expect(isSettingsFile(name)).toBe(false);
		},
	);
});
