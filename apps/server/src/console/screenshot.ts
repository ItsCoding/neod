import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VmDriver } from "@neo/host";
import { DomainName, NeoError } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";
import type { MachineService } from "../machines/service.js";

/** At most one capture per machine in this window; a request inside it gets the picture that was taken. */
export const SCREENSHOT_MIN_INTERVAL_MS = 2000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A real framebuffer as PNG is some hundreds of KiB at most; anything bigger is not a thumbnail. */
const MAX_BYTES = 8 * 1024 * 1024;

export interface ScreenshotDeps {
	/** The network of the request: a session only counts on the network it was made on. */
	networkOf: NetworkOfRequest;
	auth: Auth;
	machines: () => MachineService | undefined;
	driver: Pick<VmDriver, "screenshot">;
	clock?: () => number;
	minIntervalMs?: number;
	/** Where the capture is written (a private directory is made inside it). Defaults to the temporary directory. */
	dir?: string;
}

/**
 * `GET /api/machines/:name/screenshot.png`: the thumbnail of the Overview tab. Needs a valid session cookie (a GET, so no
 * CSRF token; it changes nothing), is never cached, is taken at most once per 2 s per machine, and is 404 for a machine
 * that does not exist or is not running. It shows a screen but gives no input, so it does not follow the console's
 * transport rule.
 */
export function registerConsoleScreenshot(
	app: FastifyInstance,
	deps: ScreenshotDeps,
): void {
	const clock = deps.clock ?? Date.now;
	const interval = deps.minIntervalMs ?? SCREENSHOT_MIN_INTERVAL_MS;
	const taken = new Map<string, { at: number; bytes: Buffer }>();
	const inflight = new Map<string, Promise<Buffer>>();

	async function capture(name: string): Promise<Buffer> {
		const dir = await mkdtemp(join(deps.dir ?? tmpdir(), "neo-shot-"));
		try {
			const file = join(dir, "screen.png");
			await deps.driver.screenshot(name, file);
			const bytes = await readFile(file);
			if (bytes.length > MAX_BYTES || !bytes.subarray(0, 8).equals(PNG_MAGIC))
				throw new NeoError("UNAVAILABLE", "The screen could not be captured");
			return bytes;
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	app.get<{ Params: { name: string } }>(
		"/api/machines/:name/screenshot.png",
		async (request, reply) => {
			reply.header("cache-control", "no-store");
			const cookie = request.headers.cookie;
			if (!cookie || !deps.auth.validate(cookie, deps.networkOf(request.raw)))
				return reply.code(401).send({ error: "Sign in first" });
			const name = DomainName.safeParse(request.params.name);
			const machines = deps.machines();
			const machine = name.success
				? machines?.list().find((m) => m.name === name.data)
				: undefined;
			if (!name.success || !machine || machine.state !== "running")
				return reply.code(404).send({ error: "Not found" });
			const now = clock();
			const last = taken.get(name.data);
			let bytes: Buffer;
			if (last && now - last.at < interval) {
				bytes = last.bytes;
			} else {
				let work = inflight.get(name.data);
				if (!work) {
					work = capture(name.data);
					inflight.set(name.data, work);
					work.then(
						() => inflight.delete(name.data),
						() => inflight.delete(name.data),
					);
				}
				try {
					bytes = await work;
				} catch (error) {
					if (error instanceof NeoError && error.code === "CONFLICT")
						return reply.code(404).send({ error: "Not found" });
					request.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"screenshot failed",
					);
					return reply.code(503).send({ error: "The screen is not available" });
				}
				taken.set(name.data, { at: clock(), bytes });
				// A few seconds of memory per machine is plenty; do not keep pictures of machines that are gone.
				if (taken.size > 64) {
					for (const [key, value] of taken)
						if (clock() - value.at > 60_000) taken.delete(key);
				}
			}
			return reply.type("image/png").send(bytes);
		},
	);
}
