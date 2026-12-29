import { type IsoImage, type ReadyArch, ReadySystemId } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Select } from "@/components/ui/fields";
import { formatBytes } from "@/features/machines/format";
import { ReadyDownload } from "@/features/machines/library/ReadyDownload";
import {
	makerDay,
	newestBuild,
	systemOf,
	useReadyFetches,
	useReadySystems,
} from "@/features/machines/library/ready";

/** The ready system of the machine: which one, and its download when the library does not have it yet. */
export function ReadySource({
	system,
	isos,
	arch,
	onSystem,
}: {
	system: ReadySystemId | null;
	isos: readonly IsoImage[];
	/** The processor of this computer. */
	arch: ReadyArch;
	onSystem: (system: ReadySystemId) => void;
}) {
	const systems = useReadySystems(undefined);
	const fetches = useReadyFetches(undefined);
	if (systems.isError)
		return (
			<Banner kind="error" title="Could not load the ready systems">
				{systems.error.message}
			</Banner>
		);
	if (systems.data?.length === 0)
		return (
			<Banner kind="warn">
				There are no ready systems for the processor of this computer. Install
				from an ISO file instead.
			</Banner>
		);
	const view = systems.data?.find((s) => s.id === system);
	const label = view?.label ?? systemOf(system ?? "")?.label ?? "";
	const build = newestBuild(isos, system, arch);
	const jobId = system ? fetches.jobOf(system) : undefined;
	const error = system ? fetches.errorOf(system) : undefined;
	const bytes = systemOf(system ?? "")?.aboutBytes;
	return (
		<div className="stack-12">
			<Field
				label="Ready system"
				htmlFor="wiz-ready"
				help={
					build ? (
						<>
							It uses <span className="mono">{build.name}</span>
							{build.origin?.makerDate
								? `, made on ${makerDay(build.origin.makerDate)}`
								: ""}
							.{" "}
							<NavLink
								className="mch-ready-more"
								href="/machines/library?show=ready"
							>
								See all ready systems
							</NavLink>
						</>
					) : undefined
				}
			>
				<Select
					id="wiz-ready"
					value={system ?? ""}
					disabled={!systems.data}
					onChange={(event) => {
						const id = ReadySystemId.safeParse(event.target.value);
						if (id.success) onSystem(id.data);
					}}
					options={(systems.data ?? []).map((s) => ({
						value: s.id,
						label: `${s.label}${newestBuild(isos, s.id, arch) ? " · in the library" : ""}`,
					}))}
				/>
			</Field>
			{!build && view ? (
				<div className="stack-8">
					<p className="t2">
						{label} is not in the library yet
						{bytes ? ` (about ${formatBytes(bytes)} to download)` : ""}.{" "}
						{view.check}.
					</p>
					{fetches.isRunning(view.id) ? null : (
						<div>
							<Button
								icon="download"
								onClick={() => void fetches.start(view.id)}
							>
								Download {label}
							</Button>
						</div>
					)}
				</div>
			) : null}
			{error ? (
				<Banner kind="error" title="The download did not start">
					{error}
				</Banner>
			) : null}
			{jobId && !build ? (
				<ReadyDownload
					key={jobId}
					jobId={jobId}
					label={label}
					onEnd={() => fetches.ended(jobId)}
				/>
			) : null}
		</div>
	);
}
