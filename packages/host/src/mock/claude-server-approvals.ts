// What a pretend saved server needs for "Answer dialogs from neod": neod's ping comes back through its listener, and a session
// that was just switched on asks one permission dialog. Told apart by words of the scripts themselves.

/** How long after the switch the pretend Claude Code asks. */
export const ASK_AFTER_MS = 1_000;

/** A server at this address asks with a long command and also offers a choice that warns: a card whose text is cut. */
export const LONG_ASK_HOST = "192.168.1.58";
const LONG_COMMAND = Array.from(
	{ length: 30 },
	(_, i) => `npm run build --workspace=package-${i + 1}`,
).join(" &&\n");

const request = (session: string, n: number, long: boolean) =>
	JSON.stringify({
		v: 1,
		id: `${Math.floor(Date.now() / 1000)}-${n}-0123456789ab`,
		event: "PermissionRequest",
		session,
		cwd: "/home/user",
		tool: "Bash",
		toolUse: `toolu_mock_${n}`,
		input: {
			command: long ? LONG_COMMAND : "npm run build",
			description: "Build the project",
		},
		suggestions: [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "npm run build" }],
				behavior: "allow",
				destination: "localSettings",
			},
			...(long
				? [
						{
							type: "setMode",
							mode: "bypassPermissions",
							destination: "session",
						},
					]
				: []),
		],
		mode: "default",
		wait: 900,
	});

export function createMockServerApprovals() {
	/** The listener of each address: writes one line of it. */
	const listeners = new Map<string, (line: string) => void>();
	const asked = new Set<string>();
	// one count for every line, so that a listener's numbers only go up
	let n = 0;

	return {
		/** A listener is up: it writes its lines with `say`. Returns how it is taken away again. */
		listener(address: string, say: (line: string) => void): () => void {
			listeners.set(address, say);
			return () => {
				if (listeners.get(address) === say) listeners.delete(address);
			};
		},

		/** Every script neod runs on the server at `address`. */
		script(address: string, script: string, args: string[] = []): void {
			const say = () => listeners.get(address);
			if (script.includes('{"v":1,"ping":'))
				say()?.(`e ${++n} {"v":1,"ping":"${args[0]}"}`);
			if (!script.includes("approve/arm") || args[0] !== "sync") return;
			// switched off since the last look: the next switch-on asks again
			for (const key of asked)
				if (key.startsWith(`${address} `) && !args.includes(key.split(" ")[1]!))
					asked.delete(key);
			for (const session of args.slice(1)) {
				const key = `${address} ${session}`;
				if (asked.has(key)) continue;
				asked.add(key);
				const timer = setTimeout(() => {
					n += 1;
					const long = address.includes(LONG_ASK_HOST);
					say()?.(`q ${n} ${request(session, n, long)}`);
				}, ASK_AFTER_MS);
				timer.unref();
			}
		},
	};
}
