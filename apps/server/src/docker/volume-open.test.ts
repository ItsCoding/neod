import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { type ClientRequest, type IncomingMessage, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	createMockDocker,
	type DockerDriver,
	type MockDocker,
} from "@neo/host";
import {
	NeoError,
	refusalMessage,
	TRANSPORT_REFUSED_MESSAGE,
	VOLUME_COPY_STOPPED,
	VOLUME_FILES,
} from "@neo/shared";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import Fastify, { type FastifyInstance } from "fastify";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import { type Policy, PRESET, writePolicy } from "../access/policy.js";
import { tokenContext } from "../api-tokens/session.js";
import type { Auth } from "../auth/sessions.js";
import type { Context } from "../context.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { PreviewSlots } from "../files/preview.js";
import { FilesService } from "../files/service.js";
import { Tickets } from "../files/tickets.js";
import type { PanelPolicy } from "../panel-policy.js";
import { appRouter } from "../routers/index.js";
import type { VolumeTicketValue, VolumeViewTicketValue } from "./services.js";
import { FirstListings, VolumeFiles } from "./volume-files.js";
import { registerVolumeFileRoute } from "./volume-route.js";

// Opening what is in a volume (a text, a picture, a video, a sound, a PDF) and copying a file out of it: who may, what is
// answered, and what is left behind. docker/volume-flow.test.ts has the listing and the download.

const ORIGIN = "https://neo.example.test";
const IMAGE = `restic/restic@sha256:${"a".repeat(64)}`;
const MIB = 1024 * 1024;
const PIECE = VOLUME_FILES.VIEW_PIECE_BYTES;
const T0 = 1_800_000_000_000;
/** The page's id of a copy. */
const ID = "11111111-1111-4111-8111-111111111111";

/** Bytes that tell where they are, so that a wrong range shows. */
const pattern = (size: number) => {
	const out = Buffer.alloc(size);
	for (let i = 0; i < size; i += 4) out.writeUInt32LE(i, Math.min(i, size - 4));
	return out;
};
const FILM = pattern(20 * MIB);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
const SVG =
	'<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>';
const PDF = "%PDF-1.4 a small one %%EOF";

const contents: Parameters<MockDocker["setVolumeFiles"]>[1] = {
	"/notes.txt": "plain notes",
	"/exact.txt": "a".repeat(2 * MIB),
	"/over.txt": "a".repeat(2 * MIB + 1),
	"/nul.bin": "ab\0cd",
	"/latin1.txt": { type: "file", content: Buffer.from([0x61, 0xff, 0x62]) },
	"/bom.txt": "\uFEFFhello",
	"/photo.png": { type: "file", content: PNG },
	"/drawing.svg": SVG,
	"/limit.png": { type: "file", content: Buffer.alloc(20 * MIB, 1) },
	"/huge.png": { type: "file", content: Buffer.alloc(20 * MIB + 1, 1) },
	"/page.html": "<script>x()</script>",
	"/evil.svg.html": "<script>x()</script>",
	"/film.mp4": { type: "file", content: FILM },
	"/song.mp3": "not really a song",
	"/empty.mp4": "",
	"/manual.pdf": PDF,
	"/secrets.env": "TOKEN=abc",
	"/dir/inner": "x",
	"/link": { type: "link" },
};

let docker: MockDocker;
let db: ReturnType<typeof openDb>;
let app: FastifyInstance;
let base: Context;
let caller: ReturnType<typeof appRouter.createCaller>;
let files: FilesService;
let root: string;
let now: number;
let network: "lan" | "tailscale" | "internet";
let peerAddress: string;
let idleMs: number | undefined;
let placeWaitMs: number | undefined;
let routeConfig: { ownCsp?: boolean } | undefined;
/** What the reading container does instead of the mock's, when a test sets it. */
let readVolume: DockerDriver["readVolume"] | undefined;
let volumes: VolumeFiles;
/** What Files says about the volumes: only what matters to a read, the folder and why it is not opened. */
let places: { name: string; folder: string | null; closed: string | null }[];
let tickets: Tickets<VolumeTicketValue>;
let views: Tickets<VolumeViewTicketValue>;

/** The mock host's Docker, with `readVolume` as a test wants it. */
const driver = (): Pick<DockerDriver, "readVolume" | "volumes"> => ({
	volumes: () => docker.volumes(),
	readVolume: (spec) => (readVolume ?? docker.readVolume)(spec),
});

