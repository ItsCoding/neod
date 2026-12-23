import {
	BoxConnection,
	type BoxConnectionTiming,
	type BoxTransport,
	connectionLink,
	createBoxHelper,
	createRemoteDocker,
	createRemoteVm,
	type HostDrivers,
	isCompositeVm,
	sshTransport,
} from "@neo/host";
import { type BoxCredential, type BoxCredentials, NeoError } from "@neo/shared";
import { redact } from "./redact.js";

// The boxes a job process works on: the process opens its own connections (the server's are not shared with it), with what the server
// handed it in `boxes.json` (jobs/files.ts) and the key of which it keeps nowhere but in a 0700 folder that goes away with its connection.
// The machines of those boxes then show up in the host's VM driver (the composite), the box's helper in `helperOn`, its Docker
// in `host.dockers`.

export interface JobBoxesOptions {
	/** The release this process runs (a box on another release answers only core operations). */
	release: string;
	/** A private folder for the key files of the ssh transports (the job's own directory). */
	tmpDir: string;
	/** How long a box gets to say hello (default 30 s). */
	connectMs?: number;
	/** Another way to reach a box than ssh (tests). */
	transportFor?(
		credential: BoxCredential,
	): BoxTransport & { dispose?(): Promise<void> };
	timing?: Partial<BoxConnectionTiming>;
}

export interface JobBoxes {
	/** Ends the connections and removes the key files. */
	stop(): Promise<void>;
}

export async function attachJobBoxes(
	host: HostDrivers,
	credentials: BoxCredentials,
	o: JobBoxesOptions,
): Promise<JobBoxes> {
	if (credentials.length === 0) return { stop: async () => {} };
	const vm = host.vm;
	if (!isCompositeVm(vm))
		throw new NeoError("UNAVAILABLE", "Other boxes are not available here");
	const undo: Array<() => Promise<void>> = [];
	const stop = async (): Promise<void> => {
		for (const fn of undo.splice(0).reverse()) await fn().catch(() => {});
	};
	try {
		for (const credential of credentials) {
			const transport: BoxTransport & { dispose?(): Promise<void> } =
				o.transportFor
					? o.transportFor(credential)
					: sshTransport({
							address: credential.address,
							port: credential.port,
							hostKey: credential.hostKey,
							privateKey: credential.privateKey,
							tmpDir: o.tmpDir,
						});
			undo.push(async () => {
				await transport.dispose?.();
			});
			const connection = new BoxConnection({
				name: credential.name,
				release: o.release,
				transport,
				timing: o.timing,
			});
			undo.push(() => connection.stop());
			const online = new Promise<void>((resolve, reject) => {
				const timer = setTimeout(
					() =>
						reject(
							new NeoError(
								"UNAVAILABLE",
								`${credential.name} did not answer in time`,
							),
						),
					o.connectMs ?? 30_000,
				);
				const off = connection.onState((state) => {
					if (state.link === "online") {
						clearTimeout(timer);
						off();
						resolve();
					} else if (state.link === "refused" || state.link === "mismatch") {
						clearTimeout(timer);
						off();
						reject(
							new NeoError(
								"UNAVAILABLE",
								state.link === "mismatch"
									? `${credential.name} runs another release of neod`
									: `${credential.name} refused the connection`,
							),
						);
					}
				});
			});
			connection.start();
			await online;
			const driver = createRemoteVm({
				connection,
				box: credential.id,
				local: vm,
				consoleDir: o.tmpDir,
			});
			const leave = vm.attach(
				credential.id,
				driver,
				connectionLink(connection, credential.name),
				createBoxHelper(connection),
			);
			undo.push(async () => {
				leave();
				await driver.dispose();
			});
			const leaveDocker = host.dockers.attach(
				credential.id,
				createRemoteDocker({
					connection,
					box: credential.id,
					name: credential.name,
					redact,
					// the job's own log (stderr goes into it, redacted)
					log: (message) => void process.stderr.write(`${message}\n`),
				}),
				connectionLink(connection, credential.name),
			);
			undo.push(async () => leaveDocker());
		}
	} catch (error) {
		await stop();
		throw error;
	}
	return { stop };
}
