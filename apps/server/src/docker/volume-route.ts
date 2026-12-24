import {
	NeoError,
	type PreviewType,
	VOLUME_FILES,
	VolumeFileQuery,
} from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { checkAccess } from "../access/enforce.js";
import { writeAudit } from "../auth/audit.js";
import type { Session } from "../auth/sessions.js";
import type { Db } from "../db/open.js";
import { type FilesGateDeps, gate } from "../files/gate.js";
import { partOf } from "../files/ops.js";
import {
	cutWhenIdle,
	fetchDestAllowed,
	type PreviewSlot,
	PreviewSlots,
	parseRange,
	previewHeaders,
	previewSiteAllowed,
	previewTypeOf,
} from "../files/preview.js";
import { contentDisposition } from "../files/routes.js";
import type { DockerServices, VolumeViewTicketValue } from "./services.js";
import type { VolumeDownload } from "./volume-files.js";

export interface VolumeRouteDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	docker: () => DockerServices | undefined;
	/** Audits a call that the access policy refused. */
	refusedAccess?: (reason: string, ip: string, actor: string) => void;
	/** How long a shown file may send nothing (`VIEW_IDLE_MS`; tests shorten it). */
	readonly idleMs?: number | undefined;
	/** How long a player's request waits for a place that is about to be free (`PLACE_WAIT_MS`; tests shorten it). */
	readonly placeWaitMs?: number | undefined;
}

/** A killed reader gives its place back when its output closes, which the driver forces after 2 s. */
const PLACE_WAIT_MS = 4_000;

const STATUS: Partial<Record<NeoError["code"], number>> = {
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
	INVALID: 400,
	CONFLICT: 409,
};

const gone = {
	error: "That download is not ready any more; start it again",
};

type Showing =
	{ ok: true; type: PreviewType } | { ok: false; code: number; error: string };

/** What the page may show this file as in this request, judged as the preview of own files judges it; or why not. */
function showing(request: FastifyRequest, path: string): Showing {
	const type = previewTypeOf(path.slice(path.lastIndexOf("/") + 1));
	if (!type)
		return {
			ok: false,
			code: 415,
			error: "This kind of file is not previewed",
		};
	const dest = request.headers["sec-fetch-dest"];
	if (
		!previewSiteAllowed(request.headers["sec-fetch-site"]) ||
		!fetchDestAllowed(type.kind, dest === undefined ? undefined : String(dest))
	)
		return { ok: false, code: 403, error: "Forbidden" };
	return { ok: true, type };
}

function sendError(reply: FastifyReply, error: unknown) {
	if (error instanceof NeoError)
		return reply.code(STATUS[error.code] ?? 500).send({ error: error.message });
	throw error;
}

/**
 * `GET /api/docker/volume-file?ticket=` sends one file of a volume. The ticket comes from
 * `docker.volumes.files.prepareDownload`, a change in Docker's eyes; it belongs to the session. A download's ticket works
 * once, lasts a minute and answers as an attachment; with `show` a picture answers inline, once, and a video, a sound or a
 * PDF inline and again and again, with byte ranges. The gate runs first, like the file browser's downloads, and every
 * request needs Docker "full" on the network it comes from.
 */
