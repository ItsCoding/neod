import { type IPty, spawn } from "@lydell/node-pty";
import type { TerminalTarget } from "@neo/shared";
import { ContainerId } from "@neo/shared/docker";
import { NeoError } from "@neo/shared/errors";
import type { BoxedDocker } from "./box/boxed-docker.js";
import { dockerEnv } from "./docker/env.js";
import { createInProcessShells } from "./in-process-shells.js";
import type { DockerDriver, TerminalDriver, TerminalSpec } from "./ports.js";

/** What runs in the container: bash when it has one, else sh (the Global Constraints' command, `docker exec -it <id> sh -c '<this>'`). */
export const CONTAINER_SHELL_SCRIPT =
	"command -v bash >/dev/null && exec bash || exec sh";

/** The arguments of the `docker` call that opens a shell in a container. `id` is checked: it never starts a flag. */
export function containerShellArgs(id: string): string[] {
	if (!ContainerId.safeParse(id).success)
		throw new NeoError("INVALID", "not a valid container id");
	return ["exec", "-it", id, "sh", "-c", CONTAINER_SHELL_SCRIPT];
}

/**
 * The id of a container target: the 12 characters `docker ps` prints (a target id is a `ResourceName`, at most 63 characters,
 * and a full container id has 64; docker takes the short one everywhere).
 */
export const targetIdOf = (containerId: string): string =>
	containerId.slice(0, 12);

export interface ContainerShellOptions {
	/** The driver of the host and the machines; it gets every call that is not about a container. */
	inner: TerminalDriver;
	/** The containers (running ones are the targets). */
	docker: Pick<DockerDriver, "containers">;
	/** Starts the shell of the container `id` under a pseudo-terminal (the real host: `docker exec -it`; a test or the mock: any program). */
	spawnShell(id: string, size: { cols: number; rows: number }): IPty;
	/** The containers of the other boxes: targets too, with their shell opened on their box. */
	boxes?: Pick<BoxedDocker, "nameOf" | "shell"> & {
		remote: Pick<BoxedDocker["remote"], "containers">;
	};
	now?: () => number;
}

const HOST: TerminalTarget = { id: "host", label: "This host", kind: "host" };

/**
 * Adds the containers to a terminal driver: every running container is a target, and a session on it is one shell in a pty of
 * this process, with no tmux (the same `docker exec` that `container_exec` uses, with a terminal). Detaching does not end the
 * shell, a mirror cannot write or resize, and the session is over when the process exits (or the container stops, which ends it).
 * A neo restart ends them: nothing outlives the process, and the registry marks the sessions ended at its next listing.
 * A target is a container id (12 to 64 hex digits, so it is never a machine's name unless a machine is named like one: the
 * machines win). A container of this server comes before one of another box that claims the same id.
 */
