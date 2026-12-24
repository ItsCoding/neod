import { Readable } from "node:stream";
import {
	FILE_PREVIEW_TYPES,
	FILES,
	FileArchiveQuery,
	FileDownloadQuery,
	type FilesErrorCode,
	type FilesWhere,
	FileUploadQuery,
	fileExtension,
	NeoError,
} from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { checkAccess } from "../access/enforce.js";
import { writeAudit } from "../auth/audit.js";
import type { Session } from "../auth/sessions.js";
import type { Db } from "../db/open.js";
import { type FilesGateDeps, type Gate, gate } from "./gate.js";
import { type MachineFiles, MachineFilesRefusal } from "./machines.js";
import {
	countsAsOpening,
	cutWhenIdle,
	fetchDestAllowed,
	PreviewSlots,
	parseRange,
	previewPolicy,
} from "./preview.js";
import type { AllowShells } from "./servers.js";
import {
	FilesFailure,
	type FilesService,
	type PreviewDownload,
} from "./service.js";
import type { Tickets } from "./tickets.js";

const STATUS: Record<FilesErrorCode, number> = {
	NOT_FOUND: 404,
	PERMISSION: 403,
	EXISTS: 409,
	NOT_EMPTY: 409,
	NOT_DIR: 400,
	IS_DIR: 400,
	INVALID: 400,
	TOO_LARGE: 413,
	CROSS_DEVICE: 400,
	NO_SPACE: 507,
	READ_ONLY: 400,
	LOOP: 400,
	INCOMPLETE: 400,
	IO: 500,
	UNSUPPORTED: 501,
};

/**
 * The value of a `Content-Disposition` header (`attachment`, or `inline` for a preview) for a file name that may hold
 * anything a file system allows: quotes, backslashes, semicolons, line breaks, non-ASCII. The plain `filename` is ASCII
 * with everything unusual replaced; `filename*` (RFC 5987) carries the real name percent-encoded.
 */
