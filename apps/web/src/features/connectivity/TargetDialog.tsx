import {
	type BuiltinKey,
	type ConnectivityTarget,
	type TargetGroup,
	TargetInput,
	type TargetKind,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { GROUP_LABEL, KIND_LABEL, latencyText } from "./format";
import { connectivityKey, targetsKey } from "./queries";

type Form = {
	name: string;
	kind: TargetKind;
	group: TargetGroup;
	host: string;
	port: string;
	url: string;
	expectStatus: string;
	query: string;
	builtin: BuiltinKey;
	intervalSec: string;
	timeoutSec: string;
	threshold: string;
	enabled: boolean;
};

const BUILTIN_LABEL: Record<BuiltinKey, string> = {
	gateway: "The router (default route)",
	tunnel: "The Cloudflare tunnel",
	tailscale: "Tailscale",
	nas: "The NAS (NFS port)",
};

const BUILTIN_GROUP: Record<BuiltinKey, TargetGroup> = {
	gateway: "network",
	tunnel: "service",
	tailscale: "service",
	nas: "service",
};

const blank: Form = {
	name: "",
	kind: "icmp",
	group: "internet",
	host: "",
	port: "",
	url: "",
	expectStatus: "",
	query: "example.com",
	builtin: "gateway",
	intervalSec: "30",
	timeoutSec: "3",
	threshold: "3",
	enabled: true,
};

const fromTarget = (t: ConnectivityTarget): Form => ({
	name: t.name,
	kind: t.kind,
	group: t.group,
	host: t.host ?? "",
	port: t.port === null ? "" : String(t.port),
	url: t.url ?? "",
	expectStatus: t.expectStatus === null ? "" : String(t.expectStatus),
	query: t.query ?? "example.com",
	builtin: t.builtin ?? "gateway",
	intervalSec: String(t.intervalSec),
	timeoutSec: String(t.timeoutMs / 1000),
	threshold: String(t.threshold),
	enabled: t.enabled,
});

/** What the form says as the server's input: fields that do not belong to the kind are null. */
export function toInput(f: Form): unknown {
	const num = (s: string) => (s.trim() === "" ? Number.NaN : Number(s));
	const needs = {
		host: f.kind === "icmp" || f.kind === "tcp" || f.kind === "dns",
		port: f.kind === "tcp",
		url: f.kind === "https",
		query: f.kind === "dns",
		builtin: f.kind === "builtin",
	};
	return {
		name: f.name,
		kind: f.kind,
		group: f.kind === "builtin" ? BUILTIN_GROUP[f.builtin] : f.group,
		host: needs.host ? f.host.trim() || null : null,
		port: needs.port ? num(f.port) : null,
		url: needs.url ? f.url.trim() : null,
		expectStatus:
			needs.url && f.expectStatus.trim() !== "" ? num(f.expectStatus) : null,
		query: needs.query ? f.query.trim() : null,
		builtin: needs.builtin ? f.builtin : null,
		intervalSec: num(f.intervalSec),
		timeoutMs: Math.round(num(f.timeoutSec) * 1000),
		threshold: num(f.threshold),
		enabled: f.enabled,
	};
}

/** Field errors of a failed parse, by the form's field names. */
function problems(input: unknown): {
	data?: TargetInput;
	errors: Partial<Record<string, string>>;
} {
	const parsed = TargetInput.safeParse(input);
	if (parsed.success) return { data: parsed.data as never, errors: {} };
	const errors: Partial<Record<string, string>> = {};
	for (const issue of parsed.error.issues) {
		const key = String(issue.path[0] ?? "name");
		const field = key === "timeoutMs" ? "timeoutSec" : key;
		errors[field] ??=
			issue.code === "too_small" && key === "name"
				? "Give it a name"
				: issue.code === "invalid_type"
					? "Fill this in"
					: issue.message;
	}
	return { errors };
}

const messageOf = (error: unknown) => errorText(error, "That did not work.");

type TestResult = {
	outcome: "ok" | "fail" | "off";
	latencyMs: number | null;
	detail: string | null;
	via: "icmp" | "tcp" | null;
};

/** Add a check, or edit one. Nothing is saved until Save; Test asks the server for one probe of what the form says. */
export function TargetDialog({
	open,
	onOpenChange,
	target,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The target being edited; none for a new one. */
	target?: ConnectivityTarget;
}) {
	const id = useId();
	const queryClient = useQueryClient();
	const [form, setForm] = useState<Form>(target ? fromTarget(target) : blank);
	const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
	const [failure, setFailure] = useState<string | null>(null);
	const [result, setResult] = useState<TestResult | null>(null);
	const [busy, setBusy] = useState<"test" | "save" | null>(null);
	const set = <K extends keyof Form>(key: K, value: Form[K]) => {
		setForm((f) => ({ ...f, [key]: value }));
		setResult(null);
		setErrors((e) => ({ ...e, [key]: undefined }));
	};
	const f = form;

	const parse = () => {
		const { data, errors: found } = problems(toInput(f));
		setErrors(found);
		return data;
	};

	const test = async () => {
		const data = parse();
		if (!data) return;
		setBusy("test");
		setFailure(null);
		try {
			setResult(await trpcClient.connectivity.targets.test.mutate(data));
		} catch (error) {
			setResult(null);
			setFailure(messageOf(error));
		} finally {
			setBusy(null);
		}
	};

	const save = async () => {
		const data = parse();
		if (!data) return;
		setBusy("save");
		setFailure(null);
		try {
			if (target)
				await trpcClient.connectivity.targets.update.mutate({
					id: target.id,
					target: data,
				});
			else await trpcClient.connectivity.targets.create.mutate(data);
			await queryClient.invalidateQueries({ queryKey: targetsKey });
			await queryClient.invalidateQueries({ queryKey: connectivityKey });
			onOpenChange(false);
		} catch (error) {
			setFailure(messageOf(error));
		} finally {
			setBusy(null);
		}
	};

	const hostLabel =
		f.kind === "dns" ? "Resolver to ask" : "Host name or IPv4 address";
	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title={target ? "Edit check" : "Add a check"}
			subtitle="neod asks the target on its own interval and records whether it answered."
			icon="network"
			size="md"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button loading={busy === "test"} onClick={() => void test()}>
						Test
					</Button>
					<Button
						variant="primary"
						loading={busy === "save"}
						onClick={() => void save()}
					>
						{target ? "Save" : "Add"}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				{failure ? (
					<Banner kind="error" title="Not saved">
						{failure}
					</Banner>
				) : null}
				{result ? (
					<Banner
						kind={result.outcome === "ok" ? "success" : "warn"}
						title={
							result.outcome === "ok"
								? `Answered in ${latencyText(result.latencyMs)}`
								: result.outcome === "off"
									? "Does not apply on this host"
									: "No answer"
						}
					>
						{result.via === "tcp"
							? "Answered by a TCP connect: this host cannot send pings. "
							: ""}
						{result.detail ?? ""}
					</Banner>
				) : null}
				<Field label="Name" htmlFor={`${id}-name`} error={errors.name}>
					<Input
						id={`${id}-name`}
						value={f.name}
						maxLength={60}
						invalid={!!errors.name}
						onChange={(e) => set("name", e.target.value)}
					/>
				</Field>
				<Field label="What to check" htmlFor={`${id}-kind`}>
					<Select
						id={`${id}-kind`}
						value={f.kind}
						onChange={(e) => {
							const kind = e.target.value as TargetKind;
							set("kind", kind);
							if (kind === "builtin") set("group", BUILTIN_GROUP[f.builtin]);
						}}
						options={(Object.keys(KIND_LABEL) as TargetKind[]).map((k) => ({
							value: k,
							label: KIND_LABEL[k],
						}))}
					/>
				</Field>
				{f.kind === "builtin" ? (
					<Field label="Which one" htmlFor={`${id}-builtin`}>
						<Select
							id={`${id}-builtin`}
							value={f.builtin}
							onChange={(e) => set("builtin", e.target.value as BuiltinKey)}
							options={(Object.keys(BUILTIN_LABEL) as BuiltinKey[]).map(
								(k) => ({ value: k, label: BUILTIN_LABEL[k] }),
							)}
						/>
					</Field>
				) : null}
				{f.kind === "icmp" || f.kind === "tcp" || f.kind === "dns" ? (
					<Field
						label={hostLabel}
						htmlFor={`${id}-host`}
						error={errors.host}
						optional={f.kind === "dns"}
						help={
							f.kind === "dns"
								? "Leave empty to ask this host's own resolver."
								: f.kind === "icmp"
									? "A ping. If this host cannot send pings, neod connects to port 443, 53 or 80 instead and says so."
									: undefined
						}
					>
						<Input
							id={`${id}-host`}
							mono
							value={f.host}
							invalid={!!errors.host}
							placeholder={f.kind === "dns" ? "9.9.9.9" : "192.168.1.20"}
							onChange={(e) => set("host", e.target.value)}
						/>
					</Field>
				) : null}
				{f.kind === "tcp" ? (
					<Field label="Port" htmlFor={`${id}-port`} error={errors.port}>
						<Input
							id={`${id}-port`}
							mono
							inputMode="numeric"
							value={f.port}
							invalid={!!errors.port}
							onChange={(e) => set("port", e.target.value)}
						/>
					</Field>
				) : null}
				{f.kind === "https" ? (
					<Field
						label="Web address"
						htmlFor={`${id}-url`}
						error={errors.url}
						help="https only. Up when the server answers with the status below, or with anything but an error of its own (5xx) when that is empty."
					>
						<Input
							id={`${id}-url`}
							mono
							value={f.url}
							invalid={!!errors.url}
							placeholder="https://example.com/"
							onChange={(e) => set("url", e.target.value)}
						/>
					</Field>
				) : null}
				{f.kind === "https" ? (
					<Field
						label="Expected status"
						htmlFor={`${id}-expect`}
						error={errors.expectStatus}
						optional
						help="204 for a check that a captive portal would answer with a page (200) or a redirect (302)."
					>
						<Input
							id={`${id}-expect`}
							mono
							inputMode="numeric"
							value={f.expectStatus}
							invalid={!!errors.expectStatus}
							placeholder="204"
							onChange={(e) => set("expectStatus", e.target.value)}
						/>
					</Field>
				) : null}
				{f.kind === "dns" ? (
					<Field
						label="Name to look up"
						htmlFor={`${id}-query`}
						error={errors.query}
					>
						<Input
							id={`${id}-query`}
							mono
							value={f.query}
							invalid={!!errors.query}
							onChange={(e) => set("query", e.target.value)}
						/>
					</Field>
				) : null}
				{f.kind !== "builtin" ? (
					<Field
						label="Counts toward"
						htmlFor={`${id}-group`}
						help="Internet checks vote on whether the internet is up. The others are shown and recorded on their own."
					>
						<Select
							id={`${id}-group`}
							value={f.group}
							onChange={(e) => set("group", e.target.value as TargetGroup)}
							options={(Object.keys(GROUP_LABEL) as TargetGroup[]).map((g) => ({
								value: g,
								label: GROUP_LABEL[g],
							}))}
						/>
					</Field>
				) : null}
				<div className="grid grid-3">
					<Field
						label="Check every"
						htmlFor={`${id}-every`}
						error={errors.intervalSec}
						help="seconds"
					>
						<Input
							id={`${id}-every`}
							mono
							inputMode="numeric"
							value={f.intervalSec}
							invalid={!!errors.intervalSec}
							onChange={(e) => set("intervalSec", e.target.value)}
						/>
					</Field>
					<Field
						label="Give up after"
						htmlFor={`${id}-timeout`}
						error={errors.timeoutSec}
						help="seconds"
					>
						<Input
							id={`${id}-timeout`}
							mono
							inputMode="decimal"
							value={f.timeoutSec}
							invalid={!!errors.timeoutSec}
							onChange={(e) => set("timeoutSec", e.target.value)}
						/>
					</Field>
					<Field
						label="Down after"
						htmlFor={`${id}-threshold`}
						error={errors.threshold}
						help="failures in a row"
					>
						<Input
							id={`${id}-threshold`}
							mono
							inputMode="numeric"
							value={f.threshold}
							invalid={!!errors.threshold}
							onChange={(e) => set("threshold", e.target.value)}
						/>
					</Field>
				</div>
				<Switch
					label="Switched on"
					desc="A check that is off is not probed and does not count."
					checked={f.enabled}
					onChange={(e) => set("enabled", e.target.checked)}
				/>
			</div>
		</Dialog>
	);
}
