import type { AttentionItem, Stack } from "@neo/shared";

/**
 * A client route for a stack: its page is `/docker/<name>`, and `tab` is the tab that shows the cause (a stack name is
 * lower case letters, digits, `-` and `_`).
 */
export const stackHref = (name: string, tab?: string): string =>
	`/docker/${encodeURIComponent(name)}${tab ? `/${tab}` : ""}`;

/**
 * What needs the owner from the stacks: a stack that crash loops (error), a deploy that failed (error), a deploy
 * that waits for an approval (warn) and a stack that waits for its NAS share (warn). Stable per cause, ordered by
 * stack name.
 */
export function computeStackAttention(stacks: Stack[]): AttentionItem[] {
	const items: AttentionItem[] = [];
	for (const s of [...stacks].sort((a, b) => a.name.localeCompare(b.name))) {
		const href = stackHref(s.name);
		if (s.sleep?.failed)
			items.push({
				id: `stack-wake:${s.name}`,
				level: "error",
				title: `${s.name} could not wake up`,
				detail:
					"The next request tries again. Check the stack's logs and the readiness path.",
				href: stackHref(s.name, "settings"),
			});
		if (s.sleep?.problem)
			items.push({
				id: `stack-sleep-problem:${s.name}`,
				level: "error",
				title: `Sleep when idle cannot work for ${s.name}`,
				detail:
					"neod cannot open a port for the gateway's access log, so no stack is put to sleep. Sleeping stacks still wake. Another program may hold the port.",
				href: stackHref(s.name, "settings"),
			});
		if (s.sleep?.wakingTooOften)
			items.push({
				id: `stack-wake-limit:${s.name}`,
				level: "warn",
				title: `${s.name} is being woken too often`,
				detail:
					"Further wakes are refused for now. Is something polling it? The wake history shows where from.",
				href: stackHref(s.name, "settings"),
			});
		if (s.state === "crashloop")
			items.push({
				id: `stack-crashloop:${s.name}`,
				level: "error",
				title: `${s.name} is crash looping`,
				detail: `A container of ${s.name} restarted ${s.restarts10m} times in the last 10 minutes. Open the stack to read its logs.`,
				href: stackHref(s.name, "logs"),
			});
		if (s.lastDeploy?.result === "failed")
			items.push({
				id: `stack-deploy-failed:${s.name}`,
				level: "error",
				title: `The last deploy of ${s.name} failed`,
				detail: `Revision ${s.lastDeploy.rev} did not come up. Open the stack to read the log; the running containers may be partly replaced.`,
				href: stackHref(s.name, "deployments"),
			});
		if (s.pendingApproval)
			items.push({
				id: `stack-needs-approval:${s.name}`,
				level: "warn",
				title: `${s.name} needs your approval`,
				detail:
					"A deploy found a risk in the compose file that you have not approved yet, so neod did not start it. Review it, then approve or leave it.",
				href,
			});
		if (s.state === "waiting-nas")
			items.push({
				id: `stack-waiting-nas:${s.name}`,
				level: "warn",
				title: `${s.name} is waiting for its NAS share`,
				detail:
					"A folder on the NAS is not mounted. The stack starts when the share is back.",
				href: stackHref(s.name, "storage"),
			});
	}
	return [
		...items.filter((i) => i.level === "error"),
		...items.filter((i) => i.level === "warn"),
	];
}
