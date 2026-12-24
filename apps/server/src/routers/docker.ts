import {
	Container,
	ContainerActionInput,
	ContainerListInput,
	DockerInfoView,
	DockerJobResult,
	DockerLeftOut,
	DockerListInput,
	DockerNetwork,
	DockerVolume,
	ImageInfo,
	ImagePruneInput,
	ImagePruneResult,
	ImagePullInput,
	ImageRemoveInput,
	ImageUpdateInput,
	isHtmlName,
	LogStreamInput,
	looksSecret,
	NeoError,
	NetworkCreateInput,
	NetworkRemoveInput,
	Registry,
	RegistryIdInput,
	RegistryInput,
	VOLUME_COPY_STOPPED,
	VOLUME_FILES,
	VolumeCopyOutInput,
	VolumeCopyOutResult,
	VolumeCopyStopInput,
	VolumeCreateInput,
	VolumeFileDownloadInput,
	VolumeFilesListInput,
	VolumeFilesListing,
	VolumeFileTicket,
	VolumePlace,
	VolumeRemoveInput,
	VolumeTextResult,
} from "@neo/shared";
import { z } from "zod";
import { checkAccess } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { streamEvents } from "../docker/logs-stream.js";
import type { DockerServices } from "../docker/services.js";
import { previewTypeOf } from "../files/preview.js";
import {
	authedProcedure,
	isPanelSession,
	router,
	sessionActive,
	terminalShellProcedure,
} from "../trpc.js";
import { filesOf } from "./files.js";
import { Ok } from "./stub.js";

// NAS shares come from 2c's `storage.mounts.list`, filtered by purpose `docker` in the web: there is no Docker-specific
// mount list.