export function withContainerShells(
	options: ContainerShellOptions,
): TerminalDriver {
	const { inner, docker, spawnShell, boxes } = options;
	const shells = createInProcessShells({ now: options.now });

	async function isContainerTarget(target: string | undefined) {
		if (target === undefined || !ContainerId.safeParse(target).success)
			return false;
		const machines = (await inner.targets?.().catch(() => [])) ?? [];
		return !machines.some((t) => t.id === target && t.kind === "vm");
	}

	return {
		...inner,

		async targets() {
			const base = (await inner.targets?.()) ?? [HOST];
			// A Docker that does not answer takes the containers out of the list, never the host and the machines with them.
			const local = await docker.containers({ all: true }).catch(() => []);
			const here = new Set(local.map((c) => targetIdOf(c.id)));
			const away = boxes
				? (await boxes.remote.containers()).filter(
						(c) => !here.has(targetIdOf(c.id)),
					)
				: [];
			const containers = [
				...local
					.filter((c) => c.state === "running")
					.map(
						(c): TerminalTarget => ({
							id: targetIdOf(c.id),
							label: c.name,
							kind: "container",
							...(c.stack ? { stack: c.stack } : {}),
						}),
					),
				...away
					.filter((c) => c.state === "running")
					.map(
						(c): TerminalTarget => ({
							id: targetIdOf(c.id),
							label: `${c.name} (${boxes?.nameOf(c.box)})`,
							kind: "container",
							box: c.box,
						}),
					),
			].sort((a, b) => a.label.localeCompare(b.label));
			return [...base, ...containers];
		},

		async ensure(spec: TerminalSpec) {
			if (!(await isContainerTarget(spec.target))) return inner.ensure(spec);
			if (spec.command !== undefined || spec.cwd !== undefined)
				throw new NeoError(
					"INVALID",
					"A shell in a container takes no command and no folder",
				);
			const named = (c: { id: string }) => targetIdOf(c.id) === spec.target;
			const here = (await docker.containers({ all: true })).find(named);
			const away = here
				? undefined
				: (await boxes?.remote.containers())?.find(named);
			const container = here ?? away;
			if (!container)
				throw new NeoError("NOT_FOUND", "The container does not exist");
			if (container.state !== "running")
				throw new NeoError("CONFLICT", `${container.name} is not running`);
			if (shells.has(spec.id)) return;
			const size = { cols: 80, rows: 24 };
			const pty =
				away && boxes
					? await boxes.shell(away.box, away.id, size)
					: spawnShell(spec.target, size);
			// opening a shell on another box takes a moment: the same session may have been asked twice
			if (shells.has(spec.id)) {
				pty.kill();
				return;
			}
			shells.start(spec.id, spec.target, pty);
		},

		async list(target) {
			if (!(await isContainerTarget(target))) return inner.list(target);
			return shells.list(target as string);
		},

		async has(id, target) {
			if (shells.has(id)) return "running";
			if (await isContainerTarget(target)) return "no-session";
			return inner.has(id, target);
		},

		async attach(id, attach) {
			const attachment = shells.attach(id, attach);
			if (attachment) return attachment;
			if (await isContainerTarget(attach.target))
				throw new NeoError("NOT_FOUND", "The shell in the container has ended");
			return inner.attach(id, attach);
		},

		async kill(id, target) {
			if (shells.kill(id)) return;
			if (await isContainerTarget(target)) return;
			return inner.kill(id, target);
		},

		async capture(id, lines, target) {
			const text = shells.capture(id, lines);
			if (text !== undefined) return text;
			if (await isContainerTarget(target))
				throw new NeoError("NOT_FOUND", "The shell in the container has ended");
			return inner.capture(id, lines, target);
		},

		async paneCwd(id, target) {
			if (shells.has(id) || (await isContainerTarget(target))) return null;
			return inner.paneCwd ? inner.paneCwd(id, target) : null;
		},

		async storePaste(paste) {
			if (await isContainerTarget(paste.target))
				throw new NeoError(
					"INVALID",
					"A file cannot be pasted into a shell in a container",
				);
			if (!inner.storePaste)
				throw new NeoError("INVALID", "This target cannot take pasted files");
			return inner.storePaste(paste);
		},

		async removePaste(target, name) {
			if (await isContainerTarget(target)) return;
			return inner.removePaste?.(target, name);
		},

		async sweepPaste(target) {
			if (await isContainerTarget(target)) return;
			return inner.sweepPaste?.(target);
		},

		async drain() {
			shells.drain();
			await inner.drain?.();
		},
	};
}

/** The real host: `docker exec -it <id> sh -c '…'` under a pty, with the same clean environment as every other docker call (D2). */
export function dockerShellSpawner(
	options: { dockerConfigDir?: string; home?: string } = {},
): ContainerShellOptions["spawnShell"] {
	return (id, size) =>
		spawn("docker", containerShellArgs(id), {
			name: "xterm-256color",
			cols: size.cols,
			rows: size.rows,
			env: dockerEnv(
				{ TERM: "xterm-256color" },
				{
					...(options.dockerConfigDir
						? { configDir: options.dockerConfigDir }
						: {}),
					...(options.home ? { home: options.home } : {}),
				},
			),
			encoding: null,
		});
}

/** The mock host: a local `sh -i` stands in for the shell of a container (the mock containers have no process to enter). */
export function localShellSpawner(): ContainerShellOptions["spawnShell"] {
	return (_id, size) =>
		spawn("/bin/sh", ["-i"], {
			name: "xterm-256color",
			cols: size.cols,
			rows: size.rows,
			cwd: process.env.HOME ?? process.cwd(),
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: process.env.HOME ?? "/",
				LANG: "C.UTF-8",
				TERM: "xterm-256color",
			},
			encoding: null,
		});
}
