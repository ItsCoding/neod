import { execFileSync } from "node:child_process";
import {
	addressOf,
	C2,
	type Result,
	runC2,
	startC2,
	stopC2,
} from "./gateway-host.js";

// A git server for the real tests of the git source (3.4): the second dev-target container (`neo-dev-c2` in the plan,
// `NEO_DEV_TARGET_NAME2` here, started and stopped with 2c's helpers) with `git` and its own sshd, a user `git` whose
// shell is `git-shell`, and bare repositories under /srv/git. The tests on the main target reach it by the container's
// address on the Docker network, so stacks set `allowLan: true`. No https endpoint: HTTPS git with a token is covered
// by unit tests and the NUC runbook.

export const SECOND = C2;
const REPOS = "/srv/git";
const WORK = "/var/tmp/neo-t-git-work";
const HOSTKEYS = "/var/tmp/neo-t-hostkeys";

export type { Result };

/** A command in the second container (root). */
export const inSecond = (args: string[], timeoutMs = 240_000): Result =>
	runC2(args, timeoutMs);

const okSecond = (args: string[]): string => {
	const r = inSecond(args);
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.err}`);
	return r.out;
};

const sh = (script: string): string => okSecond(["bash", "-c", script]);

/** The address of the second container on the Docker network. */
export const secondAddress = (): string => addressOf(SECOND);

export const startSecond = startC2;
export const stopSecond = stopC2;

/** Starts the container, installs git, makes the `git` user (git-shell, keys only) and the repository folder. */
export function startGitServer(): { ip: string } {
	startSecond();
	if (inSecond(["which", "git-shell"]).status !== 0) {
		sh(
			"apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git",
		);
	}
	sh(
		[
			"id git >/dev/null 2>&1 || useradd --create-home --home-dir /home/git --shell /usr/bin/git-shell git",
			"usermod -p '*' git",
			// the tests commit as root into repositories the git user owns
			"git config --system --replace-all safe.directory '*'",
			"grep -q git-shell /etc/shells || echo /usr/bin/git-shell >> /etc/shells",
			"install -d -m 0700 -o git -g git /home/git/.ssh",
			": > /home/git/.ssh/authorized_keys",
			"chown git:git /home/git/.ssh/authorized_keys && chmod 600 /home/git/.ssh/authorized_keys",
			`install -d -o git -g git ${REPOS}`,
			"systemctl enable --now ssh >/dev/null 2>&1 || true",
			"systemctl is-active ssh",
		].join(" && "),
	);
	// keep the original host keys so a test can change them and put them back
	sh(`mkdir -p ${HOSTKEYS} && cp -an /etc/ssh/ssh_host_* ${HOSTKEYS}/`);
	return { ip: secondAddress() };
}

/** Lets `publicKey` read and write the repositories of the `git` user. */
export function authorizeKey(publicKey: string): void {
	execFileSync(
		"docker",
		[
			"exec",
			"-i",
			SECOND,
			"bash",
			"-c",
			"cat >> /home/git/.ssh/authorized_keys",
		],
		{ input: `${publicKey}\n` },
	);
}

export function revokeKeys(): void {
	sh(": > /home/git/.ssh/authorized_keys");
}

/** A bare repository `name.git` with `files` on `branch` as its first commit. Returns the commit id. */
export function createRepo(
	name: string,
	files: Record<string, string>,
	branch = "main",
): string {
	sh(`rm -rf ${REPOS}/${name}.git ${WORK}/${name}`);
	sh(
		`git init -q --bare -b ${branch} ${REPOS}/${name}.git && chown -R git:git ${REPOS}/${name}.git`,
	);
	sh(
		`mkdir -p ${WORK} && git clone -q ${REPOS}/${name}.git ${WORK}/${name} 2>&1 && git -C ${WORK}/${name} checkout -q -B ${branch}`,
	);
	return commitFiles(name, files, "first", branch);
}

/** Writes `files` (a value `null` removes the file; a value starting with `link:` makes a symlink), commits and pushes. */
export function commitFiles(
	name: string,
	files: Record<string, string | null>,
	message: string,
	branch = "main",
): string {
	const dir = `${WORK}/${name}`;
	for (const [path, content] of Object.entries(files)) {
		const full = `${dir}/${path}`;
		if (content === null) {
			sh(`rm -rf '${full}'`);
		} else if (content.startsWith("link:")) {
			// a folder becomes a link too (`ln -sfn` would put the link inside it)
			sh(
				`rm -rf '${full}' && mkdir -p "$(dirname '${full}')" && ln -s '${content.slice(5)}' '${full}'`,
			);
		} else {
			execFileSync(
				"docker",
				[
					"exec",
					"-i",
					SECOND,
					"bash",
					"-c",
					`mkdir -p "$(dirname '${full}')" && cat > '${full}'`,
				],
				{ input: content },
			);
		}
	}
	sh(
		`cd ${dir} && git add -A && git -c user.name=t -c user.email=t@example.test commit -q -m '${message}' --allow-empty && git push -q origin HEAD:${branch}`,
	);
	sh(`chown -R git:git ${REPOS}`);
	return sh(`git -C ${dir} rev-parse HEAD`).trim();
}

/** New host keys for the second container's sshd (a changed server key). */
export function changeHostKeys(): void {
	sh(
		"rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && systemctl restart ssh && systemctl is-active ssh",
	);
}

export function restoreHostKeys(): void {
	sh(
		`cp -f ${HOSTKEYS}/ssh_host_* /etc/ssh/ && chmod 600 /etc/ssh/ssh_host_*_key && systemctl restart ssh && systemctl is-active ssh`,
	);
}

/** Lines of the second container's sshd journal after `cursor` (`sshdCursor`) that mention `address`. */
export function sshdLinesAfter(address: string, cursor: string): string[] {
	return sh(
		`journalctl --sync && journalctl -u ssh --after-cursor='${cursor}' --no-pager -o cat | grep -F ${address} || true`,
	)
		.split("\n")
		.filter(Boolean);
}

/**
 * A point in the journal of the second container's sshd, taken after `journalctl --sync` (journald has taken in what
 * sshd sent so far). A time window (`--since @<now>`) was not enough: on a fresh, busy target the lines of the cases
 * before arrived seconds late and fell inside it (G2 rerun).
 */
export function sshdCursor(): string {
	const out = sh(
		"journalctl --sync && journalctl -u ssh -n 1 --show-cursor --no-pager -o cat",
	);
	const cursor = /-- cursor: (\S+)\s*$/.exec(out.trim())?.[1];
	if (!cursor) throw new Error(`the ssh journal gave no cursor: ${out}`);
	return cursor;
}
