import { isAbsolute, resolve } from "node:path";
import { NeoError } from "@neo/shared";
import type {
	ComposeModel,
	ComposeProject,
	ComposeRunner,
	ContainerRecord,
} from "../ports.js";
import { shellQuote } from "../quote.js";
import { withAuthConfig } from "./auth-config.js";
import { DOCKER_TIMEOUTS, type DockerCli } from "./cli.js";
import { dockerError } from "./errors.js";
import { parseInspectContainers } from "./parse.js";
import { projectGrant, upGrant, type WallGrant } from "./wall.js";

const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SERVICE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

function absolute(path: string, what: string): string {
	if (!path.startsWith("/") || /[\0\n\r]/.test(path))
		throw new NeoError("INVALID", `${what} must be an absolute path`);
	return path;
}

/**
 * The one place that builds the argv of a compose call (D3), starting with `docker`:
 * `docker compose --ansi never --progress plain --project-name <name> --project-directory <dir> -f <file>... --env-file <file>... <verb> <args>`.
 * `commandLine` renders this same argv for the UI, so the owner can run what neo ran. Every value is its own element.
 */
export function composeArgv(
	p: ComposeProject,
	verb: string,
	args: string[] = [],
): string[] {
	if (!PROJECT_NAME.test(p.name))
		throw new NeoError("INVALID", "not a valid compose project name");
	if (!/^[a-z][a-z-]*$/.test(verb))
		throw new NeoError("INVALID", "not a compose verb");
	return [
		"docker",
		"compose",
		"--ansi",
		"never",
		"--progress",
		"plain",
		"--project-name",
		p.name,
		"--project-directory",
		absolute(p.directory, "the project directory"),
		...p.files.flatMap((f) => ["-f", absolute(f, "a compose file")]),
		...p.envFiles.flatMap((f) => ["--env-file", absolute(f, "an env file")]),
		verb,
		...args,
	];
}

/**
 * Passing any `--env-file` turns off Compose's implicit `.env`, so the project's own `.env` is listed first (later
 * files win) when it exists. `exists` is `fs.existsSync` in the service that builds the project.
 */
export function withProjectEnv(
	directory: string,
	envFiles: string[],
	exists: (path: string) => boolean,
): string[] {
	let end = directory.length;
	while (end > 0 && directory[end - 1] === "/") end -= 1;
	const dotenv = `${directory.slice(0, end)}/.env`;
	return exists(dotenv) ? [dotenv, ...envFiles] : envFiles;
}

const services = (names: string[] | undefined): string[] => {
	if (!names || names.length === 0) return [];
	for (const n of names)
		if (!SERVICE_NAME.test(n))
			throw new NeoError("INVALID", "not a valid service name");
	return ["--", ...names];
};

/** Warnings of `compose config` are on stderr, one per line (`level=warning msg="..."`). */
function warningsOf(stderr: string): string[] {
	return stderr
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0)
		.map((l) => /^level=warning msg="?(.*?)"?$/i.exec(l)?.[1] ?? l);
}

/** What the builds of a model read on this machine, as `config` renders it: asked about after a build that failed. */
function buildInputs(model: ComposeModel): string[] {
	const local = (path: unknown): path is string =>
		typeof path === "string" && !/:\/\/|^git@/.test(path);
	return Object.values(model.services).flatMap((service) => {
		const build = (service as { build?: Record<string, unknown> }).build;
		const context = build?.context;
		if (!local(context)) return [];
		const more = Object.values(build?.additional_contexts ?? {});
		return [build?.dockerfile, ...more]
			.filter(local)
			.map((path) => resolve(context, path))
			.concat(context)
			.filter(isAbsolute);
	});
}

