import { localTransport } from "@neo/host";
import { hashMachineId } from "../agent/ops.js";
import type { SecretStore } from "../secrets/store.js";
import { makeBoxKeys, saveBoxKeys } from "./keys.js";
import type { BoxServiceDeps } from "./service.js";
import type { BoxStore } from "./store.js";

// A second box for the dev loop (`NEO_MOCK_BOX=1` on the mock host): the real agent runs as a child process of the server, with the
// mock helper behind it, and one box row for it is stored when there is none. Nothing leaves the machine and no ssh is used. It is
// the only box of a dev server: removing it brings it back at the next start.

export const MOCK_BOX_ID = "box-00000b02";
const MOCK_MACHINE = "mock-box-2";

/** A real host key's shape, for a box that is reached without ssh (the pin is never used). */
const MOCK_HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockBoxHostKeyMockBoxHostKeyMockBoxHost00";

export function mockTransportFor(o: {
	entry: string;
	release: string;
}): NonNullable<BoxServiceDeps["transportFor"]> {
	const transport = localTransport({
		entry: o.entry,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			NEO_AGENT_MOCK: "1",
			NEO_AGENT_RELEASE: o.release,
			NEO_AGENT_MACHINE_ID: MOCK_MACHINE,
			// the account the terminal of the mock box opens as (the mock terminal runs a local shell)
			NEO_AGENT_LOGIN_USER: "user",
		},
	});
	return () => transport;
}

/** Stores the mock box (and a key pair nobody uses) when no box is stored yet. */
export function seedMockBox(
	store: BoxStore,
	secrets: SecretStore,
	now: number,
): void {
	if (store.list().length > 0) return;
	saveBoxKeys(secrets, MOCK_BOX_ID, makeBoxKeys());
	store.insert({
		id: MOCK_BOX_ID,
		name: "box-2",
		color: "teal",
		address: "127.0.0.1",
		port: 22,
		hostKey: MOCK_HOST_KEY,
		machineId: hashMachineId(MOCK_MACHINE),
		mac: null,
		release: null,
		terminalEnabled: true,
		createdAt: now,
		lastSeenAt: null,
	});
}
