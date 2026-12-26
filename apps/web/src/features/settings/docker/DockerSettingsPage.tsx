import type { DockerRetentionSettings } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { AppsSettings } from "@/features/docker/AppsSettings";
import { trpcClient } from "@/lib/trpc";
import { typedSince, useMovedOn } from "@/lib/use-following";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";

export const DOCKER_RETENTION_KEY = ["settings", "docker"] as const;

type RetentionKey = keyof DockerRetentionSettings;
const KEYS: RetentionKey[] = ["deployCount", "deployDays", "revisionsKept"];

const FIELDS: Record<
	RetentionKey,
	{
		label: string;
		min: number;
		max: number;
		unit: string;
		defaultValue: number;
	}
> = {
	deployCount: {
		label: "Deployments kept per stack",
		min: 10,
		max: 200,
		unit: "deployments",
		defaultValue: 50,
	},
	deployDays: {
		label: "Deployment history kept (days)",
		min: 7,
		max: 365,
		unit: "days",
		defaultValue: 90,
	},
	revisionsKept: {
		label: "Stack revisions kept",
		min: 5,
		max: 100,
		unit: "revisions",
		defaultValue: 20,
	},
};

export type ParseResult =
	{ ok: true; value: number } | { ok: false; reason: string };

/** The typed text as a whole number inside the bounds, or the reason it is not. */
export function parseBound(
	text: string,
	field: { min: number; max: number; unit: string },
): ParseResult {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed))
		return { ok: false, reason: "Type a whole number." };
	const value = Number(trimmed);
	if (value < field.min || value > field.max)
		return {
			ok: false,
			reason: `Choose between ${field.min} and ${field.max} ${field.unit}.`,
		};
	return { ok: true, value };
}

function toSettings(
	results: Record<RetentionKey, ParseResult>,
): DockerRetentionSettings | null {
	const count = results.deployCount;
	const days = results.deployDays;
	const revisions = results.revisionsKept;
	if (!count.ok || !days.ok || !revisions.ok) return null;
	return {
		deployCount: count.value,
		deployDays: days.value,
		revisionsKept: revisions.value,
	};
}

/**
 * Settings > Docker: how much deployment history and how many stack revisions neo keeps. Lowering a value removes the
 * older history on the next deploy. Plain numbers only, so no login rule applies; every change is audited.
 */
export function RetentionCard() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const query = useQuery({
		queryKey: DOCKER_RETENTION_KEY,
		queryFn: () => trpcClient.settings.docker.get.query(),
	});
	const [drafts, setDrafts] = useState<Partial<Record<RetentionKey, string>>>(
		{},
	);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const moved = useMovedOn(
		query.data && KEYS.map((key) => query.data[key]),
		Object.keys(drafts).length > 0,
	);

	if (query.isPending)
		return (
			<section aria-label="Retention">
				<SectionHead title="Retention" />
				<Skeleton kind="rows" lines={3} />
			</section>
		);
	if (query.isLoadingError)
		return (
			<section aria-label="Retention">
				<SectionHead title="Retention" />
				<Banner
					kind="error"
					title="Could not read the retention settings"
					action={<RetryButton onClick={() => void query.refetch()} />}
				>
					{errorText(query.error)}
				</Banner>
			</section>
		);

	const stored = query.data;
	const text = (key: RetentionKey) => drafts[key] ?? String(stored[key]);
	const results = Object.fromEntries(
		KEYS.map((key) => [key, parseBound(text(key), FIELDS[key])]),
	) as Record<RetentionKey, ParseResult>;
	const next = toSettings(results);
	/** How many of the three numbers differ from what is saved (what the footer counts). */
	const dirtyCount = KEYS.filter(
		(key) => text(key) !== String(stored[key]),
	).length;

	const save = async () => {
		if (!next) return;
		setSaving(true);
		setError(undefined);
		try {
			const saved = await trpcClient.settings.docker.set.mutate(next);
			queryClient.setQueryData(DOCKER_RETENTION_KEY, saved);
			setDrafts((now) => typedSince(now, drafts));
			moved.saved(KEYS.map((key) => saved[key]));
			toast("Retention saved", { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setSaving(false);
		}
	};

	return (
		<section aria-label="Retention">
			<SectionHead
				title="Retention"
				desc="How much history neod keeps for stacks. Lowering a value removes the older history on the next deploy."
			/>
			<div className="card card-b">
				{KEYS.map((key) => {
					const field = FIELDS[key];
					const result = results[key];
					return (
						<Field
							key={key}
							label={field.label}
							htmlFor={`docker-${key}`}
							help={
								result.ok
									? `${field.min} to ${field.max} ${field.unit}. The default is ${field.defaultValue}.`
									: result.reason
							}
						>
							<Input
								id={`docker-${key}`}
								type="text"
								inputMode="numeric"
								autoComplete="off"
								value={text(key)}
								onChange={(event) =>
									setDrafts((current) => ({
										...current,
										[key]: event.target.value,
									}))
								}
							/>
						</Field>
					);
				})}
				{error ? (
					<p role="alert" className="text-sm text-bad">
						{error}
					</p>
				) : null}
			</div>
			<ChangedMeanwhile
				show={moved.movedOn && dirtyCount > 0 && !saving}
				onLoad={() => setDrafts({})}
			/>
			<FormFooter
				dirtyCount={dirtyCount}
				saving={saving}
				onSave={() => void save()}
				onDiscard={() => {
					setDrafts({});
					setError(undefined);
				}}
				disabledReason={
					next === null ? "Fix the values marked above first." : undefined
				}
			/>
		</section>
	);
}

/** Settings > Docker (feature `docker`). */
export function DockerSettingsPage() {
	return (
		<div className="set">
			<SettingsHead current="docker" />
			<div className="set-sections">
				<RetentionCard />
				<AppsSettings />
			</div>
		</div>
	);
}
