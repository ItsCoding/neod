// "Versions" in the Notes settings: how often one is kept, for how long, and what they use.
import { NotesVersionsSettings } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import { typedSince, useMovedOn } from "@/lib/use-following";
import { useNotesApi } from "../queries";
import { versionKeys } from "./api";
import { lowersRetention } from "./model";
import "./versions.css";

const FIELDS = [
	["everyMinutes", "While you edit, keep one every", "minutes"],
	["keepAllHours", "Keep all of them for", "hours"],
	["dailyDays", "Then one per day for", "days"],
	["weeklyWeeks", "Then one per week for", "weeks"],
] as const;

type Name = (typeof FIELDS)[number][0];

const limits = (name: Name) => {
	const field = NotesVersionsSettings.shape[name].unwrap();
	return { min: field.minValue as number, max: field.maxValue as number };
};

const count = (n: number) => n.toLocaleString("en-US");

export function VersionSettings({ readOnly }: { readOnly: boolean }) {
	const api = useNotesApi();
	const toast = useToast();
	const queryClient = useQueryClient();
	const state = useQuery({
		queryKey: versionKeys.settings,
		queryFn: () => api.versions.settings(),
	});
	const [typed, setTyped] = useState<Partial<Record<Name, string>>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const moved = useMovedOn(state.data?.settings, Object.keys(typed).length > 0);

	if (state.isPending) return <Skeleton lines={4} />;
	if (state.isLoadingError)
		return (
			<Banner kind="error" title="Could not read the version settings">
				{errorText(state.error)}
			</Banner>
		);

	const saved = state.data.settings;
	const text = (name: Name) => typed[name] ?? String(saved[name]);
	const problemOf = (name: Name) => {
		const { min, max } = limits(name);
		const n = Number(text(name));
		return text(name).trim() !== "" &&
			Number.isInteger(n) &&
			n >= min &&
			n <= max
			? null
			: `A whole number from ${min} to ${max}`;
	};
	const valid = FIELDS.every(([name]) => !problemOf(name));
	const next = Object.fromEntries(
		FIELDS.map(([name]) => [name, Number(text(name))]),
	) as NotesVersionsSettings;
	const changed = FIELDS.some(([name]) => text(name) !== String(saved[name]));

	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await api.versions.setSettings(next);
			await queryClient.invalidateQueries({ queryKey: versionKeys.all });
			setTyped((now) => typedSince(now, typed));
			moved.saved({ ...saved, ...next });
			toast("Version settings saved", { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const { bytes, versions, pages, named } = state.data;
	return (
		<form
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				if (valid && changed && !readOnly) void save();
			}}
		>
			<fieldset className="nt-vset">
				<legend className="label">Versions</legend>
				{FIELDS.map(([name, label, unit]) => {
					const problem = problemOf(name);
					const id = `nt-versions-${name}`;
					return (
						<div key={name}>
							<div className="nt-vset-row">
								<label htmlFor={id}>{label}</label>
								<Input
									aria-describedby={problem ? `${id}-err` : `${id}-unit`}
									aria-invalid={problem ? true : undefined}
									disabled={readOnly}
									id={id}
									inputMode="numeric"
									max={limits(name).max}
									min={limits(name).min}
									onChange={(event) =>
										setTyped((now) => ({ ...now, [name]: event.target.value }))
									}
									type="number"
									value={text(name)}
								/>
								<span className="dim" id={`${id}-unit`}>
									{unit}
								</span>
							</div>
							{problem ? (
								<div className="err" id={`${id}-err`} role="alert">
									{problem}
								</div>
							) : null}
						</div>
					);
				})}
				<p className="nt-vset-use">
					Versions use <strong>{formatBytes(bytes)}</strong> · {count(versions)}{" "}
					{versions === 1 ? "version" : "versions"} of {count(pages)}{" "}
					{pages === 1 ? "page" : "pages"} · {count(named)}{" "}
					{named === 1
						? "version kept by name is"
						: "versions kept by name are"}{" "}
					never removed.
				</p>
				{valid && lowersRetention(saved, next) ? (
					<Banner kind="warn">
						Older versions are removed within the hour.
					</Banner>
				) : null}
				{error ? (
					<div className="err" role="alert">
						{error}
					</div>
				) : null}
				<ChangedMeanwhile
					show={moved.movedOn && changed && !busy}
					onLoad={() => setTyped({})}
				/>
				{/* Only once there is something to save: the dialog has other forms with their own button. */}
				{readOnly || !changed ? null : (
					<div>
						<Button
							disabled={!valid}
							loading={busy}
							type="submit"
							variant="primary"
						>
							Save
						</Button>
					</div>
				)}
			</fieldset>
		</form>
	);
}
