import { randomUUID } from "node:crypto";
import type { DockerDriver } from "@neo/host";
import {
	ASSISTANT_BODY_MAX,
	ASSISTANT_MINUTES_MAX,
	ASSISTANT_REQUESTS_MAX,
	type AssistantAllow,
	type AssistantAppsView,
	type AssistantLeaveView,
	type AssistantNeedsOwner,
	type AssistantQuestionView,
	type AssistantReply,
	type AssistantRequest,
	type AssistantRequestRecord,
	type GatewayNames,
	type GatewayRoute,
	internalHost,
	NeoError,
	type Network,
} from "@neo/shared";
import { and, asc, count, desc, eq, gt, isNull, lt } from "drizzle-orm";
import { reachesHostOf } from "../access/container-risk.js";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	appAssistantAccess,
	appAssistantRequest,
	appPerson,
} from "../db/schema.js";
import type { ServiceGrants } from "../desktop/grants.js";
import { SVC_COOKIE } from "../gateway/caddy-config.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import type { GatewayService } from "../gateway/service.js";
import { clientOf, type LoginClient } from "./clients.js";
import { identityHeld } from "./settings.js";

// The owner's leave for one conversation of the Assistant to use one app. The OK is a click of the owner in the panel;
// this file holds what bounds it afterwards, and everything is asked again at every request: the time, the owner's sign-in
// that gave it, the address as it was at the OK, and what the app's containers can reach. A request goes the way a
// visitor's does, through the gateway, with a grant that lives for that one request and never leaves neod. Every request is
// written down before it is sent.

/** How long the record of a leave and its requests is kept. */
export const ASSISTANT_KEEP_MS = 30 * 24 * 3_600_000;
/** Read past the body's limit, so that nothing to be cut out is split at the end. */
const BODY_MARGIN = 8192;
const MAX_COOKIES = 50;
const MAX_COOKIE_VALUE = 4096;
const OFFERED = ["stack", "machine", "app"];
const CHANGING = ["POST", "PUT", "PATCH", "DELETE"];
const TEXT =
	/^\s*(text\/|application\/(json|xml|javascript|x-www-form-urlencoded)\b|[^;]*\+(json|xml)\b)/i;
/** Anything shaped like a signed token, also one the end of the text cut short. */
const TOKEN_SHAPED = /eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*){1,2}/g;

const NO_LEAVE =
	"The owner has not allowed this, or the time is over. They can allow it in the panel.";
const USED_UP = `The ${ASSISTANT_REQUESTS_MAX} requests of this leave are used up.`;

type Row = typeof appAssistantAccess.$inferSelect;

/** Who did it, for the audit log. */
type Who = { actor?: string; ip?: string };

interface Target {
	route: GatewayRoute;
	client: LoginClient;
	host: string;
}

/** Whether a leave runs, asked for every grant that hangs on it. */
export function assistantLive(
	db: Db,
	now: number,
	id: string,
	isLive: (sessionId: string) => boolean,
): boolean {
	const row = db
		.select({
			sessionId: appAssistantAccess.sessionId,
			expiresAt: appAssistantAccess.expiresAt,
			endedAt: appAssistantAccess.endedAt,
		})
		.from(appAssistantAccess)
		.where(eq(appAssistantAccess.id, id))
		.get();
	return (
		row !== undefined &&
		row.endedAt === null &&
		now < row.expiresAt &&
		isLive(row.sessionId)
	);
}

/**
 * Why a stack's containers keep it from the Assistant: one of them can reach the server, or neod cannot judge it. Null:
 * none does. Asked at the OK and at every request.
 */
export function judgeStack(deps: {
	containersOf: (
		stackId: string,
	) => Promise<ReadonlyArray<{ id: string; name: string }> | null>;
	docker: Pick<DockerDriver, "container" | "volumes">;
}): (stackId: string) => Promise<string | null> {
	const unjudged =
		"neod cannot judge what the containers of this app can reach.";
	return async (stackId) => {
		try {
			const containers = await deps.containersOf(stackId);
			if (!containers?.length) return unjudged;
			for (const { id, name } of containers) {
				const record = await deps.docker.container(id);
				if (!record) return unjudged;
				const reaches = await reachesHostOf(deps.docker, record);
				if (reaches) return `${name}: ${reaches}`;
			}
			return null;
		} catch {
			return unjudged;
		}
	};
}