beforeEach(async () => {
	now = T0;
	network = "lan";
	peerAddress = "127.0.0.1";
	idleMs = undefined;
	placeWaitMs = undefined;
	places = [{ name: "v", folder: null, closed: null }];
	readVolume = undefined;
	db = openDb(":memory:");
	runMigrations(db);
	docker = createMockDocker();
	await docker.createVolume({
		name: "v",
		driver: "local",
		options: {},
		labels: {},
	});
	docker.setVolumeFiles("v", contents);
	root = mkdtempSync(join(tmpdir(), "neo-volume-open-"));
	mkdirSync(join(root, "home"));
	files = new FilesService({
		user: "tester",
		maxUploadBytes: 64 * MIB,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	volumes = new VolumeFiles({ docker: driver(), image: () => IMAGE });
	tickets = new Tickets<VolumeTicketValue>({ clock: () => now });
	views = new Tickets<VolumeViewTicketValue>({
		clock: () => now,
		ttlMs: VOLUME_FILES.VIEW_TICKET_MS,
	});
	const dockerServices = {
		get volumeFiles() {
			return volumes;
		},
		volumeTickets: tickets,
		volumeViews: views,
		volumePlaces: async () => places,
		volumeListed: new FirstListings(),
	};
	const auth = {
		validate: (cookie: string) => {
			const id = /neo_session=(s\d)/.exec(cookie)?.[1];
			return id ? { id, ownerId: "owner1" } : null;
		},
		isActive: () => true,
		anyLive: () => true,
	} as unknown as Auth;
	const policy = {
		allowedOrigins: () => [ORIGIN],
		hostAllowed: () => true,
		transportMode: () => "interim",
		clientIp: () => "9.9.9.9",
	} as unknown as PanelPolicy;
	base = {
		deps: {
			db,
			auth,
			clock: () => now,
			config: { features: ["home", "terminal", "docker"] },
		},
		csrf: { valid: () => true, token: () => "t" },
		services: {
			dockerServices,
			files,
			apiTokens: { isActive: () => true, get: () => null },
		},
		session: { id: "s1", ownerId: "owner1" },
		ip: "127.0.0.1",
		get network() {
			return network;
		},
		get peer() {
			return peerAddress;
		},
		forwardedProto: undefined,
		policy,
		refusal: vi.fn(),
		csrfHeader: "t",
	} as unknown as Context;
	caller = appRouter.createCaller(base);
	app = Fastify();
	app.addHook("onRoute", (route) => {
		routeConfig = route.config as typeof routeConfig;
	});
	registerVolumeFileRoute(app, {
		db,
		clock: () => now,
		auth,
		networkOf: () => network,
		csrf: { token: () => "t", valid: () => true } as unknown as Csrf,
		policy,
		refusal: vi.fn(),
		peerAddress: () => peerAddress,
		docker: () => dockerServices as never,
		get placeWaitMs() {
			return placeWaitMs;
		},
		get idleMs() {
			return idleMs;
		},
	});
	await app.ready();
});
afterEach(async () => {
	app.server.closeAllConnections();
	await app.close();
	db.$client.close();
	rmSync(root, { recursive: true, force: true });
});

const api = () => caller.docker.volumes.files;
const url = (ticket: string) => `/api/docker/volume-file?ticket=${ticket}`;
const get = (ticket: string, headers: Record<string, string> = {}) =>
	app.inject({
		method: "GET",
		url: url(ticket),
		headers: { cookie: "neo_session=s1", origin: ORIGIN, ...headers },
	});
const show = async (path: string) =>
	(await api().prepareDownload({ volume: "v", path, show: true })).ticket;
const file = (path: string) => ({ volume: "v", path });
const copy = (path: string, name = "copy.txt", dir = "/home") =>
	api().copyOut({ ...file(path), dir, name });
/** Everything in the folder a copy goes to, temporary files too. */
const home = () => readdirSync(join(root, "home"));
const rows = () =>
	db
		.select()
		.from(audit)
		.all()
		.filter((r) => r.action.startsWith("volume.files"))
		.map((r) => [r.action, r.target]);
const reads = () => docker.readVolumeCalls.length;
const kills = () => docker.volumeReadKills.count;

/** A reading container that says `said` and then stays, until it is killed. */
function holding(said: string) {
	const held = { started: 0, killed: 0 };
	const start: DockerDriver["readVolume"] = () => {
		held.started += 1;
		const stdout = new PassThrough();
		const listeners: ((code: number | null) => void)[] = [];
		if (said) stdout.write(said);
		return {
			stdout,
			stderr: new PassThrough(),
			kill() {
				held.killed += 1;
				stdout.destroy();
				for (const listener of listeners) listener(null);
			},
			onExit(cb) {
				listeners.push(cb);
			},
		};
	};
	return { held, start };
}
/**
 * A reading container that has said all of `said`, and whose client has not ended yet: it does when the test calls one of
 * `exits`, or when it is killed. `killed` counts the kills, each of which would remove the container once more.
 */
function lingering(said: string) {
	const held = { started: 0, killed: 0, exits: [] as (() => void)[] };
	const start: DockerDriver["readVolume"] = () => {
		held.started += 1;
		const stdout = new PassThrough();
		const listeners: ((code: number | null) => void)[] = [];
		let exited = false;
		const exit = () => {
			if (exited) return;
			exited = true;
			for (const listener of listeners) listener(0);
		};
		held.exits.push(exit);
		stdout.end(said);
		return {
			stdout,
			stderr: new PassThrough(),
			kill() {
				held.killed += 1;
				stdout.destroy();
				exit();
			},
			onExit(cb) {
				listeners.push(cb);
			},
		};
	};
	return { held, start };
}
/** A reading container whose output ends after `said`: a reader that died, or a file that shrank. */
const dying = (said: string): DockerDriver["readVolume"] => {
	return () => {
		const stdout = new PassThrough();
		const listeners: ((code: number | null) => void)[] = [];
		stdout.end(said);
		stdout.once("end", () => {
			for (const listener of listeners) listener(137);
		});
		return {
			stdout,
			stderr: new PassThrough(),
			kill() {},
			onExit(cb) {
				listeners.push(cb);
			},
		};
	};
};

const CALLS: Record<
	string,
	(c: ReturnType<typeof appRouter.createCaller>) => Promise<unknown>
> = {
	openText: (c) => c.docker.volumes.files.openText(file("/notes.txt")),
	"show a picture": (c) =>
		c.docker.volumes.files.prepareDownload({
			...file("/photo.png"),
			show: true,
		}),
	"show a video": (c) =>
		c.docker.volumes.files.prepareDownload({
			...file("/film.mp4"),
			show: true,
		}),
	"prepare a download": (c) =>
		c.docker.volumes.files.prepareDownload(file("/notes.txt")),
	copyOut: (c) =>
		c.docker.volumes.files.copyOut({
			...file("/notes.txt"),
			dir: "/home",
			name: "copy.txt",
		}),
	stopCopy: (c) => c.docker.volumes.files.stopCopy({ id: ID }),
};

const nothingHappened = () => {
	expect(reads()).toBe(0);
	expect(tickets.size).toBe(0);
	expect(views.size).toBe(0);
	expect(home()).toEqual([]);
};

describe("who may get contents out of a volume", () => {
	const callers = {
		"the panel": () => appRouter.createCaller(base),
		"an API token": () =>
			appRouter.createCaller(tokenContext(base, { id: "t1", name: "ci" })),
		"the Assistant": () =>
			appRouter.createCaller({ ...base, assistant: { chatId: "c1" } }),
	};

	for (const [what, run] of Object.entries(CALLS)) {
		for (const [who, call] of Object.entries(callers)) {
			test(`${what}: refused to ${who} where Docker is view only or hidden`, async () => {
				network = "tailscale";
				await expect(run(call())).rejects.toThrow(
					refusalMessage("docker", "tailscale", "view"),
				);
				network = "internet";
				await expect(run(call())).rejects.toThrow(
					refusalMessage("docker", "internet", "hidden"),
				);
				nothingHappened();
			});
		}
		for (const who of ["an API token", "the Assistant"] as const) {
			test(`${what}: refused to ${who} on the LAN too`, async () => {
				await expect(run(callers[who]())).rejects.toThrow(
					"Only the panel does this.",
				);
				nothingHappened();
			});
		}
		test(`${what}: needs the transport rule`, async () => {
			peerAddress = "198.51.100.5";
			await expect(run(caller)).rejects.toThrow(TRANSPORT_REFUSED_MESSAGE);
			nothingHappened();
		});
	}

	test("a copy needs Files full as well as Docker full", async () => {
		const levels: Policy = structuredClone(PRESET);
		levels.levels.files.lan = "view";
		writePolicy(db, levels, "owner1", T0);
		await expect(copy("/notes.txt")).rejects.toThrow(
			refusalMessage("files", "lan", "view"),
		);
		expect(reads()).toBe(0);
		expect(home()).toEqual([]);
		expect(rows()).toEqual([
			["volume.files.copy.failed", "v:/notes.txt -> /home/copy.txt"],
		]);
		// looking is Docker's level alone
		await expect(api().openText(file("/notes.txt"))).resolves.toMatchObject({
			kind: "text",
		});
	});

	test("a ticket made on the LAN gives nothing from a network that may only view", async () => {
		const download = (await api().prepareDownload(file("/notes.txt"))).ticket;
		const picture = await show("/photo.png");
		const film = await show("/film.mp4");
		const before = reads();
		network = "tailscale";
		for (const ticket of [download, picture, film]) {
			const res = await get(ticket);
			expect(res.statusCode).toBe(403);
			expect(res.json().error).toBe(
				refusalMessage("docker", "tailscale", "view"),
			);
		}
		expect(reads()).toBe(before);
		// and the refusal used up none of them
		network = "lan";
		expect((await get(picture)).statusCode).toBe(200);
	});
});

// Files shows such a volume as its folder, read with the login user's rights, or not at all: reading it as root here would
// be a second door.
describe("a volume that is a folder, or that Files does not open", () => {
	test.each([
		[{ folder: "/mnt/neo/nas", closed: null }, "open that folder in Files"],
		[{ folder: null, closed: "The NAS does not answer" }, "does not answer"],
	])("%o: no text is read and nothing is copied out", async (place, words) => {
		places = [{ name: "v", ...place }];
		await expect(api().openText(file("/notes.txt"))).rejects.toThrow(words);
		await expect(copy("/notes.txt")).rejects.toThrow(words);
		expect(reads()).toBe(0);
		expect(home()).toEqual([]);
		expect(rows()).toEqual([
			["volume.files.open.failed", "v:/notes.txt"],
			["volume.files.copy.failed", "v:/notes.txt -> /home/copy.txt"],
		]);
	});
});

describe("opening a text", () => {
	test("is the text of the file, up to 2 MiB exactly, and audited", async () => {
		await expect(api().openText(file("/notes.txt"))).resolves.toEqual({
			kind: "text",
			content: "plain notes",
			size: 11,
		});
		await expect(api().openText(file("/exact.txt"))).resolves.toMatchObject({
			kind: "text",
			size: 2 * MIB,
			content: "a".repeat(2 * MIB),
		});
		// a byte order mark stays, as in the editor of Files
		await expect(api().openText(file("/bom.txt"))).resolves.toMatchObject({
			content: "\uFEFFhello",
		});
		expect(rows()).toEqual([
			["volume.files.open", "v:/notes.txt"],
			["volume.files.open", "v:/exact.txt"],
			["volume.files.open", "v:/bom.txt"],
		]);
	});

	test("one byte more is too large, and the container is ended at the header", async () => {
		const before = kills();
		await expect(api().openText(file("/over.txt"))).resolves.toEqual({
			kind: "toolarge",
			size: 2 * MIB + 1,
		});
		expect(kills()).toBe(before + 1);
	});

	test("a NUL means binary and bytes that are no UTF-8 another encoding: no content", async () => {
		await expect(api().openText(file("/nul.bin"))).resolves.toEqual({
			kind: "binary",
			size: 5,
		});
		await expect(api().openText(file("/latin1.txt"))).resolves.toEqual({
			kind: "encoding",
			size: 3,
		});
	});

	test("an HTML file is not opened, however its name is written: no container", async () => {
		for (const path of [
			"/page.html",
			"/evil.svg.html",
			"/PAGE.HTM",
			"/dir/a.xhtml",
			"/.html",
		])
			await expect(api().openText(file(path))).rejects.toThrow(
				"An HTML file is not opened here; download it",
			);
		expect(reads()).toBe(0);
		expect(rows()[0]).toEqual(["volume.files.open.failed", "v:/page.html"]);
		// only those names: a text that merely talks of HTML opens
		docker.setVolumeFiles("v", { "/html.txt": "<p>", "/a.htmlx": "<p>" });
		for (const path of ["/html.txt", "/a.htmlx"])
			await expect(api().openText(file(path))).resolves.toMatchObject({
				kind: "text",
			});
		// and it can still be downloaded
		docker.setVolumeFiles("v", contents);
		await expect(
			api().prepareDownload(file("/page.html")),
		).resolves.toMatchObject({ name: "page.html" });
	});

	test("a folder, a link and a missing file are refused, and the failure is audited without content", async () => {
		for (const path of ["/dir", "/link", "/nope"])
			await expect(api().openText(file(path))).rejects.toThrow();
		expect(rows()).toEqual([
			["volume.files.open.failed", "v:/dir"],
			["volume.files.open.failed", "v:/link"],
			["volume.files.open.failed", "v:/nope"],
		]);
	});

	test("a file that shrinks while it is read is an error, not a part of it", async () => {
		readVolume = dying("NEOVOL1 FILE 10 1 1 1\nabc");
		await expect(api().openText(file("/notes.txt"))).rejects.toThrow(
			"The file changed while it was read",
		);
	});

	test("takes a download's place while it runs and gives it back", async () => {
		const first = await volumes.download("v", "/notes.txt");
		const second = await volumes.download("v", "/notes.txt");
		await expect(api().openText(file("/notes.txt"))).rejects.toThrow(
			"Two files are being read",
		);
		first.abort();
		second.abort();
		// text, too large, binary and a failure: none of them keeps its place
		for (const path of ["/notes.txt", "/over.txt", "/nul.bin", "/nope"])
			await api()
				.openText(file(path))
				.catch(() => {});
		(await volumes.download("v", "/notes.txt")).abort();
		const third = await volumes.download("v", "/notes.txt");
		const fourth = await volumes.download("v", "/notes.txt");
		third.abort();
		fourth.abort();
	});

	test("a caller that goes away stops the container and frees the place", async () => {
		const { held, start } = holding("NEOVOL1 FILE 10 1 1 1\nabc");
		readVolume = start;
		const leave = new AbortController();
		const reading = volumes.text("v", "/notes.txt", leave.signal);
		const refused = expect(reading).rejects.toThrow("The read was stopped");
		await vi.waitFor(() => expect(held.started).toBe(1));
		leave.abort();
		await refused;
		expect(held.killed).toBe(1);
		readVolume = undefined;
		const a = await volumes.download("v", "/notes.txt");
		const b = await volumes.download("v", "/notes.txt");
		a.abort();
		b.abort();
	});
});

describe("showing a picture", () => {
	const PICTURE_HEADERS = {
		"content-disposition":
			"inline; filename=\"photo.png\"; filename*=UTF-8''photo.png",
		"content-type": "image/png",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"cross-origin-resource-policy": "same-origin",
		"content-security-policy": "default-src 'none'; sandbox",
		"content-length": String(PNG.length),
	};

	test("answers inline with the type of the name, once", async () => {
		const ticket = await show("/photo.png");
		const res = await get(ticket, {
			"sec-fetch-site": "same-origin",
			"sec-fetch-dest": "image",
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers).toMatchObject(PICTURE_HEADERS);
		expect(res.rawPayload).toEqual(PNG);
		expect((await get(ticket)).statusCode).toBe(404);
		expect(rows()).toEqual([["volume.files.open", "v:/photo.png"]]);
	});

	// without `ownCsp` the app-wide hook would put the panel's policy, which allows its scripts, over the sandbox
	test("the route keeps its own content policy in the app", () => {
		expect(routeConfig?.ownCsp).toBe(true);
	});

	test("an SVG goes out as a picture in a sandbox, as own files do", async () => {
		const res = await get(await show("/drawing.svg"));
		expect(res.headers["content-type"]).toBe("image/svg+xml");
		expect(res.headers["content-security-policy"]).toBe(
			"default-src 'none'; sandbox",
		);
	});

	test("a ticket made for a download is never shown inline", async () => {
		const { ticket } = await api().prepareDownload(file("/photo.png"));
		const res = await get(ticket, { "sec-fetch-dest": "image" });
		expect(res.headers["content-type"]).toBe("application/octet-stream");
		expect(res.headers["content-disposition"]).toMatch(/^attachment;/);
		expect(views.size).toBe(0);
	});

	test("HTML, a text and a name without a type are not shown: no ticket, no container", async () => {
		for (const path of [
			"/page.html",
			"/evil.svg.html",
			"/notes.txt",
			"/dir/inner",
		])
			await expect(show(path)).rejects.toThrow("not previewed");
		nothingHappened();
	});

	test("is at most 20 MiB, when it is prepared and when it is sent", async () => {
		await expect(show("/limit.png")).resolves.toBeTruthy();
		await expect(show("/huge.png")).rejects.toThrow("larger than 20 MiB");
		const ticket = await show("/photo.png");
		docker.setVolumeFiles("v", {
			"/photo.png": { type: "file", content: Buffer.alloc(20 * MIB + 1) },
		});
		const res = await get(ticket);
		expect(res.statusCode).toBe(400);
		expect(res.json().error).toContain("grown too large");
		expect(rows()).toEqual([["volume.files.open.failed", "v:/photo.png"]]);
	});

	test("answers only the page's own picture element", async () => {
		for (const headers of [
			{ "sec-fetch-dest": "document" },
			{ "sec-fetch-dest": "iframe" },
			{ "sec-fetch-dest": "video" },
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "none" },
		] as Record<string, string>[]) {
			const res = await get(await show("/photo.png"), headers);
			expect(res.statusCode, JSON.stringify(headers)).toBe(403);
		}
		expect(reads()).toBe(5);
	});
});

describe("a video, a sound, a PDF", () => {
	const film = FILM.length;

	test("answers an open-ended range with one piece, and audits the opening once", async () => {
		const ticket = await show("/film.mp4");
		const res = await get(ticket, {
			range: "bytes=0-",
			"sec-fetch-dest": "video",
			"sec-fetch-site": "same-origin",
		});
		expect(res.statusCode).toBe(206);
		expect(res.headers).toMatchObject({
			"content-range": `bytes 0-${PIECE - 1}/${film}`,
			"content-length": String(PIECE),
			"content-type": "video/mp4",
			"content-disposition":
				"inline; filename=\"film.mp4\"; filename*=UTF-8''film.mp4",
			"accept-ranges": "bytes",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"cross-origin-resource-policy": "same-origin",
			"content-security-policy": "default-src 'none'; sandbox",
		});
		expect(res.rawPayload.equals(FILM.subarray(0, PIECE))).toBe(true);
		expect(docker.readVolumeCalls.at(-1)).toMatchObject({
			op: "range",
			offset: 0,
			length: PIECE,
		});
		await get(ticket, { range: "bytes=0-" });
		await get(ticket, { range: "bytes=500-600" });
		expect(rows()).toEqual([["volume.files.open", "v:/film.mp4"]]);
	});

	test("answers a middle, an end, a suffix and a closed range as asked", async () => {
		const ticket = await show("/film.mp4");
		for (const [range, start, end] of [
			["bytes=1000-1999", 1000, 1999],
			[`bytes=${PIECE}-`, PIECE, 2 * PIECE - 1],
			[`bytes=${film - 10}-`, film - 10, film - 1],
			[`bytes=${film - 10}-${film + 100}`, film - 10, film - 1],
			["bytes=-5", film - 5, film - 1],
			// a range with an end is what was asked for, however long
			[`bytes=0-${PIECE + 4}`, 0, PIECE + 4],
		] as const) {
			const res = await get(ticket, { range });
			expect(res.statusCode, range).toBe(206);
			expect(res.headers["content-range"], range).toBe(
				`bytes ${start}-${end}/${film}`,
			);
			expect(res.rawPayload.equals(FILM.subarray(start, end + 1)), range).toBe(
				true,
			);
		}
	});

	test("a range that is not in the file is 416, and starts no container", async () => {
		const ticket = await show("/film.mp4");
		const empty = await show("/empty.mp4");
		const before = reads();
		for (const [t, range, size] of [
			[ticket, `bytes=${film}-`, film],
			[ticket, "bytes=-0", film],
			[empty, "bytes=0-", 0],
		] as const) {
			const res = await get(t, { range });
			expect(res.statusCode, range).toBe(416);
			expect(res.headers["content-range"]).toBe(`bytes */${size}`);
		}
		expect(reads()).toBe(before);
	});

	test("ignores several ranges and a malformed one, and sends the whole file without a range", async () => {
		const ticket = await show("/film.mp4");
		for (const range of [
			"bytes=0-1,5-6",
			"bytes=abc",
			"bytes=5-2",
			"items=0-1",
			undefined,
		]) {
			const res = await get(ticket, range ? { range } : {});
			expect(res.statusCode, range).toBe(200);
			expect(res.headers["content-range"]).toBeUndefined();
			expect(res.rawPayload.equals(FILM), range).toBe(true);
		}
		expect((await get(await show("/empty.mp4"))).statusCode).toBe(200);
	});

	test("a sound has its type; a PDF offers no ranges and may be a page of its own", async () => {
		const song = await get(await show("/song.mp3"), {
			"sec-fetch-dest": "audio",
		});
		expect(song.headers["content-type"]).toBe("audio/mpeg");
		const pdf = await show("/manual.pdf");
		for (const dest of ["document", "empty"]) {
			const res = await get(pdf, { "sec-fetch-dest": dest });
			expect(res.statusCode).toBe(200);
			expect(res.payload).toBe(PDF);
			expect(res.headers["content-type"]).toBe("application/pdf");
			expect(res.headers["content-security-policy"]).toBe(
				"default-src 'none'; frame-ancestors 'none'",
			);
			expect(res.headers["accept-ranges"]).toBeUndefined();
		}
		expect((await get(pdf, { "sec-fetch-dest": "iframe" })).statusCode).toBe(
			403,
		);
	});

	test("the headers of the request are judged as for own files", async () => {
		const ticket = await show("/film.mp4");
		const before = reads();
		for (const headers of [
			{ "sec-fetch-dest": "document" },
			{ "sec-fetch-dest": "empty" },
			{ "sec-fetch-dest": "image" },
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "cross-site" },
			{ origin: "https://evil.example" },
		] as Record<string, string>[])
			expect(
				(await get(ticket, headers)).statusCode,
				JSON.stringify(headers),
			).toBe(403);
		expect(reads()).toBe(before);
	});

	test("a player is not held to the size of a download", async () => {
		volumes = new VolumeFiles({
			docker: driver(),
			image: () => IMAGE,
			readMaxBytes: 1000,
		});
		await expect(api().prepareDownload(file("/film.mp4"))).rejects.toThrow(
			"the most that can be downloaded",
		);
		await expect(show("/manual.pdf")).resolves.toBeTruthy();
		const res = await get(await show("/film.mp4"), { range: "bytes=0-9" });
		expect(res.statusCode).toBe(206);
	});

	test("the link is this session's only, and only for its time", async () => {
		const ticket = await show("/film.mp4");
		const range = { range: "bytes=0-9" };
		expect((await get(ticket, range)).statusCode).toBe(206);
		const other = await get(ticket, { ...range, cookie: "neo_session=s2" });
		expect(other.statusCode).toBe(404);
		expect((await get(ticket, { cookie: "" })).statusCode).toBe(401);
		now += VOLUME_FILES.VIEW_TICKET_MS - 1;
		expect((await get(ticket, range)).statusCode).toBe(206);
		now += 1;
		expect((await get(ticket, range)).statusCode).toBe(404);
	});

	for (const [how, after] of [
		["grew", { type: "file", content: Buffer.alloc(FILM.length + 1) }],
		[
			"was written again at the same size",
			{ type: "file", content: FILM, mtime: 1_800_000_000_000 },
		],
	] as const) {
		test(`a file that ${how} since is an error and not a byte of the new one`, async () => {
			const ticket = await show("/film.mp4");
			expect((await get(ticket, { range: "bytes=0-9" })).statusCode).toBe(206);
			docker.setVolumeFiles("v", { "/film.mp4": after });
			const before = kills();
			for (const range of ["bytes=10-", "bytes=0-9"]) {
				const res = await get(ticket, { range });
				expect(res.statusCode).toBe(409);
				expect(res.json()).toEqual({
					error: "The file changed since it was opened; open it again",
				});
			}
			expect(kills()).toBe(before + 2);
			expect(rows()).toEqual([
				["volume.files.open", "v:/film.mp4"],
				["volume.files.open.failed", "v:/film.mp4"],
			]);
		});
	}

	test("HEAD is not answered and uses up no ticket", async () => {
		const { ticket } = await api().prepareDownload(file("/notes.txt"));
		const head = await app.inject({
			method: "HEAD",
			url: url(ticket),
			headers: { cookie: "neo_session=s1", origin: ORIGIN },
		});
		expect(head.statusCode).toBe(404);
		expect((await get(ticket)).statusCode).toBe(200);
	});
});

describe("how many readers run, and for how long", () => {
	/** A request over real HTTP whose answer the test reads or leaves. */
	const open = async (ticket: string) => {
		if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as { port: number };
		let req: ClientRequest | undefined;
		const res = new Promise<IncomingMessage>((resolve, reject) => {
			req = request({
				host: "127.0.0.1",
				port,
				path: url(ticket),
				headers: {
					cookie: "neo_session=s1",
					origin: ORIGIN,
					range: "bytes=0-99",
				},
				agent: false,
			});
			req.on("response", (answer) => {
				answer.on("error", () => {});
				resolve(answer);
			});
			req.on("error", reject);
			req.end();
		});
		res.catch(() => {});
		return { res, leave: () => req?.destroy() };
	};
	const HEADER = `NEOVOL1 FILE ${FILM.length} 1700000000 1700000000 1\nabc`;

	test("players take no download's place, and one more than their own ends the oldest", async () => {
		const ticket = await show("/film.mp4");
		const { held, start } = holding(HEADER);
		readVolume = start;
		const playing = [];
		for (let i = 0; i < VOLUME_FILES.VIEWS_PER_SESSION; i += 1) {
			const one = await open(ticket);
			expect((await one.res).statusCode).toBe(206);
			playing.push(one);
		}
		expect(held.killed).toBe(0);
		// downloads go on beside them
		readVolume = undefined;
		const a = await volumes.download("v", "/notes.txt");
		const b = await volumes.download("v", "/notes.txt");
		a.abort();
		b.abort();
		readVolume = start;
		const more = await open(ticket);
		expect((await more.res).statusCode).toBe(206);
		await vi.waitFor(() => expect(held.killed).toBe(1));
		for (const one of [...playing, more]) one.leave();
		await vi.waitFor(() => expect(held.killed).toBe(held.started));
	});

	test("refuses one more while all of them are still starting", async () => {
		const ticket = await show("/film.mp4");
		const { held, start } = holding("");
		readVolume = start;
		const starting = [];
		for (let i = 0; i < VOLUME_FILES.VIEWS_PER_SESSION; i += 1)
			starting.push(await open(ticket));
		await vi.waitFor(() =>
			expect(held.started).toBe(VOLUME_FILES.VIEWS_PER_SESSION),
		);
		const more = await open(ticket);
		expect((await more.res).statusCode).toBe(503);
		expect(held.started).toBe(VOLUME_FILES.VIEWS_PER_SESSION);
		for (const one of starting) one.leave();
		// a caller that goes away stops its container, also one that has said nothing yet, and gives the place back
		await vi.waitFor(() => expect(held.killed).toBe(held.started));
		readVolume = undefined;
		const after = await open(ticket);
		expect((await after.res).statusCode).toBe(206);
		after.leave();
	});

	/** A reading container that says nothing, and is not gone when it is killed: only when the test ends it. */
	function stubborn() {
		const held = { started: 0, killed: 0, ends: [] as (() => void)[] };
		const start: DockerDriver["readVolume"] = () => {
			held.started += 1;
			const stdout = new PassThrough();
			const listeners: ((code: number | null) => void)[] = [];
			held.ends.push(() => {
				stdout.destroy();
				for (const listener of listeners) listener(null);
			});
			return {
				stdout,
				stderr: new PassThrough(),
				kill() {
					held.killed += 1;
				},
				onExit(cb) {
					listeners.push(cb);
				},
			};
		};
		return { held, start };
	}
	/** A player that asked as often as it may at once, and dropped every request while the readers were starting. */
	async function dropped() {
		const ticket = await show("/film.mp4");
		const { held, start } = stubborn();
		readVolume = start;
		const starting = [];
		for (let i = 0; i < VOLUME_FILES.VIEWS_PER_SESSION; i += 1)
			starting.push(await open(ticket));
		await vi.waitFor(() =>
			expect(held.started).toBe(VOLUME_FILES.VIEWS_PER_SESSION),
		);
		for (const one of starting) one.leave();
		await vi.waitFor(() => expect(held.killed).toBe(held.started));
		return { ticket, held };
	}
	const moment = () => new Promise((done) => setTimeout(done, 100));

	test("a player whose dropped readers are still ending waits for a place, and gets the first that is free", async () => {
		// longer than the test may take: only the place coming free can answer
		placeWaitMs = 60_000;
		const { ticket, held } = await dropped();
		readVolume = undefined;
		const before = reads();
		const next = await open(ticket);
		let status: number | undefined;
		void next.res.then((res) => {
			status = res.statusCode;
		});
		// the places are not freed at the abort: nothing starts while the old readers are there
		await moment();
		expect(status).toBeUndefined();
		expect(reads()).toBe(before);
		held.ends[0]?.();
		expect((await next.res).statusCode).toBe(206);
		expect(reads()).toBe(before + 1);
		next.leave();
		for (const end of held.ends) end();
	});

	test("waits for such a place a few seconds at most", async () => {
		placeWaitMs = 100;
		const { ticket, held } = await dropped();
		const next = await open(ticket);
		expect((await next.res).statusCode).toBe(503);
		expect(held.started).toBe(VOLUME_FILES.VIEWS_PER_SESSION);
		for (const end of held.ends) end();
	});

	test("stops waiting for a place when its caller leaves", async () => {
		const { ticket, held } = await dropped();
		readVolume = undefined;
		const before = reads();
		const next = await open(ticket);
		await moment();
		next.leave();
		await moment();
		for (const end of held.ends) end();
		await moment();
		expect(reads()).toBe(before);
		// and no place is lost by it
		const after = [await open(ticket), await open(ticket), await open(ticket)];
		for (const one of after) expect((await one.res).statusCode).toBe(206);
		for (const one of after) one.leave();
	});

	// A place that was given back must not be waited for: that wait would go round in microtasks alone and stop neod.
	// `take` is guarded, so that such a loop fails this test and does not hang the run.
	test.each([
		["409", "NEOVOL1 FILE 5 1 1 1\nabc", ""],
		["404", "NEOVOL1 ERR NOT_FOUND\n", ""],
		["500", "", "docker: something went wrong"],
	])(
		"after a piece that failed with %s, a request with no free place is refused at once",
		async (status, said, stderr) => {
			const real = PreviewSlots.prototype.take;
			let takes = 0;
			const spy = vi
				.spyOn(PreviewSlots.prototype, "take")
				.mockImplementation(function (this: PreviewSlots, session) {
					takes += 1;
					if (takes > 50) throw new Error("the wait for a place goes round");
					return real.call(this, session);
				});
			onTestFinished(() => spy.mockRestore());
			const ticket = await show("/film.mp4");
			readVolume = () => {
				const stdout = new PassThrough();
				const errors = new PassThrough();
				errors.write(stderr);
				stdout.end(said);
				return {
					stdout,
					stderr: errors,
					kill() {},
					onExit(cb) {
						stdout.once("end", () => cb(1));
					},
				};
			};
			const failed = await open(ticket);
			expect((await failed.res).statusCode).toBe(Number(status));
			await moment();
			const { held, start } = holding("");
			readVolume = start;
			const starting = [];
			for (let i = 0; i < VOLUME_FILES.VIEWS_PER_SESSION; i += 1)
				starting.push(await open(ticket));
			await vi.waitFor(() =>
				expect(held.started).toBe(VOLUME_FILES.VIEWS_PER_SESSION),
			);
			takes = 0;
			const more = await open(ticket);
			expect((await more.res).statusCode).toBe(503);
			expect(takes).toBe(1);
			for (const one of starting) one.leave();
		},
	);

	test("a player that reads nothing for a while loses its container", async () => {
		idleMs = 50;
		const ticket = await show("/film.mp4");
		const { held, start } = holding(HEADER);
		readVolume = start;
		const one = await open(ticket);
		expect((await one.res).statusCode).toBe(206);
		await vi.waitFor(() => expect(held.killed).toBe(1));
		one.leave();
	});

	test("a player whose volume has been deleted starts no container: a run would make an empty one of that name", async () => {
		const ticket = await show("/film.mp4");
		await docker.removeVolume("v");
		const before = reads();
		const res = await get(ticket, { range: "bytes=0-99" });
		expect(res.statusCode).toBe(404);
		expect(res.json().error).toBe("No such volume");
		expect(reads()).toBe(before);
	});

	test("a text whose reader stops after the header is given up after the time limit", async () => {
		volumes = new VolumeFiles({
			docker: driver(),
			image: () => IMAGE,
			listMs: 50,
		});
		const { held, start } = holding("NEOVOL1 FILE 10 1 1 1\nabc");
		readVolume = start;
		await expect(api().openText(file("/notes.txt"))).rejects.toThrow(
			"took too long",
		);
		expect(held.killed).toBe(1);
	});

	test("a shown picture that nobody takes any more loses its container", async () => {
		idleMs = 50;
		const ticket = await show("/photo.png");
		const { held, start } = holding(
			`NEOVOL1 FILE ${PNG.length} 1700000000 1700000000 1\nabc`,
		);
		readVolume = start;
		const one = await open(ticket);
		expect((await one.res).statusCode).toBe(200);
		await vi.waitFor(() => expect(held.killed).toBe(1));
		one.leave();
	});

	test("a download broken off by its caller stops the container", async () => {
		const { ticket } = await api().prepareDownload(file("/notes.txt"));
		const { held, start } = holding("");
		readVolume = start;
		const one = await open(ticket);
		await vi.waitFor(() => expect(held.started).toBe(1));
		one.leave();
		await vi.waitFor(() => expect(held.killed).toBe(1));
	});
});

// A reader that has given everything ends by itself, and `--rm` removes its container: a kill would remove it again.
describe("a reader that has given all it has", () => {
	const HEADER = "NEOVOL1 FILE 3 1700000000 1700000000 1\nabc";
	const later = () => new Promise((done) => setTimeout(done, 50));

	const answers: [string, () => Promise<unknown>][] = [
		[
			"a piece of a player",
			async () => {
				const ticket = await show("/film.mp4");
				readVolume = lingered.start;
				return get(ticket, { range: "bytes=0-2" });
			},
		],
		[
			"a shown picture",
			async () => {
				const ticket = await show("/photo.png");
				readVolume = lingered.start;
				return get(ticket);
			},
		],
		[
			"a download",
			async () => {
				const { ticket } = await api().prepareDownload(file("/notes.txt"));
				readVolume = lingered.start;
				return get(ticket);
			},
		],
		[
			"an opened text",
			() => {
				readVolume = lingered.start;
				return api().openText(file("/notes.txt"));
			},
		],
		[
			"a copy",
			() => {
				readVolume = lingered.start;
				return copy("/notes.txt");
			},
		],
	];
	let lingered: ReturnType<typeof lingering>;

	test.each(answers)("is left to end by itself: %s", async (what, answer) => {
		// the players' tickets hold the version of the mock's file
		lingered = lingering(
			what === "a piece of a player"
				? `NEOVOL1 FILE ${FILM.length} 1700000000 1700000000 1\nabc`
				: what === "a shown picture"
					? `NEOVOL1 FILE 3 1700000000 1700000000 1\nabc`
					: HEADER,
		);
		await answer();
		await later();
		expect(lingered.held.started).toBe(1);
		expect(lingered.held.killed).toBe(0);
		for (const exit of lingered.held.exits) exit();
		await later();
		expect(lingered.held.killed).toBe(0);
	});

	test("is killed where it does not end in a moment", async () => {
		volumes = new VolumeFiles({
			docker: driver(),
			image: () => IMAGE,
			exitMs: 20,
		});
		const { held, start } = lingering(HEADER);
		readVolume = start;
		await api().openText(file("/notes.txt"));
		await vi.waitFor(() => expect(held.killed).toBe(1));
		const downloaded = await volumes.download("v", "/notes.txt");
		for await (const _ of downloaded.body);
		await vi.waitFor(() => expect(held.killed).toBe(2));
	});

	test("keeps its place until it is gone: the next read waits for it and starts no container before", async () => {
		const { held, start } = lingering(HEADER);
		readVolume = start;
		await api().openText(file("/notes.txt"));
		await api().openText(file("/notes.txt"));
		const third = api().openText(file("/notes.txt"));
		await later();
		expect(held.started).toBe(2);
		held.exits[0]?.();
		await expect(third).resolves.toMatchObject({ kind: "text" });
		expect(held.started).toBe(3);
		for (const exit of held.exits) exit();
	});
});

// The calls are mutations: their request has been read in full long before the answer, and that must not count as leaving.
describe("opening and copying over real HTTP", () => {
	let http: FastifyInstance;
	beforeEach(async () => {
		http = Fastify();
		await http.register(fastifyTRPCPlugin, {
			prefix: "/trpc",
			trpcOptions: { router: appRouter, createContext: () => base },
		});
		await http.listen({ port: 0, host: "127.0.0.1" });
	});
	afterEach(async () => {
		http.server.closeAllConnections();
		await http.close();
	});
	const post = (name: string, input: unknown, signal?: AbortSignal) => {
		const { port } = http.server.address() as { port: number };
		return fetch(`http://127.0.0.1:${port}/trpc/docker.volumes.files.${name}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
			...(signal ? { signal } : {}),
		});
	};
	const into = { dir: "/home", name: "copy.txt" };

	test("a text is opened and a file is copied while the caller stays", async () => {
		// a reader that answers a moment later, as a container does: the request's body is long read by then
		readVolume = (spec) => {
			const child = docker.readVolume(spec);
			const stdout = new PassThrough();
			setTimeout(() => (child.stdout as PassThrough).pipe(stdout), 100);
			return { ...child, stdout };
		};
		const text = await post("openText", file("/notes.txt"));
		expect((await text.json()).result.data).toEqual({
			kind: "text",
			content: "plain notes",
			size: 11,
		});
		const copied = await post("copyOut", { ...file("/notes.txt"), ...into });
		expect((await copied.json()).result.data).toEqual({
			name: "copy.txt",
			size: 11,
		});
		expect(home()).toEqual(["copy.txt"]);
	});

	// here the call has a signal of the request: its end with the answer must not count as a caller who left
	test("a reader that has given all is not killed once the answer has gone", async () => {
		const { held, start } = lingering("NEOVOL1 FILE 3 1 1 1\nabc");
		readVolume = start;
		const text = await post("openText", file("/notes.txt"));
		expect((await text.json()).result.data.content).toBe("abc");
		await new Promise((done) => setTimeout(done, 100));
		expect(held.killed).toBe(0);
		for (const exit of held.exits) exit();
	});

	test("a browser that leaves during a copy stops the container and leaves nothing", async () => {
		const { held, start } = holding("NEOVOL1 FILE 1000 1 1 1\nabc");
		readVolume = start;
		const leave = new AbortController();
		const request = post(
			"copyOut",
			{ ...file("/notes.txt"), ...into },
			leave.signal,
		).catch(() => undefined);
		await vi.waitFor(() => expect(home()).toHaveLength(1));
		expect(held.killed).toBe(0);
		leave.abort();
		await request;
		await vi.waitFor(() => expect(held.killed).toBe(1));
		await vi.waitFor(() => expect(home()).toEqual([]));
		await vi.waitFor(() =>
			expect(rows()).toEqual([
				["volume.files.copy.stopped", "v:/notes.txt -> /home/copy.txt"],
			]),
		);
		// and both places are free again
		readVolume = undefined;
		for (const one of await Promise.all([
			volumes.download("v", "/notes.txt"),
			volumes.download("v", "/notes.txt"),
		]))
			await one.abort();
	});

	test("Stop is a call of its own, and the copy's call says that nothing was copied", async () => {
		const { held, start } = holding("NEOVOL1 FILE 1000 1 1 1\nabc");
		readVolume = start;
		const copying = post("copyOut", {
			...file("/notes.txt"),
			...into,
			id: ID,
		});
		await vi.waitFor(() => expect(home()).toHaveLength(1));
		// another session's stop reaches nothing
		await appRouter
			.createCaller({
				...base,
				session: { id: "s2", ownerId: "owner1" },
			} as Context)
			.docker.volumes.files.stopCopy({ id: ID });
		expect(held.killed).toBe(0);
		await post("stopCopy", { id: ID });
		expect((await (await copying).json()).error.message).toBe(
			VOLUME_COPY_STOPPED,
		);
		expect(held.killed).toBe(1);
		await vi.waitFor(() => expect(home()).toEqual([]));
		expect(rows()).toEqual([
			["volume.files.copy.stopped", "v:/notes.txt -> /home/copy.txt"],
		]);
	});

	test("a browser that leaves while a text is read stops the container", async () => {
		const { held, start } = holding("NEOVOL1 FILE 10 1 1 1\nabc");
		readVolume = start;
		const leave = new AbortController();
		const request = post("openText", file("/notes.txt"), leave.signal).catch(
			() => undefined,
		);
		await vi.waitFor(() => expect(held.started).toBe(1));
		leave.abort();
		await request;
		await vi.waitFor(() => expect(held.killed).toBe(1));
	});

	test("a browser that leaves while a link is prepared stops the container", async () => {
		// says nothing: the check behind the link is still waiting for the file's first line
		const { held, start } = holding("");
		readVolume = start;
		const leave = new AbortController();
		const request = post(
			"prepareDownload",
			{ ...file("/film.mp4"), show: true },
			leave.signal,
		).catch(() => undefined);
		await vi.waitFor(() => expect(held.started).toBe(1));
		leave.abort();
		await request;
		await vi.waitFor(() => expect(held.killed).toBe(1));
	});
});

describe("copying a file out of a volume", () => {
	test("writes it into the folder as an upload does, and audits from where to where", async () => {
		await expect(copy("/notes.txt")).resolves.toEqual({
			name: "copy.txt",
			size: 11,
		});
		expect(readFileSync(join(root, "home", "copy.txt"), "utf8")).toBe(
			"plain notes",
		);
		expect(home()).toEqual(["copy.txt"]);
		await copy("/film.mp4", "film.mp4");
		expect(readFileSync(join(root, "home", "film.mp4")).equals(FILM)).toBe(
			true,
		);
		expect(rows()).toEqual([
			["volume.files.copy", "v:/notes.txt -> /home/copy.txt"],
			["volume.files.copy", "v:/film.mp4 -> /home/film.mp4"],
		]);
	});

	// a small file is all here before the writer has started: the stop has to reach the writer too
	test("a copy that is called off while the writer is starting leaves nothing", async () => {
		// the whole file arrives with the header: killing the reader takes none of it back
		readVolume = lingering("NEOVOL1 FILE 3 1 1 1\nabc").start;
		const leave = new AbortController();
		const into = {
			maxUploadBytes: files.maxUploadBytes,
			stat: (path: string) => files.stat(path),
			upload: (input: Parameters<FilesService["upload"]>[0]) => {
				const written = files.upload(input);
				leave.abort();
				return written;
			},
		};
		await expect(
			volumes.copyOut(
				{ ...file("/notes.txt"), dir: "/home", name: "copy.txt" },
				into,
				leave.signal,
			),
		).rejects.toThrow("stopped");
		expect(home()).toEqual([]);
	});

	// the writer has the whole file then, and puts it in place whatever is done to it
	test.each([
		["a file", "NEOVOL1 FILE 3 1 1 1\nabc", "abc"],
		["an empty file", "NEOVOL1 FILE 0 1 1 1\n", ""],
	])(
		"a stop after every byte is too late, and everything says copied: %s",
		async (_what, said, content) => {
			readVolume = lingering(said).start;
			const write = files.upload.bind(files);
			vi.spyOn(files, "upload").mockImplementation((input) => {
				input.stream.once("end", () => volumes.stopCopy(`s1\n${ID}`));
				return write(input);
			});
			await expect(
				api().copyOut({
					...file("/notes.txt"),
					dir: "/home",
					name: "copy.txt",
					id: ID,
				}),
			).resolves.toEqual({ name: "copy.txt", size: content.length });
			expect(readFileSync(join(root, "home", "copy.txt"), "utf8")).toBe(
				content,
			);
			expect(home()).toEqual(["copy.txt"]);
			expect(rows()).toEqual([
				["volume.files.copy", "v:/notes.txt -> /home/copy.txt"],
			]);
		},
	);

	// the rule above is the copy's own: an upload of anything else is stopped by its signal at any point
	test("an ordinary upload that is called off half way leaves nothing", async () => {
		const stream = new PassThrough();
		const leave = new AbortController();
		const upload = files.upload({
			dir: "/home",
			name: "up.txt",
			size: 10,
			overwrite: false,
			stream,
			signal: leave.signal,
		});
		const refused = expect(upload).rejects.toThrow();
		stream.write("abc");
		await vi.waitFor(() => expect(home()).toHaveLength(1));
		leave.abort();
		await refused;
		await vi.waitFor(() => expect(home()).toEqual([]));
	});

	test("never replaces: a name that is taken is refused and nothing changes", async () => {
		writeFileSync(join(root, "home", "copy.txt"), "mine");
		for (const path of ["/notes.txt", "/film.mp4"])
			await expect(copy(path)).rejects.toMatchObject({
				message: "Already exists",
				code: "CONFLICT",
			});
		expect(reads()).toBe(0);
		expect(readFileSync(join(root, "home", "copy.txt"), "utf8")).toBe("mine");
		expect(home()).toEqual(["copy.txt"]);
		expect(rows()[0]).toEqual([
			"volume.files.copy.failed",
			"v:/notes.txt -> /home/copy.txt",
		]);
	});

	test("a name taken after the look is still not replaced", async () => {
		writeFileSync(join(root, "home", "copy.txt"), "mine");
		vi.spyOn(files, "stat").mockRejectedValueOnce(
			new NeoError("NOT_FOUND", "not there yet"),
		);
		await expect(copy("/notes.txt")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(join(root, "home", "copy.txt"), "utf8")).toBe("mine");
		expect(home()).toEqual(["copy.txt"]);
	});

	test("a reader that dies half way leaves no file and no temporary file", async () => {
		readVolume = dying("NEOVOL1 FILE 1000 1 1 1\nonly this much");
		await expect(copy("/notes.txt")).rejects.toThrow(
			"could not be read from the volume to its end; nothing was copied",
		);
		expect(home()).toEqual([]);
		readVolume = undefined;
		const a = await volumes.download("v", "/notes.txt");
		const b = await volumes.download("v", "/notes.txt");
		a.abort();
		b.abort();
	});

	test("a file larger than the upload limit is not started", async () => {
		const small = new FilesService({
			user: "tester",
			maxUploadBytes: 10,
			executor: createLocalExecutor({ root, user: "tester" }),
		});
		const upload = vi.spyOn(small, "upload");
		(base.services as { files: FilesService }).files = small;
		await expect(copy("/notes.txt")).rejects.toThrow(
			"larger than the most that can be copied",
		);
		expect(upload).not.toHaveBeenCalled();
		expect(home()).toEqual([]);
	});

	test("a folder on a share that does not answer is left alone, with the helper's sentence", async () => {
		mkdirSync(join(root, "mnt", "nas", "sub"), { recursive: true });
		files.avoidFrom(() => ["/mnt/nas"]);
		await expect(
			copy("/notes.txt", "copy.txt", "/mnt/nas/sub"),
		).rejects.toThrow(/does not answer/);
		expect(readdirSync(join(root, "mnt", "nas", "sub"))).toEqual([]);
	});

	test("a folder that is not there, or a source that is no file, copies nothing", async () => {
		await expect(copy("/notes.txt", "copy.txt", "/nope")).rejects.toThrow();
		expect(existsSync(join(root, "nope"))).toBe(false);
		for (const path of ["/dir", "/link", "/nope"])
			await expect(copy(path)).rejects.toThrow();
		expect(home()).toEqual([]);
	});

	test("refuses a name or a path that would leave the folder, before any container", async () => {
		for (const name of ["../x", "a/b", ".", "..", "a\nb", ""])
			await expect(copy("/notes.txt", name), name).rejects.toThrow();
		for (const dir of ["home", "/home/../x", "/a\nb"])
			await expect(copy("/notes.txt", "x", dir), dir).rejects.toThrow();
		await expect(copy("/dir/../notes.txt")).rejects.toThrow();
		expect(reads()).toBe(0);
	});

	test("a caller that goes away stops the copy and leaves nothing", async () => {
		const { held, start } = holding("NEOVOL1 FILE 1000 1 1 1\nabc");
		readVolume = start;
		const leave = new AbortController();
		const copying = volumes.copyOut(
			{ ...file("/notes.txt"), dir: "/home", name: "copy.txt" },
			files,
			leave.signal,
		);
		const refused = expect(copying).rejects.toThrow(VOLUME_COPY_STOPPED);
		await vi.waitFor(() => expect(home()).toHaveLength(1));
		leave.abort();
		await refused;
		expect(held.killed).toBe(1);
		await vi.waitFor(() => expect(home()).toEqual([]));
	});
});
