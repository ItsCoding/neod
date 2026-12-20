/**
 * The commands that restore without neo: the owner has the repository and the password, nothing else is needed. The host has no
 * restic binary; restic is the pinned image the installer pulled (NEO_RESTIC_IMAGE). The repository folder is 0700 and neo's, so
 * the container runs as neo's user (root would be squashed to nobody on a share with root_squash); the password goes through the
 * environment, never on the command line. Every item (neo, a machine, a stack) is a restic tag, `item:<id>`.
 */
export function restoreCommands(path: string | null): string {
	const repo = path ?? "<share>/neo-backups/docker";
	const run = `sudo -E docker run --rm --network none --user "$(id -u neo):$(id -g neo)" -e RESTIC_PASSWORD`;
	return [
		"IMAGE=$(sudo grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2)",
		"read -rsp 'Repository password: ' RESTIC_PASSWORD; export RESTIC_PASSWORD",
		"# list the backups (read only, no lock)",
		`${run} -v ${repo}:/repo:ro "$IMAGE" -r /repo --no-lock snapshots`,
		"# restore the newest backup of one item into a folder neod owns",
		"sudo install -d -o neo -g neo -m 700 /var/tmp/restore",
		`${run} -v ${repo}:/repo:ro -v /var/tmp/restore:/restore "$IMAGE" -r /repo --no-lock restore latest --tag <item> --target /restore`,
		"unset RESTIC_PASSWORD",
	].join("\n");
}