/** Why a path is not sent; null: it is. Only a path written plainly, and never one that neod answers itself. */
export function refusedPath(path: string): string | null {
	const no = "That path is not sent.";
	if (!path.startsWith("/") || path.startsWith("//")) return no;
	if (!/^[\u0021-\u007e]*$/.test(path) || /[\\#]/.test(path)) return no;
	let plain = path.split("?", 1)[0] ?? "";
	for (let turn = 0; /%[0-9a-f]{2}/i.test(plain); turn++) {
		if (turn === 3) return no;
		try {
			plain = decodeURIComponent(plain);
		} catch {
			return no;
		}
	}
	plain = plain.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
	if (plain.split("/").some((part) => part === "." || part === "..")) return no;
	return plain.toLowerCase().startsWith("/.well-known/neo-")
		? "That address is neod's own."
		: null;
}

export interface AssistantAccessDeps {
	db: Db;
	clock: () => number;
	routes: () => GatewayRoute[];
	names: () => GatewayNames | null;
	gateway: Pick<
		GatewayService,
		"assertRouteUpstream" | "appRequest" | "ownAddress" | "ownRequestProblem"
	>;
	grants: ServiceGrants;
	/** Whether a session of the panel is still good. */
	isLive: (sessionId: string) => boolean;
	/** The network a request from this address is judged to be on. */
	network: (address: string) => Network;
	/** Why a stack's containers keep it from the Assistant; null: none of them does. */
	stack: (stackId: string) => Promise<string | null>;
}

export type AssistantAccess = ReturnType<typeof createAssistantAccess>;

export function createAssistantAccess(d: AssistantAccessDeps) {
	const { db, clock } = d;
	/** The app's own cookies, per leave and in memory only: gone with the leave or a restart. */
	const jars = new Map<
		string,
		Map<string, { value: string; readable: boolean }>
	>();

	/** The addresses a leave can be asked for: with sign-in, of a stack, a machine or an app of the owner's own. */
	const offered = (): Target[] => {
		const names = d.names();
		if (!names) return [];
		return d.routes().flatMap((route) => {
			if (route.auth !== "login" || !OFFERED.includes(route.owner.kind))
				return [];
			const client = clientOf(db, route.owner);
			return client
				? [{ route, client, host: internalHost(route.label, names) }]
				: [];
		});
	};
	const target = (routeId: string): Target => {
		const found = offered().find((t) => t.route.id === routeId);
		if (!found)
			throw new NeoError(
				"NOT_FOUND",
				"There is no address with sign-in that the Assistant could use under this id.",
			);
		return found;
	};
	const upstreamOf = (route: GatewayRoute) =>
		JSON.stringify(
			Object.entries(route.upstream).sort(([a], [b]) => a.localeCompare(b)),
		);
	/** The address as it was at the OK: the same rules, name and place. */
	const sameAs = (row: Row, t: Target) =>
		t.host === row.host &&
		t.client.id === row.clientId &&
		upstreamOf(t.route) === row.upstream;

	/** Why this address is not for the Assistant now; null: it is. */
	const refusalOf = async (t: Target): Promise<string | null> => {
		try {
			d.gateway.assertRouteUpstream(t.route);
		} catch (error) {
			return error instanceof NeoError
				? error.message
				: "neod cannot use this address.";
		}
		// never neod itself, the one behind this gateway included
		if (otherNeodsOf(db, [t.route]).size > 0)
			return "This address leads to another neod, which the Assistant is not given.";
		if (identityHeld(db, t.route.owner, t.client))
			return "neod holds back who signed in at this address: the app is also reached past neod.";
		// its request comes from this server's own address, at home or on Tailscale
		if ((await d.gateway.ownAddress(t.route.id)) === null)
			return t.route.access.kind === "any"
				? "The gateway is not running."
				: "This address is open only to addresses that neod's own request does not come from, so the Assistant cannot reach it.";
		const unchecked = await d.gateway.ownRequestProblem(t.route.id);
		if (unchecked) return unchecked;
		if (t.route.owner.kind !== "stack") return null;
		try {
			return await d.stack(t.route.owner.id);
		} catch {
			return "neod cannot judge what the containers of this app can reach.";
		}
	};

	const requestsOf = (id: string) =>
		db
			.select({ n: count() })
			.from(appAssistantRequest)
			.where(eq(appAssistantRequest.accessId, id))
			.get()?.n ?? 0;

	const end = (row: Pick<Row, "id" | "host">, by: Who = {}) => {
		jars.delete(row.id);
		const { changes } = db
			.update(appAssistantAccess)
			.set({ endedAt: clock() })
			.where(
				and(
					eq(appAssistantAccess.id, row.id),
					isNull(appAssistantAccess.endedAt),
				),
			)
			.run();
		if (changes > 0)
			writeAudit(db, clock(), {
				action: "app-login.assistant.ended",
				target: row.host,
				...by,
			});
	};

	const open = () =>
		db
			.select()
			.from(appAssistantAccess)
			.where(
				and(
					isNull(appAssistantAccess.endedAt),
					gt(appAssistantAccess.expiresAt, clock()),
				),
			)
			.orderBy(desc(appAssistantAccess.createdAt))
			.all();

	/** Ends for good what can no longer be used: the owner signed out, or the address is not the one of the OK. */
	const settle = () => {
		const targets = offered();
		for (const row of open())
			if (!d.isLive(row.sessionId) || !targets.some((t) => sameAs(row, t)))
				end(row);
		for (const id of jars.keys())
			if (!assistantLive(db, clock(), id, d.isLive)) jars.delete(id);
	};

	const sweep = () => {
		db.delete(appAssistantAccess)
			.where(lt(appAssistantAccess.createdAt, clock() - ASSISTANT_KEEP_MS))
			.run();
	};

	const view = (row: Row): AssistantLeaveView => {
		const running = assistantLive(db, clock(), row.id, d.isLive);
		return {
			id: row.id,
			chatId: row.chatId,
			name: row.name,
			host: row.host,
			createdAt: row.createdAt,
			expiresAt: row.expiresAt,
			endedAt: row.endedAt,
			state: running
				? "running"
				: row.endedAt === null && clock() >= row.expiresAt
					? "expired"
					: "ended",
			running,
			requests: requestsOf(row.id),
		};
	};

	const recorded = () =>
		db
			.select()
			.from(appAssistantAccess)
			.where(gt(appAssistantAccess.createdAt, clock() - ASSISTANT_KEEP_MS));

	/** Takes the app's cookies of an answer into the leave's jar. neod's own names are never kept. */
	const keep = (accessId: string, lines: string[]) => {
		const jar = jars.get(accessId) ?? new Map();
		jars.set(accessId, jar);
		for (const line of lines) {
			const [pair = "", ...attributes] = line.split(";");
			const at = pair.indexOf("=");
			const name = pair.slice(0, at).trim();
			const value = pair.slice(at + 1).trim();
			if (at < 1 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
			if (/^(__host-|__secure-)?neo[_-]/i.test(name)) continue;
			const flags = attributes.map((a) => a.trim().toLowerCase());
			const gone = flags.some((flag) => {
				if (flag.startsWith("max-age=")) return Number(flag.slice(8)) <= 0;
				return (
					flag.startsWith("expires=") && Date.parse(flag.slice(8)) <= clock()
				);
			});
			if (gone || value.length > MAX_COOKIE_VALUE) jar.delete(name);
			else if (jar.has(name) || jar.size < MAX_COOKIES)
				jar.set(name, { value, readable: !flags.includes("httponly") });
		}
	};
	/** The request-forgery value a page script of the app could read. */
	const csrfOf = (accessId: string): string | null => {
		for (const [name, cookie] of jars.get(accessId) ?? [])
			if (cookie.readable && /csrf|xsrf/i.test(name)) return cookie.value;
		return null;
	};
	/** What must not come back: the grant, the app's cookies (but the request-forgery one) and signed tokens. */
	const cleaner = (accessId: string, grant: string) => {
		const csrf = csrfOf(accessId);
		const secrets = [
			grant,
			...[...(jars.get(accessId)?.values() ?? [])].map((c) => c.value),
		].filter((value) => value.length >= 6 && value !== csrf);
		return (text: string) =>
			secrets
				.reduce((all, value) => all.replaceAll(value, "[removed]"), text)
				.replace(TOKEN_SHAPED, "[removed]");
	};

	const ownerPerson = () =>
		db
			.select({ id: appPerson.id })
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get()?.id;

	return {
		/** `chatId`: only that conversation's leave is named; without one (the panel) whichever runs. */
		apps(chatId?: string): AssistantAppsView {
			settle();
			const leave = open().find(
				(row) => chatId === undefined || row.chatId === chatId,
			);
			return {
				apps: offered().map((t) => ({
					route: t.route.id,
					name: t.client.name,
					host: t.host,
				})),
				leave: leave ? view(leave) : null,
			};
		},

		async question(routeId: string): Promise<AssistantQuestionView> {
			const t = target(routeId);
			return {
				name: t.client.name,
				host: t.host,
				passkey: t.client.policy.require === "passkey",
				unseen: t.route.owner.kind !== "stack",
				refused: await refusalOf(t),
			};
		},

		/**
		 * The owner's OK. `confirm` spends their confirmation (with a passkey where the address asks for one) and is called
		 * only when everything else holds, so that a refusal does not use it up.
		 */
		async allow(
			sessionId: string,
			input: AssistantAllow,
			confirm: (passkey: boolean) => void,
			by: Who = {},
		): Promise<AssistantLeaveView> {
			const first = target(input.route);
			const refused = await refusalOf(first);
			if (refused) throw new NeoError("FORBIDDEN", refused);
			// read again after the wait: the click is for what was shown, and nothing else
			const t = target(input.route);
			if (t.host !== input.host)
				throw new NeoError(
					"CONFLICT",
					"The address changed since you were asked. Look again.",
				);
			const passkey = t.client.policy.require === "passkey";
			confirm(passkey);
			const now = clock();
			const id = randomUUID();
			// one app at a time: a new leave ends the one before
			for (const row of open()) end(row, by);
			db.insert(appAssistantAccess)
				.values({
					id,
					clientId: t.client.id,
					sessionId,
					chatId: input.chatId,
					name: t.client.name,
					host: t.host,
					upstream: upstreamOf(t.route),
					passkey,
					createdAt: now,
					expiresAt: now + input.minutes * 60_000,
				})
				.run();
			writeAudit(db, now, {
				action: "app-login.assistant.allowed",
				target: t.host,
				...by,
				detail: { minutes: input.minutes, chatId: input.chatId },
			});
			const row = db
				.select()
				.from(appAssistantAccess)
				.where(eq(appAssistantAccess.id, id))
				.get() as Row;
			return view(row);
		},

		end(id: string, by: Who = {}): void {
			const row = db
				.select()
				.from(appAssistantAccess)
				.where(eq(appAssistantAccess.id, id))
				.get();
			if (!row) throw new NeoError("NOT_FOUND", "There is no such leave.");
			end(row, by);
		},

		/** The leaves of the last 30 days, newest first. */
		list(): AssistantLeaveView[] {
			sweep();
			settle();
			return recorded()
				.orderBy(desc(appAssistantAccess.createdAt))
				.all()
				.map(view);
		},

		/** What one leave was used for, oldest first. */
		log(id: string): AssistantRequestRecord[] {
			if (
				!recorded()
					.all()
					.some((row) => row.id === id)
			)
				throw new NeoError("NOT_FOUND", "There is no such leave.");
			return db
				.select({
					at: appAssistantRequest.at,
					method: appAssistantRequest.method,
					path: appAssistantRequest.path,
					status: appAssistantRequest.status,
				})
				.from(appAssistantRequest)
				.where(eq(appAssistantRequest.accessId, id))
				.orderBy(asc(appAssistantRequest.id))
				.all();
		},

		/** The running leaves, for the attention list. */
		running(): AssistantLeaveView[] {
			settle();
			return open().map(view);
		},

		async request(
			chatId: string,
			input: AssistantRequest,
		): Promise<AssistantReply | AssistantNeedsOwner> {
			settle();
			const t = target(input.route);
			const needsOwner = (reason: string): AssistantNeedsOwner => ({
				needsOwner: true,
				route: t.route.id,
				name: t.client.name,
				host: t.host,
				maxMinutes: ASSISTANT_MINUTES_MAX,
				reason,
			});
			const row = open().find((r) => r.chatId === chatId && sameAs(r, t));
			if (!row) return needsOwner(NO_LEAVE);
			if (t.client.policy.require === "passkey" && !row.passkey)
				return needsOwner(
					"This address asks for a passkey now. The owner has to allow it again with theirs.",
				);
			const wrong = refusedPath(input.path);
			if (wrong) throw new NeoError("INVALID", wrong);
			const body = input.body;
			if (
				body !== undefined &&
				Buffer.byteLength(body, "utf8") > ASSISTANT_BODY_MAX
			)
				throw new NeoError("INVALID", "That body is too large.");
			const refused = await refusalOf(t);
			if (refused) throw new NeoError("FORBIDDEN", refused);
			const address = await d.gateway.ownAddress(t.route.id);
			// after the wait: the time, the owner's sign-in and the End button once more
			if (!assistantLive(db, clock(), row.id, d.isLive))
				return needsOwner(NO_LEAVE);
			const used = requestsOf(row.id);
			if (used >= ASSISTANT_REQUESTS_MAX) {
				end(row);
				return needsOwner(USED_UP);
			}
			const person = ownerPerson();
			if (!person || !address)
				throw new NeoError("UNAVAILABLE", "The gateway is not running.");
			// written down before it is sent: what cannot be recorded is not sent
			const record = db
				.insert(appAssistantRequest)
				.values({
					accessId: row.id,
					at: clock(),
					method: input.method,
					path: input.path.split("?", 1)[0] ?? "/",
				})
				.returning({ id: appAssistantRequest.id })
				.get();
			const issued = d.grants.issueLogin({
				holder: "assistant",
				personId: person,
				sessionId: row.id,
				sessionEndsAt: row.expiresAt,
				routeId: t.route.id,
				clientId: t.client.id,
				network: d.network(address),
			});
			if (!issued.ok) return needsOwner(NO_LEAVE);
			const cookies = [
				`${SVC_COOKIE}=${issued.grant}`,
				...[...(jars.get(row.id) ?? [])].map(
					([name, cookie]) => `${name}=${cookie.value}`,
				),
			];
			const headers: Record<string, string> = {
				accept: "*/*",
				...(input.headers as Record<string, string> | undefined),
				"user-agent": "neod-assistant",
				cookie: cookies.join("; "),
				"sec-fetch-site": "same-origin",
				"sec-fetch-mode": "cors",
				"sec-fetch-dest": "empty",
				...(CHANGING.includes(input.method)
					? { origin: `https://${t.host}` }
					: {}),
			};
			let reply: Awaited<ReturnType<typeof d.gateway.appRequest>>;
			try {
				reply = await d.gateway.appRequest(
					t.route.id,
					{
						method: input.method,
						path: input.path,
						headers,
						...(body === undefined ? {} : { body }),
					},
					{ limit: ASSISTANT_BODY_MAX + BODY_MARGIN },
				);
			} finally {
				d.grants.revoke(issued.grant, t.host);
			}
			const last = used + 1 >= ASSISTANT_REQUESTS_MAX;
			if (!reply) {
				if (last) end(row);
				throw new NeoError("UNAVAILABLE", "The app did not answer.");
			}
			db.update(appAssistantRequest)
				.set({ status: reply.status })
				.where(eq(appAssistantRequest.id, record.id))
				.run();
			keep(row.id, reply.setCookie);
			const clean = cleaner(row.id, issued.grant);
			const contentType = reply.contentType;
			const text = TEXT.test(contentType ?? "")
				? Buffer.from(clean(reply.body.toString("utf8")), "utf8")
				: Buffer.alloc(0);
			let location: string | null = null;
			let outside = false;
			if (reply.location !== null) {
				// only a path of the same address is given on; nothing is followed
				const to = URL.parse(reply.location, `https://${t.host}${input.path}`);
				if (
					to?.protocol === "https:" &&
					to.host === t.host &&
					to.username === "" &&
					to.password === ""
				)
					location = clean(`${to.pathname}${to.search}`);
				else outside = true;
			}
			const csrf = csrfOf(row.id);
			if (last) end(row);
			return {
				status: reply.status,
				contentType: contentType === null ? null : clean(contentType),
				location,
				outside,
				body: text.subarray(0, ASSISTANT_BODY_MAX).toString("utf8"),
				truncated: reply.truncated || text.length > ASSISTANT_BODY_MAX,
				csrf,
			};
		},
	};
}
