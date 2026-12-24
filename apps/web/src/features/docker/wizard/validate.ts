import {
	type ComposeCheck,
	ComposePath,
	GitRef,
	NewStackName,
	StackName,
	tryParseGitUrl,
} from "@neo/shared";
import { allAcknowledged } from "@/features/docker/RiskAck";
import { errorsOf } from "@/features/docker/risk";
import type { BoxDirect } from "@/features/docker/wizard/direct";
import { splitTarget, type WizardState } from "@/features/docker/wizard/state";

export type StepContext = {
	/** The latest `compose.validate` answer for the chosen source, null while unknown. */
	check: ComposeCheck | null;
	/** Names of the stacks that exist (the name must be free). */
	existing: string[];
	/** Hostnames already routed (`label.zone`). */
	taken: string[];
	/** A stack for another box: its direct port, and that box's name and LAN address. */
	direct?: (BoxDirect & { box: string; address: string }) | undefined;
};

/** Names that are variables the compose file needs but neither the rows nor a default provide. */
export function missingVariables(
	check: ComposeCheck | null,
	keys: string[],
): string[] {
	if (!check) return [];
	return check.variables
		.filter((v) => v.required && !v.hasDefault && !keys.includes(v.name))
		.map((v) => v.name);
}

export function nameError(name: string, existing: string[]): string | null {
	if (name === "") return null;
	if (!StackName.safeParse(name).success)
		return "Use 2 to 40 lowercase letters, digits and hyphens (not a reserved word).";
	if (!NewStackName.safeParse(name).success)
		return `${name} is a page of the Docker section: choose another name.`;
	if (existing.includes(name)) return `A stack named ${name} already exists.`;
	return null;
}

export function gitUrlError(url: string): string | null {
	if (url.trim() === "") return null;
	const parsed = tryParseGitUrl(url.trim());
	return parsed.ok
		? null
		: `${parsed.error}. Use https://host/owner/repo.git or git@host:owner/repo.git.`;
}

/** The message that blocks "Continue" on `step`, or `true` when the step is complete. */
export function validateStep(
	step: number,
	s: WizardState,
	ctx: StepContext,
): string | true {
	if (step === 0) {
		if (s.src === "inline") {
			if (s.text.trim() === "") return "Write or paste a compose file first.";
			const errors = ctx.check ? errorsOf(ctx.check.issues) : [];
			if (errors[0])
				return `Fix ${errors.length} error${errors.length > 1 ? "s" : ""} in the compose file first. ${errors[0].line ? `Line ${errors[0].line}: ` : ""}${errors[0].message}`;
			return true;
		}
		if (s.src === "dir") {
			if (!s.dir) return "Choose a directory that contains a compose file.";
			if (!s.composeFile) return `No compose file found in ${s.dir}.`;
			return true;
		}
		if (!s.git.url.trim()) return "Enter the repository URL.";
		const urlProblem = gitUrlError(s.git.url);
		if (urlProblem) return urlProblem;
		if (!GitRef.safeParse(s.git.branch).success)
			return "That is not a valid branch name.";
		if (!ComposePath.safeParse(s.git.path).success)
			return "The compose path must be a relative path ending in .yml or .yaml.";
		if (s.git.test.state !== "ok")
			return "Run “Test access” so neod knows it can read the repository.";
		return true;
	}
	if (step === 1) {
		if (!s.name) return "Give the stack a name.";
		return nameError(s.name, ctx.existing) ?? true;
	}
	if (step === 2) {
		const keys = s.env.map((r) => r.key).filter(Boolean);
		const missing = missingVariables(ctx.check, keys);
		if (missing.length)
			return `Set ${missing.join(", ")} (or remove the reference) before continuing.`;
		const empty = s.env.find((r) => r.kind === "secret" && r.key && !r.value);
		if (empty)
			return `The secret ${empty.key} is empty. Enter a value or generate one.`;
		const dup = keys.find((k, i) => keys.indexOf(k) !== i);
		if (dup) return `Variable ${dup} is listed twice.`;
		const half = s.env.find((r) => r.key === "" && r.value !== "");
		if (half) return "A variable has a value but no name.";
		return true;
	}
	if (step === 3) {
		if (ctx.direct?.on && ctx.direct.error) return ctx.direct.error;
		if (!s.publish) return true;
		const target = splitTarget(s.pub.target);
		if (!target)
			return "No service with a port to route. Switch to “Keep it private” or add a port to the compose file.";
		if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(s.pub.label))
			return "The hostname may contain a-z, 0-9 and hyphens.";
		if (!s.pub.zone) return "Choose a zone.";
		if (ctx.taken.includes(`${s.pub.label}.${s.pub.zone}`))
			return `${s.pub.label}.${s.pub.zone} is already routed.`;
		if (s.pub.access === "access" && s.pub.emails.length === 0)
			return "Add at least one e-mail address that may sign in.";
		return true;
	}
	return reviewProblems(s, ctx).length === 0
		? true
		: "Resolve the failing checks above.";
}

export type ReviewCheck = { ok: boolean; title: string; detail: string };

/** The pre-flight list of the Review step. */
export function reviewChecks(s: WizardState, ctx: StepContext): ReviewCheck[] {
	const errors = ctx.check ? errorsOf(ctx.check.issues) : [];
	const conflicts =
		ctx.check?.issues.filter((i) => i.code === "port-conflict") ?? [];
	const keys = s.env.map((r) => r.key).filter(Boolean);
	const missing = missingVariables(ctx.check, keys);
	const secrets = s.env.filter((r) => r.kind === "secret").length;
	const free = !nameError(s.name, ctx.existing) && s.name !== "";
	const out: ReviewCheck[] = [
		{
			ok: errors.length === 0,
			title: "Compose file is valid",
			detail: errors.length
				? `${errors.length} error(s) to fix`
				: ctx.check
					? `${ctx.check.services.length} service${ctx.check.services.length === 1 ? "" : "s"} found`
					: "checked on deploy",
		},
		{
			ok: conflicts.length === 0,
			title: "No port conflicts",
			detail: conflicts[0]?.message ?? "no published ports clash",
		},
		{
			ok: missing.length === 0,
			title: "All variables have a value",
			detail: missing.length
				? `${missing.join(", ")} missing`
				: `${keys.length} variable${keys.length === 1 ? "" : "s"} · ${secrets} secret${secrets === 1 ? "" : "s"}`,
		},
		{
			ok: free,
			title: "Stack name is available",
			detail: s.name || "no name yet",
		},
	];
	if (s.publish) {
		const host = `${s.pub.label}.${s.pub.zone}`;
		out.push({
			ok: !ctx.taken.includes(host),
			title: "Hostname is free",
			detail: host,
		});
	}
	if (ctx.direct?.on)
		out.push({
			ok: ctx.direct.error === null,
			title: "Direct port is free",
			detail: ctx.direct.error ?? `${ctx.direct.port} on ${ctx.direct.box}`,
		});
	const risks = ctx.check?.risks ?? [];
	if (risks.some((r) => r !== "published_ports")) {
		// only a pasted file's ticks count; a folder or a repository is allowed on the stack's page
		const here = s.src === "inline";
		out.push({
			ok: !here || allAcknowledged(risks, s.acknowledged),
			title: here
				? "Extra powers are acknowledged"
				: "Extra powers are asked for on the stack's page",
			detail: risks.join(", "),
		});
	}
	return out;
}

export const reviewProblems = (s: WizardState, ctx: StepContext) =>
	reviewChecks(s, ctx).filter((c) => !c.ok);
