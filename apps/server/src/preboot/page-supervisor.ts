import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveListenAddresses } from "../statelock/addresses.js";

// Keeps one lock-page process per LAN or Tailscale address. Each one binds port 443 as root and drops to uid 65534 right after (page-main.ts),
// so an address that appears later (tailscale0 comes up a few seconds after the LAN) cannot be bound by an existing page process: it gets
// a new process, and the others are not touched. Runs in the root process of the unlock program. Node built-ins and preboot files only.

export interface ChildHandle {
	/** The connected socket pair to the child (its fd 3): the opener serves it as a network connection. */
	stream: Socket;
	kill(): void;
	onExit(cb: () => void): void;
}

export interface SupervisorDeps {
	interfaces(): Record<string, NetworkInterfaceInfo[] | undefined>;
	/** The text of /proc/net/route. */
	routeText(): string;
	mode: "unlock" | "set-password";
	spawnChild(address: string, mode: "unlock" | "set-password"): ChildHandle;
	attach(stream: Socket): void;
	now(): number;
	log(line: string): void;
	intervalMs?: number;
	retryAfterMs?: number;
}

export function createPageSupervisor(deps: SupervisorDeps) {
	const children = new Map<string, ChildHandle>();
	const retryAt = new Map<string, number>();
	const retryAfterMs = deps.retryAfterMs ?? 5000;
	let timer: NodeJS.Timeout | undefined;

	const tick = (): void => {
		let want: string[] = [];
		try {
			want = resolveListenAddresses(deps.interfaces(), deps.routeText());
		} catch {
			return;
		}
		for (const [address, child] of children) {
			if (!want.includes(address)) {
				children.delete(address);
				child.kill();
				deps.log(`stopped the lock page on ${address}`);
			}
		}
		for (const address of want) {
			if (children.has(address)) continue;
			if ((retryAt.get(address) ?? 0) > deps.now()) continue;
			const child = deps.spawnChild(address, deps.mode);
			children.set(address, child);
			deps.attach(child.stream);
			child.onExit(() => {
				// Only this child: a newer one for the same address stays.
				if (children.get(address) === child) {
					children.delete(address);
					retryAt.set(address, deps.now() + retryAfterMs);
					deps.log(`the lock page on ${address} ended; it is started again`);
				}
			});
			deps.log(`started the lock page on ${address}`);
		}
	};

	return {
		tick,
		start(): void {
			tick();
			timer = setInterval(tick, deps.intervalMs ?? 2000);
			timer.unref();
		},
		addresses: (): string[] => [...children.keys()],
		close(): void {
			if (timer) clearInterval(timer);
			for (const c of children.values()) c.kill();
			children.clear();
		},
	};
}

/** The real child: `node page-main.js <address> <mode>` with a socket pair as its fd 3. */
export function spawnPageChild(
	address: string,
	mode: "unlock" | "set-password",
): ChildHandle {
	const script = fileURLToPath(new URL("./page-main.js", import.meta.url));
	const child = spawn(process.execPath, [script, address, mode], {
		stdio: ["ignore", "inherit", "inherit", "pipe"],
	});
	return {
		stream: child.stdio[3] as Socket,
		kill: () => child.kill("SIGTERM"),
		onExit: (cb) => {
			child.on("exit", cb);
			child.on("error", cb);
		},
	};
}