export function createComposeRunner(
	cli: DockerCli,
	options: { tmpDir?: string } = {},
): ComposeRunner {
	const argv = (p: ComposeProject, verb: string, args: string[] = []) =>
		composeArgv(p, verb, args).slice(1);

	const checked = async (
		args: string[],
		opts: {
			onLine(line: string): void;
			signal?: AbortSignal;
			timeoutMs: number;
			env?: Record<string, string>;
			wall: WallGrant;
			inputs?: () => Promise<string[]>;
		},
	) => {
		const { code, tail } = await cli.stream(args, opts);
		if (code !== 0) throw dockerError(tail, { compose: true });
	};

	const ps = async (p: ComposeProject): Promise<ContainerRecord[]> => {
		const ids = (
			await cli.run(argv(p, "ps", ["--all", "--quiet"]), {
				timeoutMs: DOCKER_TIMEOUTS.config,
				compose: true,
				wall: projectGrant(p),
			})
		)
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => /^[a-f0-9]{12,64}$/.test(l));
		if (ids.length === 0) return [];
		return parseInspectContainers(
			await cli.run(["inspect", "--type", "container", "--", ...ids], {
				timeoutMs: DOCKER_TIMEOUTS.read,
			}),
		);
	};

	const runner: ComposeRunner = {
		async config(p, opts) {
			const r = await cli.raw(
				argv(p, "config", [
					"--format",
					"json",
					...(opts.interpolate ? [] : ["--no-interpolate"]),
				]),
				{ timeoutMs: DOCKER_TIMEOUTS.config, wall: projectGrant(p) },
			);
			if (r.code !== 0)
				throw dockerError(r.stderr || r.stdout, { compose: true });
			let model: ComposeModel;
			try {
				model = JSON.parse(r.stdout) as ComposeModel;
			} catch {
				throw new NeoError("INTERNAL", "compose config printed no JSON");
			}
			if (typeof model !== "object" || model === null || !model.services)
				throw new NeoError("INVALID", "the compose file defines no services");
			return { model, warnings: warningsOf(r.stderr) };
		},

		async mergedText(p) {
			const r = await cli.raw(
				argv(p, "config", ["--no-interpolate", "--no-env-resolution"]),
				{ timeoutMs: DOCKER_TIMEOUTS.config, wall: projectGrant(p) },
			);
			if (r.code !== 0)
				throw dockerError(r.stderr || r.stdout, { compose: true });
			return r.stdout;
		},

		async closedBuildInput(p, builds, opts) {
			return cli.closed(upGrant(p, builds), opts?.signal);
		},

		async up(p, opts) {
			return checked(
				argv(p, "up", [
					"--detach",
					"--remove-orphans",
					"--pull",
					opts.pull,
					...(opts.build ? ["--build"] : []),
					...(opts.noBuild ? ["--no-build"] : []),
					...(opts.noStart ? ["--no-start", "--force-recreate"] : []),
					...(opts.createOnly && !opts.noStart ? ["--no-start"] : []),
					...(opts.noDeps ? ["--no-deps"] : []),
					...(opts.recreate && !opts.noStart ? ["--force-recreate"] : []),
					...(opts.wait && !opts.noStart && !opts.createOnly
						? [
								"--wait",
								"--wait-timeout",
								String(Math.max(1, Math.floor(opts.waitTimeoutS))),
							]
						: []),
					...services(opts.services),
				]),
				{
					...opts,
					timeoutMs: DOCKER_TIMEOUTS.long,
					inputs: async () =>
						buildInputs((await runner.config(p, { interpolate: true })).model),
					wall: {
						...upGrant(p, opts.builds),
						...(opts.build ? { build: "stack" as const } : {}),
					},
				},
			);
		},

		async down(p, opts) {
			return checked(
				argv(p, "down", [
					"--remove-orphans",
					...(opts.volumes ? ["--volumes"] : []),
				]),
				{ ...opts, timeoutMs: DOCKER_TIMEOUTS.compose, wall: projectGrant(p) },
			);
		},

		async action(p, verb, opts) {
			if (!["restart", "stop", "start", "pause", "unpause"].includes(verb))
				throw new NeoError("INVALID", "not a compose action");
			return checked(argv(p, verb, services(opts.services)), {
				...opts,
				timeoutMs: DOCKER_TIMEOUTS.compose,
				wall: projectGrant(p),
			});
		},

		async pull(p, opts) {
			const { auth, ...rest } = opts;
			// registry logins reach docker only as a DOCKER_CONFIG folder of this call (D4), never in argv
			return withAuthConfig(options.tmpDir, auth ?? [], (configDir) =>
				checked(argv(p, "pull", services(rest.services)), {
					...rest,
					// with logins, the folder of this call is the one Docker settings folder it may open (from its env)
					...(configDir ? { env: cli.env({}, { configDir }) } : {}),
					timeoutMs: DOCKER_TIMEOUTS.long,
					wall: projectGrant(p),
				}),
			);
		},

		ps,

		async images(p) {
			const out: { service: string; image: string; digest: string | null }[] =
				[];
			const digests = new Map<string, string | null>();
			for (const c of await ps(p)) {
				if (!c.service) continue;
				if (!digests.has(c.image)) {
					const r = await cli.raw(
						["image", "inspect", "--format", "{{json .RepoDigests}}", c.image],
						{ timeoutMs: DOCKER_TIMEOUTS.read },
					);
					let digest: string | null = null;
					if (r.code === 0) {
						try {
							const list = JSON.parse(r.stdout) as string[];
							digest = list[0]?.split("@")[1] ?? null;
						} catch {
							// no digest known
						}
					}
					digests.set(c.image, digest);
				}
				out.push({
					service: c.service,
					image: c.image,
					digest: digests.get(c.image) ?? null,
				});
			}
			return out.sort((a, b) => a.service.localeCompare(b.service));
		},

		commandLine(p, verb) {
			return composeArgv(p, verb).map(shellQuote).join(" ");
		},
	};
	return runner;
}
