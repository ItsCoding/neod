import type { PasswordRefusal } from "@neo/shared";
import type {
	ServerReportHandler,
	SshServerDriver,
	SshServerKeyInstall,
} from "../ports.js";
import {
	type ServerEndpoint,
	type ServerHop,
	ServerSignInError,
	type ServerWords,
	serverFailureText,
	TypedPasswordError,
} from "../remote/server-ssh.js";
import { RemoteError, type RemoteHostKey } from "../remote/types.js";
import { keyOf } from "./remote-server.js";

// The saved ssh servers of the mock host (design 2026-12-23, section 5): a fixed table of pretend computers, told apart by
// address. Nothing is dialled. Sessions on them are local shells (`mock/terminal.ts`), which ask `login` first, so a refused
// password behaves as it does with ssh.

export const MOCK_SERVER_PASSWORD = "mock-password";
export const MOCK_JUMP_PASSWORD = "mock-jump-password";
/** What 192.168.1.57 takes once a session was opened there with the old one. */
export const MOCK_CHANGED_PASSWORD = "mock-new-password";
const CHANGING = "192.168.1.57";
const BASTION = "bastion.example.com";

interface MockServer {
	password: string;
	/** Whether it takes a key at all. */
	keys: boolean;
	tmux: boolean;
	methods: string[];
	/** What a right password still runs into. */
	after?: PasswordRefusal;
}

const ORDINARY: MockServer = {
	password: MOCK_SERVER_PASSWORD,
	keys: true,
	tmux: true,
	methods: ["publickey", "password"],
};

const SERVERS: Record<string, MockServer> = {
	// web-02: everything works
	"192.168.1.50": ORDINARY,
	// db-01: no tmux
	"192.168.1.51": { ...ORDINARY, tmux: false },
	// the host key changes after the first login
	"192.168.1.52": ORDINARY,
	// nas-01: a password only
	"192.168.1.53": { ...ORDINARY, keys: false, methods: ["password"] },
	// a one-time code after the password
	"192.168.1.54": {
		...ORDINARY,
		methods: ["publickey", "keyboard-interactive"],
		after: "otp",
	},
	// a password, asked the way PAM asks
	"192.168.1.55": {
		...ORDINARY,
		keys: false,
		methods: ["keyboard-interactive"],
	},
	// the password has expired
	"192.168.1.56": { ...ORDINARY, keys: false, after: "change" },
	// its password is changed on the server once a session was opened: the first attach to it is refused
	[CHANGING]: { ...ORDINARY },
	// its Claude Code asks with a long command (`claude-server-approvals.ts`)
	"192.168.1.58": ORDINARY,
	[BASTION]: { ...ORDINARY, password: MOCK_JUMP_PASSWORD },
};

/** `through`: the address of the jump host. 10.0.0.x is only reachable through the bastion; 192.168.1.99 never answers. */
const serverAt = (
	address: string,
	through: string | undefined,
): MockServer | undefined =>
	/^10\.0\.0\.\d{1,3}$/.test(address)
		? through === BASTION
			? ORDINARY
			: undefined
		: SERVERS[address];

type Hop = "jump" | "dest";

export interface MockSshServers extends SshServerDriver {
	/** What a connection does before it may run anything; a session of the mock terminal calls it. Throws like the real one. */
	login(
		endpoint: ServerEndpoint,
		report?: ServerReportHandler,
	): Promise<{ tmux: boolean }>;
}