export function registerVolumeFileRoute(
	app: FastifyInstance,
	deps: VolumeRouteDeps,
): void {
	// Players and PDF viewers, apart from the downloads: one more ends the oldest.
	const views = new PreviewSlots(
		VOLUME_FILES.VIEWS_PER_SESSION,
		VOLUME_FILES.VIEWS_AT_ONCE,
	);
	const idle = () => deps.idleMs ?? VOLUME_FILES.VIEW_IDLE_MS;

	// Places whose caller has left while the reader was starting, by session: each resolves when its place is free.
	const leaving = new Map<string, Set<Promise<void>>>();

	/**
	 * A place for one more reader of the session. A player drops and repeats requests while they start, and a place is held
	 * until its reader is gone: where one of the session's own is about to be free, this waits for it, until the caller
	 * leaves or the time is over. Nothing is freed early: the places are what bounds the containers.
	 */
	async function place(
		session: string,
		left: AbortSignal,
	): Promise<PreviewSlot | null> {
		let slot = views.take(session);
		if (slot) return slot;
		const over = AbortSignal.any([
			left,
			AbortSignal.timeout(deps.placeWaitMs ?? PLACE_WAIT_MS),
		]);
		const given = new Promise<void>((resolve) =>
			over.addEventListener("abort", () => resolve(), { once: true }),
		);
		while (!slot && !over.aborted) {
			const own = leaving.get(session);
			if (!own?.size) break;
			// Whatever has resolved is forgotten before the next turn: each turn waits for something new or ends the loop. A
			// loop of microtasks alone would stop neod, as no timer and no `close` runs under it.
			await Promise.race([
				...[...own].map((one) => one.then(() => void own.delete(one))),
				given,
			]);
			if (!left.aborted) slot = views.take(session);
		}
		return slot;
	}

	const audit = (
		session: Session,
		ip: string,
		action: string,
		file: { volume: string; path: string },
	) =>
		writeAudit(deps.db, deps.clock(), {
			actor: session.ownerId,
			action,
			target: `${file.volume}:${file.path}`,
			ip,
		});

	/** One request of a player: a piece of the one version of the file that its ticket was made for. */
	async function view(
		request: FastifyRequest,
		reply: FastifyReply,
		docker: DockerServices,
		{ session, ip }: { session: Session; ip: string },
		held: VolumeViewTicketValue,
	) {
		const shown = showing(request, held.path);
		if (!shown.ok) return reply.code(shown.code).send({ error: shown.error });
		const range = parseRange(request.headers.range);
		let part = { start: 0, size: held.size };
		if (range !== null) {
			// An answer to "from here on" is one piece; a range with an end is what was asked for.
			const asked =
				"start" in range && range.end === null
					? {
							start: range.start,
							end: range.start + VOLUME_FILES.VIEW_PIECE_BYTES - 1,
						}
					: range;
			const found = partOf(asked, held.size);
			if (!found)
				return reply
					.code(416)
					.header("content-range", `bytes */${held.size}`)
					.send({ error: "That range is not in the file" });
			part = found;
		}
		let slot: PreviewSlot | null = null;
		let file: VolumeDownload | undefined;
		let free = () => {};
		const freed = new Promise<void>((resolve) => {
			free = resolve;
		});
		const release = () => {
			slot?.release();
			// given back: the `close` that may still come must not list it as a place that is about to be free
			slot = null;
			free();
			leaving.get(session.id)?.delete(freed);
		};
		// the place is given back when the reader is gone
		const end = () => void file?.abort().then(release);
		// Registered before the waits below: a player gives up on requests all the time, and a `close` that has already
		// happened is never heard. It also stops a container that has not answered yet.
		const left = new AbortController();
		reply.raw.once("close", () => {
			left.abort();
			if (file) end();
			else if (slot) {
				const own = leaving.get(session.id) ?? new Set();
				leaving.set(session.id, own.add(freed));
			}
		});
		slot = await place(session.id, left.signal);
		if (left.signal.aborted) {
			release();
			return reply;
		}
		if (!slot)
			return reply.code(503).send({
				error: "Too many files of volumes are being opened; try again",
			});
		try {
			file = await docker.volumeFiles.view(
				held.volume,
				held.path,
				held,
				part,
				left.signal,
			);
		} catch (error) {
			release();
			if (!left.signal.aborted && !held.failed) {
				held.failed = true;
				audit(session, ip, "volume.files.open.failed", held);
			}
			return sendError(reply, error);
		}
		if (left.signal.aborted) {
			end();
			return reply;
		}
		const opened = file;
		slot.setStop(() => opened.abort());
		if (!held.opened) {
			held.opened = true;
			audit(session, ip, "volume.files.open", held);
		}
		if (range !== null)
			reply
				.code(206)
				.header(
					"content-range",
					`bytes ${part.start}-${part.start + part.size - 1}/${held.size}`,
				);
		// No ranges are offered for a PDF, as for own files: a browser's viewer keeps the first, full answer.
		if (shown.type.kind !== "pdf") reply.header("accept-ranges", "bytes");
		return reply
			.headers(
				previewHeaders(shown.type, contentDisposition(file.name, "inline")),
			)
			.header("content-length", String(part.size))
			.send(cutWhenIdle(file.body, idle(), () => reply.raw.destroy()));
	}

	app.get(
		VOLUME_FILES.DOWNLOAD_PATH,
		// `ownCsp`: a shown file keeps its own policy (a download gets the panel's). No HEAD: it would use up a ticket.
		{ config: { ownCsp: true }, exposeHeadRoute: false },
		async (request, reply) => {
			const decision = gate(deps, request, { mutating: false });
			if (!decision.ok)
				return reply.code(decision.status).send({ error: decision.error });
			const { session, ip } = decision;
			// The ticket was a change in Docker's eyes, and the file is what it gives: a network that may only view gets none,
			// also with a ticket made on another network.
			try {
				checkAccess(
					{
						network: deps.networkOf(request.raw),
						session,
						deps: { db: deps.db },
					},
					"docker",
					"change",
				);
			} catch (error) {
				if (!(error instanceof NeoError)) throw error;
				deps.refusedAccess?.("docker change", ip, session.ownerId);
				return reply.code(403).send({ error: error.message });
			}
			const docker = deps.docker();
			if (!docker)
				return reply.code(404).send({ error: "Docker is not enabled" });
			const query = VolumeFileQuery.safeParse(request.query);
			if (!query.success) return reply.code(400).send({ error: "Bad ticket" });
			const player = docker.volumeViews.peek(session.id, query.data.ticket);
			if (player) return view(request, reply, docker, decision, player);
			const held = docker.volumeTickets.take(session.id, query.data.ticket);
			if (!held) return reply.code(404).send(gone);
			const shown = held.show ? showing(request, held.path) : undefined;
			if (shown && !shown.ok)
				return reply.code(shown.code).send({ error: shown.error });
			const action = shown ? "volume.files.open" : "volume.files.download";
			const left = new AbortController();
			reply.raw.once("close", () => left.abort());
			try {
				const download = await docker.volumeFiles.download(
					held.volume,
					held.path,
					left.signal,
				);
				if (shown && download.size > VOLUME_FILES.IMAGE_MAX_BYTES) {
					download.abort();
					throw new NeoError(
						"INVALID",
						"That picture has grown too large to be shown; download it instead",
					);
				}
				audit(session, ip, action, held);
				// a caller that has left is not sent a stream that is already broken off
				if (left.signal.aborted) {
					download.abort();
					return reply;
				}
				reply.raw.once("close", () => download.abort());
				reply.headers(
					shown
						? previewHeaders(
								shown.type,
								contentDisposition(download.name, "inline"),
							)
						: {
								"content-type": "application/octet-stream",
								"content-disposition": contentDisposition(download.name),
								"cache-control": "no-store",
							},
				);
				return reply
					.header("content-length", String(download.size))
					.send(
						shown
							? cutWhenIdle(download.body, idle(), () => reply.raw.destroy())
							: download.body,
					);
			} catch (error) {
				audit(session, ip, `${action}.failed`, held);
				return sendError(reply, error);
			}
		},
	);
}