export function dockerOf(ctx: Context): DockerServices {
	const services = ctx.services.dockerServices;
	if (!services) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return services;
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

function panelOnly(ctx: Context) {
	if (!isPanelSession(ctx))
		throw new NeoError("FORBIDDEN", "Only the panel does this.");
}

/** What writes a file into a folder needs Files "full" on this network, whatever Docker's level is. */
function requireFilesChange(ctx: Context) {
	try {
		checkAccess(ctx, "files", "change");
	} catch (error) {
		ctx.services.access?.refused("files change", ctx.ip, auditActor(ctx).actor);
		throw error;
	}
}

/**
 * A volume that Files shows as a folder (read there with the login user's rights), or does not open at all, has no second
 * door here, where contents are read as root.
 */
async function requireOpenable(docker: DockerServices, volume: string) {
	const place = (await docker.volumePlaces()).find((p) => p.name === volume);
	if (place?.closed)
		throw new NeoError(
			"INVALID",
			`Files does not open this volume: ${place.closed}`,
		);
	if (place?.folder)
		throw new NeoError(
			"INVALID",
			"This volume is a folder of this server or of the NAS; open that folder in Files",
		);
}

/**
 * Runs a read of a volume file's contents and audits it: `volume.files.<action>`, `….stopped` for a copy that was called
 * off in time, or `….failed`. Names, never contents.
 */
async function audited<T>(
	ctx: Context,
	action: "open" | "copy",
	target: string,
	run: () => Promise<T>,
): Promise<T> {
	try {
		const result = await run();
		audit(ctx, `volume.files.${action}`, target);
		return result;
	} catch (error) {
		const stopped =
			error instanceof NeoError && error.message === VOLUME_COPY_STOPPED;
		audit(
			ctx,
			`volume.files.${action}.${stopped ? "stopped" : "failed"}`,
			target,
		);
		throw error;
	}
}

/** The target of an audit row: it says the box when the action was on another one. */
const at = (target: string, box: string | undefined): string =>
	box && box !== "local" ? `${target} on ${box}` : target;

export const dockerRouter = router({
	info: authedProcedure
		.output(DockerInfoView)
		.query(({ ctx }) => dockerOf(ctx).info()),

	/** Rows of the lists of another box that are not shown: unreadable, or too many for one answer. */
	leftOut: authedProcedure
		.output(z.array(DockerLeftOut))
		.query(({ ctx }) => dockerOf(ctx).leftOut()),

	containers: router({
		list: authedProcedure
			.input(ContainerListInput)
			.output(z.array(Container))
			.query(({ ctx, input }) =>
				dockerOf(ctx).containers.list(input.all, { boxes: input.boxes }),
			),
		action: authedProcedure
			.input(ContainerActionInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await dockerOf(ctx).containers.action(
					input.id,
					input.action,
					input.box,
				);
				audit(ctx, `container.${input.action}`, at(input.id, input.box));
				return { ok: true as const };
			}),
	}),

	images: router({
		list: authedProcedure
			.input(DockerListInput)
			.output(z.array(ImageInfo))
			.query(({ ctx, input }) => dockerOf(ctx).images.list(input)),
		pull: authedProcedure
			.input(ImagePullInput)
			.output(DockerJobResult)
			.mutation(async ({ ctx, input }) => {
				const result = await dockerOf(ctx).images.pull(input);
				audit(ctx, "image.pull", at(input.ref, input.box));
				return result;
			}),
		remove: authedProcedure
			.input(ImageRemoveInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await dockerOf(ctx).images.remove(input.id, input.box);
				audit(ctx, "image.remove", at(input.id, input.box));
				return { ok: true as const };
			}),
		prune: authedProcedure
			.input(ImagePruneInput)
			.output(ImagePruneResult)
			.mutation(async ({ ctx, input }) => {
				const result = await dockerOf(ctx).images.prune(
					input.all,
					input.box,
					input.only,
				);
				audit(
					ctx,
					input.all ? "image.prune-all" : "image.prune",
					at(
						`${result.removed.length} images, ${result.reclaimedBytes} bytes`,
						input.box,
					),
				);
				return result;
			}),
		checkUpdates: authedProcedure
			.output(z.array(ImageInfo))
			.mutation(({ ctx }) => dockerOf(ctx).images.checkUpdates()),
		update: authedProcedure
			.input(ImageUpdateInput)
			.output(DockerJobResult)
			.mutation(async ({ ctx, input }) => {
				const result = await dockerOf(ctx).images.update(input);
				audit(
					ctx,
					input.redeploy ? "image.update-redeploy" : "image.update",
					input.ref,
				);
				return result;
			}),
	}),

	volumes: router({
		list: authedProcedure
			.input(DockerListInput)
			.output(z.array(DockerVolume))
			.query(({ ctx, input }) => dockerOf(ctx).volumes.list(input)),
		// For Files: names, owners and users of this server's volumes, never their driver options. Apart from `list`, which
		// waits for the size of every volume and the sidebar must not.
		places: authedProcedure
			.output(z.array(VolumePlace))
			.query(({ ctx }) => dockerOf(ctx).volumePlaces()),
		create: authedProcedure
			.input(VolumeCreateInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				// An NFS volume mounts a NAS share into containers; a local one does not reach outside Docker's own folder.
				await dockerOf(ctx).volumes.create(input);
				audit(ctx, "volume.create", input.name);
				return { ok: true as const };
			}),
		remove: authedProcedure
			.input(VolumeRemoveInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await dockerOf(ctx).volumes.remove(
					input.name,
					input.confirm,
					input.box,
				);
				audit(ctx, "volume.remove", at(input.name, input.box));
				return { ok: true as const };
			}),
		// Looking into a volume, read only. What is inside a volume can be anything (keys, databases), so these calls obey the
		// transport rule of the terminal and need a signed-in session, and Docker's level on the network: a listing (names)
		// is a view, a download a change. A name that looks like a secret is marked, nothing more.
		files: router({
			list: terminalShellProcedure
				.input(VolumeFilesListInput)
				.output(VolumeFilesListing)
				.query(async ({ ctx, input, signal }) => {
					const docker = dockerOf(ctx);
					const listing = await docker.volumeFiles.list(
						input.volume,
						input.path,
						signal,
					);
					// One row the first time a session looks into a volume (whatever folder it asks for first), not one per folder walked.
					if (docker.volumeListed.first(ctx.session.id, input.volume))
						audit(ctx, "volume.files.list", input.volume);
					return listing;
				}),
			// Everything below gives contents, so each is a mutation (a query would count as "view"), and only the panel has
			// them: no API token, no Assistant run.
			prepareDownload: terminalShellProcedure
				.input(VolumeFileDownloadInput)
				.output(VolumeFileTicket)
				.mutation(async ({ ctx, input, signal }) => {
					panelOnly(ctx);
					const docker = dockerOf(ctx);
					const name = input.path.slice(input.path.lastIndexOf("/") + 1);
					const secret = looksSecret(name);
					const file = { volume: input.volume, path: input.path };
					const type = input.show ? previewTypeOf(name) : undefined;
					if (input.show && !type)
						throw new NeoError(
							"INVALID",
							"This kind of file is not previewed; download it",
						);
					const found = await docker.volumeFiles.stat(
						input.volume,
						input.path,
						{
							signal,
							...(type?.kind === "image"
								? {
										max: VOLUME_FILES.IMAGE_MAX_BYTES,
										tooLarge:
											"That picture is larger than 20 MiB, the most that is shown; download it instead",
									}
								: // a player reads in pieces: any size
									type?.kind === "video" || type?.kind === "audio"
									? { max: null }
									: {}),
						},
					);
					const ticket =
						type && type.kind !== "image"
							? docker.volumeViews.issue(ctx.session.id, {
									...file,
									size: found.size,
									version: found.version,
									opened: false,
									failed: false,
								})
							: docker.volumeTickets.issue(ctx.session.id, {
									...file,
									secret,
									...(type ? { show: true } : {}),
								});
					return { ticket, name: found.name, size: found.size, secret };
				}),
			openText: terminalShellProcedure
				.input(VolumeFilesListInput)
				.output(VolumeTextResult)
				.mutation(({ ctx, input, signal }) =>
					audited(ctx, "open", `${input.volume}:${input.path}`, async () => {
						panelOnly(ctx);
						// HTML is only downloaded: the rule does not hang on the page alone
						if (isHtmlName(input.path))
							throw new NeoError(
								"INVALID",
								"An HTML file is not opened here; download it",
							);
						const docker = dockerOf(ctx);
						await requireOpenable(docker, input.volume);
						return docker.volumeFiles.text(input.volume, input.path, signal);
					}),
				),
			// A change in Docker (by its path) and in Files (checked here): the file leaves the volume and is written as the
			// login user into a folder of this server.
			copyOut: terminalShellProcedure
				.input(VolumeCopyOutInput)
				.output(VolumeCopyOutResult)
				.mutation(({ ctx, input, signal }) => {
					const to = `${input.dir === "/" ? "" : input.dir}/${input.name}`;
					return audited(
						ctx,
						"copy",
						`${input.volume}:${input.path} -> ${to}`,
						async () => {
							panelOnly(ctx);
							requireFilesChange(ctx);
							const docker = dockerOf(ctx);
							// before anything is awaited, so that an early "Stop" finds it
							const copy = docker.volumeFiles.stoppable(
								`${ctx.session.id}\n${input.id}`,
								signal,
							);
							try {
								await requireOpenable(docker, input.volume);
								return await docker.volumeFiles.copyOut(
									input,
									filesOf(ctx),
									copy.signal,
								);
							} finally {
								copy.done();
							}
						},
					);
				}),
			// "Stop" for a copy of this session. It says nothing back about the copy: the copy's own call does.
			stopCopy: terminalShellProcedure
				.input(VolumeCopyStopInput)
				.output(Ok)
				.mutation(({ ctx, input }) => {
					panelOnly(ctx);
					dockerOf(ctx).volumeFiles.stopCopy(`${ctx.session.id}\n${input.id}`);
					return { ok: true as const };
				}),
		}),
	}),

	networks: router({
		list: authedProcedure
			.input(DockerListInput)
			.output(z.array(DockerNetwork))
			.query(({ ctx, input }) => dockerOf(ctx).networks.list(input)),
		create: authedProcedure
			.input(NetworkCreateInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await dockerOf(ctx).networks.create(input);
				audit(ctx, "network.create", input.name);
				return { ok: true as const };
			}),
		remove: authedProcedure
			.input(NetworkRemoveInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await dockerOf(ctx).networks.remove(input.name);
				audit(ctx, "network.remove", input.name);
				return { ok: true as const };
			}),
	}),

	// The audit rows name the registry host, never the user name or the password.
	registries: router({
		list: authedProcedure
			.output(z.array(Registry))
			.query(({ ctx }) => dockerOf(ctx).registries.list()),
		add: authedProcedure
			.input(RegistryInput)
			.output(Registry)
			.mutation(({ ctx, input }) => {
				const added = dockerOf(ctx).registries.add(input);
				audit(ctx, "registry.add", added.host);
				return added;
			}),
		remove: authedProcedure
			.input(RegistryIdInput)
			.output(Ok)
			.mutation(({ ctx, input }) => {
				dockerOf(ctx).registries.remove(input.id);
				audit(ctx, "registry.remove", input.id);
				return { ok: true as const };
			}),
		test: authedProcedure
			.input(RegistryIdInput)
			.output(Registry)
			.mutation(async ({ ctx, input }) => {
				const result = await dockerOf(ctx).registries.test(input.id);
				audit(ctx, "registry.test", result.host);
				return result;
			}),
	}),

	logs: router({
		stream: authedProcedure
			.input(LogStreamInput)
			.subscription(({ ctx, input, signal }) => {
				const docker = dockerOf(ctx);
				return streamEvents(docker.logs, input, {
					signal,
					// The context was built when the socket opened: a revoked or expired session must not keep receiving.
					check: () => {
						if (!ctx.session || !sessionActive(ctx, ctx.session))
							throw new NeoError("UNAUTHENTICATED", "Sign in first");
					},
				});
			}),
	}),
});