export function createMockSshServers(
	options: {
		/** How long the address that never answers is waited for. */
		timeoutMs?: number;
	} = {},
): MockSshServers {
	const timeoutMs = options.timeoutMs ?? 1000;
	/** 192.168.1.52 once someone signed in with its first key. */
	let rekeyed = false;
	/** The logins of sessions on 192.168.1.57: opening one takes two (the create, then its listing). */
	let sessionLogins = 0;
	/** `address user comment` of every line of neod's that was put on a server. */
	const installed = new Set<string>();

	const hostKeyOf = (address: string): RemoteHostKey =>
		keyOf(address, address === "192.168.1.52" && rekeyed ? 1 : 0);

	const reach = async (
		address: string,
		through: string | undefined,
		hop: Hop,
	): Promise<MockServer> => {
		const server = serverAt(address, through);
		if (server) return server;
		await new Promise((resolve) => setTimeout(resolve, timeoutMs));
		throw new RemoteError(
			"unreachable",
			`connect to host ${address} port 22: Connection timed out`,
			hop,
		);
	};

	/** One hop: the pinned host key, then the key or the saved password, which is reported like the real one. */
	const signIn = async (
		at: ServerHop,
		through: string | undefined,
		hop: Hop,
		report: ServerReportHandler | undefined,
	): Promise<MockServer> => {
		const server = await reach(at.address, through, hop);
		if (at.hostKey !== hostKeyOf(at.address).key)
			throw new RemoteError(
				"host-key-changed",
				"Host key verification failed.",
				hop,
			);
		if (at.signIn.kind === "key") {
			if (!server.keys)
				throw new RemoteError(
					"auth",
					`Permission denied (${server.methods.join(",")}).`,
					hop,
				);
			return server;
		}
		const password = at.signIn.password();
		if (password === null) throw new ServerSignInError(hop, "changed");
		const right =
			at.address === CHANGING && sessionLogins >= 2
				? MOCK_CHANGED_PASSWORD
				: server.password;
		const reason = password === right ? server.after : ("password" as const);
		if (reason) {
			report?.({ hop, result: "refused", reason });
			throw new ServerSignInError(hop, { reason });
		}
		report?.({ hop, result: "ok" });
		return server;
	};

	const login = async (
		endpoint: ServerEndpoint,
		report?: ServerReportHandler,
	): Promise<MockServer> => {
		const { jump } = endpoint;
		if (jump) await signIn(jump, undefined, "jump", report);
		const server = await signIn(endpoint, jump?.address, "dest", report);
		if (endpoint.address === "192.168.1.52") rekeyed = true;
		return server;
	};

	const installKey = async (call: SshServerKeyInstall): Promise<void> => {
		const { target, password } = call;
		const { jump } = target;
		const words: ServerWords = {
			name: call.name ?? target.address,
			address: target.address,
			port: target.port,
			user: target.user,
			...(jump ? { jumpName: call.jumpName, jumpUser: jump.user } : {}),
		};
		try {
			if (jump) await signIn(jump, undefined, "jump", call.report);
			const server = await reach(target.address, jump?.address, "dest");
			if (target.hostKey !== hostKeyOf(target.address).key)
				throw new RemoteError(
					"host-key-changed",
					"Host key verification failed.",
					"dest",
				);
			const typed = typeof password === "string";
			const sent = typed ? password : password.saved();
			if (sent === null) throw new ServerSignInError("dest", "changed");
			const reason = sent === server.password ? server.after : "password";
			if (reason) {
				if (!typed) call.report?.({ hop: "dest", result: "refused", reason });
				else if (reason === "password")
					throw new TypedPasswordError("INVALID", "Wrong user or password.");
				throw new ServerSignInError("dest", { reason });
			}
		} catch (error) {
			throw error instanceof RemoteError
				? serverFailureText(error, words)
				: error;
		}
		if (target.address === "192.168.1.52") rekeyed = true;
		installed.add(`${target.address} ${target.user} ${call.comment}`);
	};

	return {
		async probe(target, report) {
			const { jump } = target;
			try {
				if (jump) await signIn(jump, undefined, "jump", report);
				const server = await reach(target.address, jump?.address, "dest");
				return {
					hostKey: hostKeyOf(target.address),
					authMethods: server.methods,
					error: null,
				};
			} catch (error) {
				if (!(error instanceof RemoteError)) throw error;
				return { hostKey: null, authMethods: [], error };
			}
		},
		installKey,
		// the mock signs nothing in, so nobody waits
		signInChanged: () => {},
		async test(endpoint, report) {
			const { tmux } = await login(endpoint, report);
			return { system: "Linux 6.12.0", tmux, sftp: true };
		},
		async removeKey(endpoint, comment, report) {
			await login(endpoint, report);
			return installed.delete(`${endpoint.address} ${endpoint.user} ${comment}`)
				? "removed"
				: "absent";
		},
		async keyForwarding(endpoint, comment, _forwarding, report) {
			await login(endpoint, report);
			return installed.has(`${endpoint.address} ${endpoint.user} ${comment}`)
				? "changed"
				: "absent";
		},
		async login(endpoint, report) {
			const server = await login(endpoint, report);
			if (endpoint.address === CHANGING) sessionLogins += 1;
			return server;
		},
	};
}