export function contentDisposition(
	rawName: string,
	type: "attachment" | "inline" = "attachment",
): string {
	// A lone surrogate (a name from a machine's helper) would make encodeURIComponent throw.
	const name = rawName.replace(
		/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
		"�",
	);
	const plain =
		name
			.replace(/[^\x20-\x7e]|["\\%;/]/g, "_")
			.trim()
			.slice(0, 120) || "download";
	const encoded = encodeURIComponent(name).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `${type}; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

function sendFailure(reply: FastifyReply, error: unknown) {
	if (error instanceof FilesFailure) {
		return reply
			.code(STATUS[error.filesCode])
			.send({ error: error.message, code: error.filesCode });
	}
	if (error instanceof NeoError) {
		const status =
			error instanceof MachineFilesRefusal
				? error.status
				: error.code === "UNAVAILABLE"
					? 503
					: 400;
		// "NEOD": the page does not count it as the other computer not answering
		return reply
			.code(status)
			.send({ error: error.message, ...(error.neodOwn && { code: "NEOD" }) });
	}
	throw error;
}

/** A path as the audit log shows it: on a machine, with the machine's name in front. */
export const auditPath = (service: FilesService, path: string) =>
	service.auditAs === undefined ? path : `${service.auditAs}:${path}`;

/** What a ticket of a zip download stands for: the files it is about (host or a machine), the folder and the names chosen in it. */
export interface ArchiveTicketValue {
	where: FilesWhere;
	dir: string;
	names: string[];
}

export interface FilesRoutesDeps extends FilesGateDeps {
	/** The prepared zip downloads (`files.archivePrepare` makes the tickets). Without it `GET /api/files/archive` answers 404. */
	archiveTickets?: Tickets<ArchiveTicketValue>;
	db: Db;
	clock: () => number;
	service: () => FilesService | undefined;
	/** Finds the service of a machine from a terminal session (see machines.ts); without it only the host is served. */
	machines?: MachineFiles;
	/** Audits a call that the access policy refused (a saved server's files need `shells`). */
	refusedAccess?: (reason: string, ip: string, actor: string) => void;
	/** The `terminal` feature is on. */
	enabled: () => boolean;
	/** How long a preview stream may send nothing (60 s; tests shorten it). */
	readonly previewIdleMs?: number | undefined;
}

/**
 * `PUT /api/files/upload?dir=&name=&overwrite=` (the body is the file, streamed; `Content-Length` required),
 * `GET /api/files/download?path=` (streamed, as an attachment), `GET /api/files/preview?path=` (inline, with byte
 * ranges) and `GET /api/files/archive?ticket=`. All pass `gate` first. See docs/files-browser.md.
 */
export function registerFilesRoutes(
	app: FastifyInstance,
	deps: FilesRoutesDeps,
	maxUploadBytes: number,
): void {
	const audit = (
		actor: string,
		ip: string,
		action: string,
		target: string,
	): void => {
		writeAudit(deps.db, deps.clock(), { actor, action, target, ip });
	};
	/**
	 * Saved servers and machines are shells on other computers: their files need `shells` on this network as well, and only
	 * the panel's own session reaches them.
	 */
	const allowShells =
		(request: FastifyRequest, session: Session, ip: string): AllowShells =>
		(kind, what) => {
			const refused = (message: string) => {
				deps.refusedAccess?.(`shells ${kind}`, ip, session.ownerId);
				return new MachineFilesRefusal(403, "FORBIDDEN", message);
			};
			if (session.tokenId !== undefined)
				throw refused(
					`${what === "server" ? "Saved servers" : "Machines"} are not available to API tokens.`,
				);
			try {
				checkAccess(
					{
						network: deps.networkOf(request.raw),
						session,
						deps: { db: deps.db },
					},
					"shells",
					kind,
				);
			} catch (error) {
				if (error instanceof NeoError) throw refused(error.message);
				throw error;
			}
		};
	/**
	 * The service a call is for: the host's, or the one of the machine or saved server that the call names (or that its
	 * terminal session runs on).
	 */
	const serviceFor = (
		request: FastifyRequest,
		{ session, ip }: { session: Session; ip: string },
		where: FilesWhere,
		mutating: boolean,
	): FilesService | undefined => {
		if (
			where.session === undefined &&
			where.server === undefined &&
			where.machine === undefined
		)
			return deps.service();
		// never the host's files for a call that names a server or a machine, also where nothing can serve one
		if (
			!deps.machines &&
			(where.server !== undefined || where.machine !== undefined)
		)
			throw new MachineFilesRefusal(
				501,
				"UNAVAILABLE",
				where.server === undefined
					? "Files of machines are not available here yet."
					: "Files on saved servers are not available here yet.",
			);
		return deps.machines?.forCall(where, {
			mutating,
			allow: allowShells(request, session, ip),
		});
	};
	/** Whether any service could answer (the routes answer 404 "not enabled" when none could). */
	const anyService = () =>
		deps.service() !== undefined || deps.machines !== undefined;

	// Encapsulated: this scope has one body parser, a stream for application/octet-stream, and nothing else. Fastify's
	// built-in json and text parsers would buffer the body (up to the route's 4 GiB limit) in memory, so an anonymous
	// request must be answered before any body parsing: the gate runs in onRequest, which comes first.
	const decisions = new WeakMap<object, Gate & { ok: true }>();
	void app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser(
			"application/octet-stream",
			(_request, payload, done) => done(null, payload),
		);
		scope.addHook("onRequest", async (request, reply) => {
			if (request.method !== "PUT") return;
			const decision = gate(deps, request, { mutating: true });
			if (!decision.ok) {
				reply.header("connection", "close");
				return reply.code(decision.status).send({ error: decision.error });
			}
			if (!deps.enabled() || !anyService()) {
				reply.header("connection", "close");
				return reply.code(404).send({ error: "Files are not enabled" });
			}
			const hasBody =
				(request.headers["content-length"] ?? "0") !== "0" ||
				request.headers["transfer-encoding"] !== undefined;
			if (
				hasBody &&
				!String(request.headers["content-type"] ?? "").startsWith(
					"application/octet-stream",
				)
			) {
				reply.header("connection", "close");
				return reply
					.code(415)
					.send({ error: "The file must be sent as application/octet-stream" });
			}
			decisions.set(request, decision);
		});

		scope.put(
			FILES.UPLOAD_PATH,
			{ bodyLimit: maxUploadBytes },
			async (request, reply) => {
				const decision = decisions.get(request);

				if (!decision) {
					reply.header("connection", "close");
					return reply.code(401).send({ error: "Sign in first" });
				}
				const query = FileUploadQuery.safeParse(request.query);
				// No Content-Length and no Transfer-Encoding is a request without a body (an empty file). A chunked body has no size to announce.
				const length =
					request.headers["content-length"] ??
					(request.headers["transfer-encoding"] === undefined
						? "0"
						: undefined);
				if (
					!query.success ||
					typeof length !== "string" ||
					!/^\d{1,16}$/.test(length)
				) {
					request.raw.resume();
					reply.header("connection", "close");
					return reply.code(400).send({
						error: query.success
							? "A Content-Length is required"
							: `Bad upload: ${query.error.issues[0]?.path.join(".") ?? "query"} ${query.error.issues[0]?.message ?? ""}`.trim(),
					});
				}
				let service: FilesService | undefined;
				try {
					// A change in a machine's files needs the session's controller.
					service = serviceFor(request, decision, query.data, true);
				} catch (error) {
					request.raw.resume();
					reply.header("connection", "close");
					return sendFailure(reply, error);
				}
				if (!service) {
					request.raw.resume();
					reply.header("connection", "close");
					return reply.code(404).send({ error: "Files are not enabled" });
				}
				const size = Number(length);
				if (size > service.maxUploadBytes) {
					request.raw.resume();
					reply.header("connection", "close");
					return reply.code(413).send({
						error: "That file is larger than the upload limit",
						code: "TOO_LARGE",
						limit: service.maxUploadBytes,
					});
				}
				const { dir, name } = query.data;
				const overwrite = query.data.overwrite === "1";
				const target = auditPath(service, `${dir === "/" ? "" : dir}/${name}`);
				const abort = new AbortController();
				request.raw.once("close", () => {
					if (!request.raw.complete) abort.abort();
				});
				// A request with no body carries no stream: the file is empty.
				const stream =
					(request.body as Readable | undefined) ?? Readable.from([]);
				try {
					const done = await service.upload({
						dir,
						name,
						size,
						overwrite,
						stream,
						signal: abort.signal,
					});
					audit(decision.session.ownerId, decision.ip, "files.upload", target);
					return reply
						.code(200)
						.send({ ok: true, size: done.size, name: done.name });
				} catch (error) {
					audit(
						decision.session.ownerId,
						decision.ip,
						"files.upload.failed",
						target,
					);
					// The rest of the body is not wanted: drop it and close the connection.
					request.raw.resume();
					reply.header("connection", "close");
					return sendFailure(reply, error);
				}
			},
		);
	});

	app.get(FILES.DOWNLOAD_PATH, async (request, reply) => {
		const decision = gate(deps, request, { mutating: false });
		if (!decision.ok) {
			return reply.code(decision.status).send({ error: decision.error });
		}
		if (!deps.enabled() || !anyService()) {
			return reply.code(404).send({ error: "Files are not enabled" });
		}
		const query = FileDownloadQuery.safeParse(request.query);
		if (!query.success) return reply.code(400).send({ error: "Bad path" });
		let service: FilesService | undefined;
		try {
			// Reading a machine's files does not need the controller: a watching device sees the terminal anyway.
			service = serviceFor(request, decision, query.data, false);
		} catch (error) {
			return sendFailure(reply, error);
		}
		if (!service)
			return reply.code(404).send({ error: "Files are not enabled" });
		const shown = auditPath(service, query.data.path);
		try {
			const download = await service.download(query.data.path);
			audit(decision.session.ownerId, decision.ip, "files.download", shown);
			reply.raw.once("close", () => {
				download.abort();
				download.done();
			});
			return reply
				.header("content-type", "application/octet-stream")
				.header("content-length", String(download.size))
				.header("content-disposition", contentDisposition(download.name))
				.header("cache-control", "no-store")
				.send(download.body);
		} catch (error) {
			audit(
				decision.session.ownerId,
				decision.ip,
				"files.download.failed",
				shown,
			);
			return sendFailure(reply, error);
		}
	});

	// A file shown by the page itself. Only the types of the table, with the content type from the table: a file is never
	// served as something that could run in neo's origin. `ownCsp` keeps the app-wide hook from replacing the policy.
	const previews = new PreviewSlots(
		FILES.PREVIEW_SLOTS,
		FILES.PREVIEW_SLOTS_TOTAL,
	);
	app.get(
		FILES.PREVIEW_PATH,
		// No HEAD: it would start a helper and count as an opening, and nothing asks with it.
		{ config: { ownCsp: true }, exposeHeadRoute: false },
		async (request, reply) => {
			const decision = gate(deps, request, { mutating: false });
			if (!decision.ok) {
				return reply.code(decision.status).send({ error: decision.error });
			}
			if (!deps.enabled() || !anyService()) {
				return reply.code(404).send({ error: "Files are not enabled" });
			}
			const query = FileDownloadQuery.safeParse(request.query);
			if (!query.success) return reply.code(400).send({ error: "Bad path" });
			// Stricter than the gate, which lets a same-site page through: only neo's own page shows a preview.
			const site = request.headers["sec-fetch-site"];
			if (site !== undefined && site !== "same-origin") {
				return reply.code(403).send({ error: "Forbidden" });
			}
			const { path } = query.data;
			const extension = fileExtension(path.slice(path.lastIndexOf("/") + 1));
			const type =
				extension !== null && Object.hasOwn(FILE_PREVIEW_TYPES, extension)
					? FILE_PREVIEW_TYPES[extension]
					: undefined;
			if (!type) {
				return reply
					.code(415)
					.send({ error: "This kind of file is not previewed" });
			}
			const dest = request.headers["sec-fetch-dest"];
			if (
				!fetchDestAllowed(
					type.kind,
					dest === undefined ? undefined : String(dest),
				)
			) {
				return reply.code(403).send({ error: "Forbidden" });
			}
			let service: FilesService | undefined;
			try {
				// Like a download: a device that only watches may look at a machine's files.
				service = serviceFor(request, decision, query.data, false);
			} catch (error) {
				return sendFailure(reply, error);
			}
			if (!service)
				return reply.code(404).send({ error: "Files are not enabled" });
			const range = parseRange(request.headers.range);
			const note = (action: string) => {
				if (countsAsOpening(range)) {
					audit(
						decision.session.ownerId,
						decision.ip,
						action,
						auditPath(service, path),
					);
				}
			};
			const slot = previews.take(decision.session.id);
			if (!slot) {
				return reply
					.code(503)
					.send({ error: "Too many previews are opening; try again" });
			}
			let file: PreviewDownload | undefined;
			const end = () => {
				file?.abort();
				file?.done();
				slot.release();
			};
			// Registered before the wait below: a player gives up on requests all the time, and a `close` that has already
			// happened is never heard. While the helper is still being asked, the slot stays taken: the helper is running.
			let gone = false;
			reply.raw.once("close", () => {
				gone = true;
				if (file) end();
			});
			try {
				file = await service.preview(path, range);
			} catch (error) {
				slot.release();
				note("files.preview.failed");
				return sendFailure(reply, error);
			}
			if (gone) {
				end();
				return reply;
			}
			const opened = file;
			slot.setStop(() => opened.abort());
			if (range !== null && (file.unsatisfiable || file.size === 0)) {
				end();
				return reply
					.code(416)
					.header("content-range", `bytes */${file.total}`)
					.send({ error: "That range is not in the file" });
			}
			note("files.preview");
			if (range !== null) {
				reply
					.code(206)
					.header(
						"content-range",
						`bytes ${file.start}-${file.start + file.size - 1}/${file.total}`,
					);
			}
			// No ranges are offered for a PDF: a browser's viewer then keeps the first, full answer, and does not send
			// follow-up requests of its own, whose headers are not known to pass the checks above.
			if (type.kind !== "pdf") reply.header("accept-ranges", "bytes");
			return reply
				.header("content-type", type.contentType)
				.header("content-length", String(file.size))
				.header("content-disposition", contentDisposition(file.name, "inline"))
				.header("cache-control", "no-store")
				.header("x-content-type-options", "nosniff")
				.header("cross-origin-resource-policy", "same-origin")
				.header("content-security-policy", previewPolicy(type.kind))
				.send(
					cutWhenIdle(
						file.body,
						deps.previewIdleMs ?? FILES.PREVIEW_IDLE_MS,
						// Closing the connection ends everything that hangs on it, also when the helper is done already.
						() => reply.raw.destroy(),
					),
				);
		},
	);

	// A zip of some entries of a folder. The names come from a ticket that `files.archivePrepare` made for this session (a long
	// list of names does not fit a link), so the link carries nothing the client could change.
	app.get(FILES.ARCHIVE_PATH, async (request, reply) => {
		const decision = gate(deps, request, { mutating: false });
		if (!decision.ok) {
			return reply.code(decision.status).send({ error: decision.error });
		}
		if (!deps.enabled() || !anyService() || !deps.archiveTickets) {
			return reply.code(404).send({ error: "Files are not enabled" });
		}
		const query = FileArchiveQuery.safeParse(request.query);
		if (!query.success) return reply.code(400).send({ error: "Bad ticket" });
		const held = deps.archiveTickets.take(
			decision.session.id,
			query.data.ticket,
		);
		if (!held) {
			return reply.code(404).send({
				error: "That download is not ready any more; start it again",
			});
		}
		let service: FilesService | undefined;
		try {
			// Reading needs no controller, like a download.
			service = serviceFor(request, decision, held.where, false);
		} catch (error) {
			return sendFailure(reply, error);
		}
		if (!service)
			return reply.code(404).send({ error: "Files are not enabled" });
		const shown = `${auditPath(service, held.dir)} (${held.names.length} ${held.names.length === 1 ? "item" : "items"}: ${held.names.slice(0, 3).join(", ")}${held.names.length > 3 ? ", ..." : ""})`;
		try {
			const archive = await service.archive({
				dir: held.dir,
				names: held.names,
			});
			audit(decision.session.ownerId, decision.ip, "files.archive", shown);
			reply.raw.once("close", () => {
				archive.abort();
				archive.done();
			});
			return reply
				.header("content-type", "application/octet-stream")
				.header("content-length", String(archive.size))
				.header("content-disposition", contentDisposition(archive.name))
				.header("cache-control", "no-store")
				.send(archive.body);
		} catch (error) {
			audit(
				decision.session.ownerId,
				decision.ip,
				"files.archive.failed",
				shown,
			);
			return sendFailure(reply, error);
		}
	});
}
