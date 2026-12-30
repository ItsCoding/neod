// Lines as the log of a host can hold them, each with a made-up secret in it. The secrets are put together from pieces, so that no
// scanner of a repository takes this file for a leak.

const run = (unit: string, times: number) => unit.repeat(times).slice(0, times);
const LETTERS = "Zk3VxQ9mWt7RbN2cYh5LpJ8sDf4GgT6e";
const HEX = "9f3a7c21e0b84d56";
const KEY_GROUPS = [
	"MFRGG2L",
	"TMZZW63",
	"LQORSXG",
	"5BAOZSX",
	"E6LUNFZ",
	"W45DFOJ",
	"XGCZTGN",
	"4XK3TQM",
];

export interface SecretLine {
	name: string;
	identifier: string;
	line: string;
	/** None of these may be left. */
	secrets: string[];
	/** Still there afterwards: a log that hides everything is no log. */
	keeps: string[];
}

const token = run(LETTERS, 32);

export const SECRET_LINES: readonly SecretLine[] = [
	{
		name: "sudo: an option that takes a password",
		identifier: "sudo",
		line: `user : TTY=pts/0 ; PWD=/home/user ; USER=root ; COMMAND=/usr/bin/smbclient //nas/share --password Maple7River -U guest`,
		secrets: ["Maple7River"],
		keeps: ["user : TTY=pts/0", "COMMAND=/usr/bin/smbclient"],
	},
	{
		name: "sudo: a program whose arguments are a password",
		identifier: "sudo",
		line: `user : PWD=/ ; USER=root ; COMMAND=/usr/sbin/htpasswd -b /etc/x/users anna Willow22Creek`,
		secrets: ["Willow22Creek"],
		keeps: ["COMMAND=/usr/sbin/htpasswd"],
	},
	{
		name: "sudo: a short option with the password stuck to it",
		identifier: "sudo",
		line: `user : USER=root ; COMMAND=/usr/bin/mysql -uroot -pCedar9Stone shop`,
		secrets: ["Cedar9Stone"],
		keeps: ["/usr/bin/mysql"],
	},
	{
		name: "sudo: the environment of the command",
		identifier: "sudo",
		line: `user : USER=root ; ENV=RESTIC_REPO=x PW=Birch4Lake ; COMMAND=/usr/bin/restic snapshots`,
		secrets: ["Birch4Lake"],
		keeps: ["COMMAND=/usr/bin/restic snapshots"],
	},
	{
		name: "sudo: the rest of a command that was too long for one line",
		identifier: "sudo",
		line: `user : (command continued) Aspen5Field --now`,
		secrets: ["Aspen5Field"],
		keeps: ["user : (command continued)"],
	},
	{
		name: "cron: the command of a job",
		identifier: "CRON",
		line: `(root) CMD (curl -u admin:Hazel8Brook https://example.com/ping)`,
		secrets: ["Hazel8Brook"],
		keeps: ["(root) CMD (curl"],
	},
	{
		name: "systemd: the command that systemd-run was given",
		identifier: "systemd",
		line: `Started run-r1f2.service - [systemd-run] /usr/bin/openssl enc -k Rowan3Hill -in a.`,
		secrets: ["Rowan3Hill"],
		keeps: ["Started run-r1f2.service", "/usr/bin/openssl"],
	},
	{
		name: "polkit: a command run through pkexec",
		identifier: "pkexec",
		line: `user: Executing command [USER=root] [TTY=/dev/pts/0] [CWD=/root] [COMMAND=/usr/bin/sshpass -p Linden6Moor ssh nas]`,
		secrets: ["Linden6Moor"],
		keeps: ["Executing command", "COMMAND=/usr/bin/sshpass"],
	},
	{
		name: "audit: the arguments of a program",
		identifier: "audit",
		line: `EXECVE argc=3 a0="mount.cifs" a1="//nas/x" a2="pass=Alder2Ford"`,
		secrets: ["Alder2Ford"],
		keeps: ["EXECVE argc=3", "mount.cifs"],
	},
	{
		name: "audit: a command line written in hex",
		identifier: "audit",
		line: `PROCTITLE proctitle=${Buffer.from("sshpass\0-p\0Oak1Vale").toString("hex").toUpperCase()}`,
		secrets: [Buffer.from("Oak1Vale").toString("hex").toUpperCase()],
		keeps: ["PROCTITLE"],
	},
	{
		name: "the address a new box fetches its setup from",
		identifier: "neo",
		line: `GET /api/boxes/setup/${run(LETTERS, 24)}/script 200`,
		secrets: [run(LETTERS, 24)],
		keeps: ["GET /api/boxes/setup/"],
	},
	{
		name: "the setup command of a new box",
		identifier: "bash",
		line: `ran sudo bash neo-setup.sh ${run(HEX, 64)} and went on`,
		secrets: [run(HEX, 64)],
		keeps: ["sudo bash neo-setup.sh", "and went on"],
	},
	{
		name: "the invitation of a computer to Memory",
		identifier: "bash",
		line: `curl -fsS https://neo.example.com/memory/connect/${run(LETTERS, 26)} | sh`,
		secrets: [run(LETTERS, 26)],
		keeps: ["https://neo.example.com/memory/connect/"],
	},
	{
		name: "Tailscale: the link that signs this host in",
		identifier: "tailscaled",
		line: `To authenticate, visit: https://login.tailscale.com/a/1f2e3d4c5b6a`,
		secrets: ["1f2e3d4c5b6a"],
		keeps: ["https://login.tailscale.com/a/"],
	},
	{
		name: "Tailscale: a key",
		identifier: "tailscale",
		line: `up --authkey tskey-${"auth"}-kQx7CNTRL-${run(LETTERS, 24)} failed`,
		secrets: [run(LETTERS, 24), "kQx7CNTRL"],
		keeps: ["failed"],
	},
	{
		name: "Drop: the link of a transfer",
		identifier: "caddy",
		line: `handled GET https://drop.example.com/l/${token}/files 200`,
		secrets: [token],
		keeps: ["https://drop.example.com/l/", "200"],
	},
	{
		name: "Drop: a request for files",
		identifier: "caddy",
		line: `handled GET /r/${token} 200`,
		secrets: [token],
		keeps: ["handled GET /r/"],
	},
	{
		name: "the invitation of a guest",
		identifier: "firefox",
		line: `opened https://signin.example.com/invite#${token}`,
		secrets: [token],
		keeps: ["https://signin.example.com/invite#"],
	},
	{
		name: "a download that needs no sign-in",
		identifier: "neo",
		line: `GET /api/backups/download/${token} and /api/memory/export/${token.slice(3)}x`,
		secrets: [token, token.slice(3)],
		keeps: ["/api/backups/download/", "/api/memory/export/"],
	},
	{
		name: "code, state and ticket of a sign-in address",
		identifier: "caddy",
		line: `GET /callback?code=Pine7Glen&state=Elm3Dale&ticket=Yew5Peak&page=2`,
		secrets: ["Pine7Glen", "Elm3Dale", "Yew5Peak"],
		keeps: ["GET /callback?code=", "page=2"],
	},
	{
		name: "a recovery key",
		identifier: "sshd",
		line: `Invalid user ${KEY_GROUPS.join("-")} from 192.168.1.20 port 4000`,
		secrets: KEY_GROUPS,
		keeps: ["Invalid user", "from 192.168.1.20 port 4000"],
	},
	{
		name: "a recovery key without its dashes",
		identifier: "bash",
		line: `${KEY_GROUPS.join("")}: command not found`,
		secrets: KEY_GROUPS,
		keeps: [": command not found"],
	},
	{
		name: "a recovery key with spaces, in lower case, not all of it",
		identifier: "bash",
		line: `read ${KEY_GROUPS.slice(0, 5).join(" ").toLowerCase()}.`,
		secrets: KEY_GROUPS.slice(0, 5).map((group) => group.toLowerCase()),
		keeps: ["read "],
	},
	{
		name: "a token of neod's own API",
		identifier: "node",
		line: `sent neo_${token} to the panel`,
		secrets: [token],
		keeps: ["to the panel"],
	},
	{
		name: "the address of a browser's push service",
		identifier: "neo",
		line: `push failed: https://fcm.googleapis.com/fcm/send/${token}:x 410; https://updates.push.services.mozilla.com/wpush/v2/${token}`,
		secrets: [token],
		keeps: ["push failed: https://fcm.googleapis.com/", "410"],
	},
	{
		name: "the token of a Cloudflare tunnel",
		identifier: "cloudflared",
		line: `Settings: map[token:eyJ${run(LETTERS, 120)}]`,
		secrets: [run(LETTERS, 120), run(LETTERS, 30)],
		keeps: ["Settings:"],
	},
	{
		name: "a tunnel token with nothing in front of it",
		identifier: "sh",
		line: `cannot parse eyJ${run(LETTERS, 120)}`,
		secrets: [run(LETTERS, 30)],
		keeps: ["cannot parse"],
	},
	{
		name: "cookies as a header",
		identifier: "app",
		line: `req headers Cookie: theme=dark; sid=Fir8Marsh; other=Ash2Ridge`,
		secrets: ["Fir8Marsh", "Ash2Ridge"],
		keeps: ["req headers Cookie:"],
	},
	{
		name: "cookies of neod by their names",
		identifier: "app",
		line: `got __Host-neo_session=${token} and neo_device=${token} back`,
		secrets: [token],
		keeps: ["__Host-neo_session=", "neo_device=", "back"],
	},
	{
		name: "a login inside an address",
		identifier: "backup",
		line: `cannot reach https://anna:Larch4Pond@nas.example.com/x`,
		secrets: ["Larch4Pond"],
		keeps: ["nas.example.com/x"],
	},
	{
		name: "an authorization header",
		identifier: "app",
		line: `Authorization: Bearer ${token} refused`,
		secrets: [token],
		keeps: ["Authorization:", "refused"],
	},
	{
		name: "a token of GitHub",
		identifier: "git",
		line: `using gh${"p"}_${run(LETTERS, 36)}`,
		secrets: [run(LETTERS, 30)],
		keeps: ["using"],
	},
	{
		name: "a name and its password",
		identifier: "app",
		line: `connect failed: db_password=Maple7River host=db`,
		secrets: ["Maple7River"],
		keeps: ["connect failed:", "host=db"],
	},
	{
		name: "a private key in one entry",
		identifier: "app",
		line: `-----BEGIN ${"PRIVATE"} KEY-----\n${run(LETTERS, 64)}\n-----END ${"PRIVATE"} KEY-----\nand more`,
		secrets: [run(LETTERS, 30)],
		keeps: ["and more"],
	},
	{
		name: "a secret for one-time codes",
		identifier: "app",
		line: `scan otpauth://totp/neod:user?secret=JBSWY3DPEHPK3PXP&issuer=neod`,
		secrets: ["JBSWY3DPEHPK3PXP"],
		keeps: ["scan"],
	},
	{
		name: "a mail client's sign-in",
		identifier: "app",
		line: `> AUTH PLAIN AG1hcGxlAFNwcnVjZTZDb3Zl then 235`,
		secrets: ["AG1hcGxlAFNwcnVjZTZDb3Zl"],
		keeps: ["AUTH PLAIN", "then 235"],
	},
	{
		name: "a key of WireGuard as plain words",
		identifier: "app",
		line: `ran wg set wg0 private-key ${"yAnz5TF+lXXJte14tji3zlMNq+hd2rYU"}IgJBgB3fBmk= peer`,
		secrets: ["yAnz5TF"],
		keeps: ["wg set wg0 private-key", "peer"],
	},
	{
		name: "colours between the name and the value",
		identifier: "app",
		line: `\u001b[1mtoken\u001b[0m=\u001b[32mSpruce6Cove\u001b[0m ok`,
		secrets: ["Spruce6Cove"],
		keeps: ["token=", "ok"],
	},
];

/** Ordinary lines: nothing in them is hidden. */
export const PLAIN_LINES: readonly string[] = [
	"Accepted publickey for user from 192.168.1.20 port 51234 ssh2: ED25519 SHA256:Xh1Kq0Zr7Lw3Tn5Vb9Yc2Md4Pf6Sg8Ja0Ue1Io3Ry5E",
	"Invalid user admin from 203.0.113.9 port 40000",
	"Failed password for root from 203.0.113.9 port 40001 ssh2",
	"neo.service: Main process exited, code=exited, status=1/FAILURE",
	"Started neo-caddy.service - HTTPS gateway of neod.",
	"image sha256:9f3a7c21e0b84d569f3a7c21e0b84d569f3a7c21e0b84d569f3a7c21e0b84d56 pulled",
	"Finished neo-apt-check.service - Looks for updates.",
	"usb 1-1: new high-speed USB device number 4 using xhci_hcd",
	"mounted /srv/disks/photos (ext4, 02:00:00:00:00:01)",
	"tls: failed to obtain certificate for neo.example.com: timeout",
	"PM: suspend exit",
	"session-12.scope: Deactivated successfully.",
];
