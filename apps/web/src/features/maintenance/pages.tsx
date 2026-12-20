import { VulnTargetKind } from "@neo/shared";
import { type AnyPageDef, definePage } from "@/page-def";
import { MaintenancePage } from "./MaintenancePage";
import { TargetScreen } from "./TargetScreen";
import type { VulnSelection } from "./vulns/queries";

/** `?kind=&ref=` name the target a finding is on; without both the address names no finding. */
const validateFinding = (search: Record<string, unknown>) => {
	const kind = VulnTargetKind.safeParse(search.kind);
	return {
		kind: kind.success ? kind.data : undefined,
		ref:
			typeof search.ref === "string" && search.ref !== ""
				? search.ref
				: undefined,
	};
};

const findingOf = (
	cve: string,
	search: ReturnType<typeof validateFinding>,
): VulnSelection | null =>
	search.kind && search.ref
		? { cve, kind: search.kind, ref: search.ref }
		: null;

// Maintenance: one window; the tab is the second segment (`/maintenance/vulnerabilities`), the Overview is the plain `/maintenance`.
// A target, a finding and a report are screens of the app: `/maintenance/targets/<kind>:<ref>` (the id of the Overview row,
// URL-encoded), `/maintenance/vulnerabilities/<cve>?kind=&ref=`, `/maintenance/auto-update/<item id>` (the item's drawer) and
// `/maintenance/changelogs/<id>`. The rows of one page share a
// `mountKey`, so opening a finding or a report does not start the tab over (its filters, its scan log).
export const maintenancePages: AnyPageDef[] = [
	definePage({
		path: "/maintenance",
		app: "maintenance",
		windowKey: () => "maintenance",
		title: () => "Maintenance",
		render: () => <MaintenancePage />,
	}),
	definePage({
		path: "/maintenance/$tab",
		app: "maintenance",
		windowKey: () => "maintenance",
		title: () => "Maintenance",
		mountKey: "maintenance",
		render: ({ params }) => <MaintenancePage tab={params.tab} />,
	}),
	definePage({
		path: "/maintenance/targets/$id",
		app: "maintenance",
		windowKey: () => "maintenance",
		title: () => "Maintenance",
		parent: () => "/maintenance",
		render: ({ params }) => <TargetScreen id={params.id} />,
	}),
	definePage({
		path: "/maintenance/vulnerabilities/$cve",
		app: "maintenance",
		validateSearch: validateFinding,
		windowKey: () => "maintenance",
		title: () => "Maintenance",
		parent: () => "/maintenance/vulnerabilities",
		mountKey: "maintenance",
		render: ({ params, search }) => (
			<MaintenancePage
				tab="vulnerabilities"
				selection={findingOf(params.cve, search)}
			/>
		),
	}),
	definePage({
		path: "/maintenance/auto-update/$item",
		app: "maintenance",
		windowKey: () => "maintenance",
		title: () => "Maintenance",
		parent: () => "/maintenance/auto-update",
		mountKey: "maintenance",
		render: ({ params }) => (
			<MaintenancePage tab="auto-update" item={params.item} />
		),
	}),
	definePage({
		path: "/maintenance/changelogs/$report",
		app: "maintenance",
		windowKey: () => "maintenance",
		title: () => "Maintenance",
		parent: () => "/maintenance/changelogs",
		mountKey: "maintenance",
		render: ({ params }) => (
			<MaintenancePage tab="changelogs" report={params.report} />
		),
	}),
];
