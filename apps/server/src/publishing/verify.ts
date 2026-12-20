import type { DockerDriver } from "@neo/host";
import { ownerSlotOf, type RouteCheck } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackExposure } from "../db/schema.js";
import type { GatewayService } from "../gateway/service.js";
import type { ProxyIpam } from "../stacks/ipam.js";
import { PROXY_NETWORK } from "../stacks/override.js";
import type { StackStore } from "../stacks/store.js";
import { exposuresOf } from "./routes.js";

// 3.8: after a deploy, is the published container where the route says it is, and does the name answer?

export interface VerifyResult {
	/** Non-null when a container's address on neo-proxy is not the one neo gave it (or it is not on neo-proxy). */
	mismatch: string | null;
	/** The check of the first internal name that has a route. */
	check: RouteCheck | null;
	/** The check of every internal name that has a route, by row id. */
	checks: { id: string; check: RouteCheck }[];
}

export class RouteVerifier {
	/** stack id -> what is wrong, for the attention list. */
	private readonly mismatches = new Map<string, string>();

	constructor(
		private readonly d: {
			db: Db;
			store: StackStore;
			gateway: GatewayService | undefined;
			ipam: ProxyIpam;
			docker: DockerDriver;
			onError: (error: unknown) => void;
		},
	) {}

	problems(): ReadonlyMap<string, string> {
		return this.mismatches;
	}

	forget(stackId: string): void {
		this.mismatches.delete(stackId);
	}

	/** Checks every enabled internal name of the stack; `check` is the first name's, `checks` has one per name with a route. */
	async verify(stackId: string): Promise<VerifyResult> {
		const row = this.d.store.byId(stackId);
		const names = exposuresOf(this.d.db, stackId).filter((e) => e.enabled);
		if (!row || names.length === 0) {
			this.mismatches.delete(stackId);
			return { mismatch: null, check: null, checks: [] };
		}
		const problems: string[] = [];
		const held = this.d.ipam.forStack(stackId);
		const containers = held.some((a) =>
			names.some((n) => n.service === a.service),
		)
			? await this.d.docker.containers({ project: row.name, all: false })
			: [];
		for (const service of new Set(names.map((n) => n.service))) {
			const expected = held.find((a) => a.service === service)?.ip;
			if (!expected) continue;
			const mine = containers.find((c) => c.service === service);
			if (mine && this.d.ipam.isExternal(stackId, service)) {
				// on a network of its own: the address neo gave it is on one of the container's networks, not on neo-proxy
				if (!mine.networks.some((n) => n.ip === expected))
					problems.push(
						`${service} does not have ${expected}, which neod gave it`,
					);
				continue;
			}
			const onProxy = mine?.networks.find((n) => n.name === PROXY_NETWORK);
			if (mine && onProxy?.ip !== expected)
				problems.push(
					onProxy?.ip
						? `${service} has ${onProxy.ip} on neo-proxy, neod gave it ${expected}`
						: `${service} is not on neo-proxy`,
				);
		}
		const mismatch = problems.length > 0 ? problems.join("; ") : null;
		if (mismatch) this.mismatches.set(stackId, mismatch);
		else this.mismatches.delete(stackId);

		const checks: VerifyResult["checks"] = [];
		const gateway = this.d.gateway;
		if (gateway) {
			const routes = gateway.routesOf("stack", stackId);
			for (const name of names) {
				const route = routes.find((r) => ownerSlotOf(r.owner) === name.id);
				if (!route) continue;
				try {
					const check = await gateway.verifyRoute(route.id);
					this.d.db
						.update(stackExposure)
						.set({ check })
						.where(eq(stackExposure.id, name.id))
						.run();
					checks.push({ id: name.id, check });
				} catch (error) {
					this.d.onError(error);
				}
			}
		}
		return { mismatch, check: checks[0]?.check ?? null, checks };
	}
}
