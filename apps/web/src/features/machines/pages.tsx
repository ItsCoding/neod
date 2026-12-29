import { type AnyPageDef, definePage } from "@/page-def";
import { ConsoleWindow } from "./console/ConsoleWindow";
import { MachineDetailPage, resolveTab } from "./detail/MachineDetailPage";
import { DETAIL_TABS } from "./detail/tabs";
import {
	IsoLibraryPage,
	validateLibrarySearch,
} from "./library/IsoLibraryPage";
import { MachinesPage } from "./MachinesPage";
import {
	NewMachineWizard,
	validateNewMachineSearch,
} from "./wizard/NewMachineWizard";

export const machinesPages: AnyPageDef[] = [
	definePage({
		path: "/machines",
		app: "machines",
		windowKey: () => "machines",
		title: () => "Machines",
		render: () => <MachinesPage />,
	}),
	/** `?source=`, `?image=` and `?clone=` are the link parameters of the wizard (see `validateNewMachineSearch`). */
	definePage({
		path: "/machines/new",
		app: "machines",
		validateSearch: validateNewMachineSearch,
		windowKey: () => "machines/new",
		title: () => "New machine",
		parent: () => "/machines",
		render: ({ search }) => <NewMachineWizard search={search} />,
	}),
	/** The library; `?show=` picks its tab. Static, so it wins over `/machines/$name`. */
	definePage({
		path: "/machines/library",
		app: "machines",
		validateSearch: validateLibrarySearch,
		windowKey: () => "machines/library",
		title: () => "Disk image library",
		render: ({ search }) => <IsoLibraryPage {...search} />,
	}),
	/** `/machines/<name>`: the Overview tab. */
	definePage({
		path: "/machines/$name",
		app: "machines",
		windowKey: ({ name }) => `machine:${name}`,
		title: ({ name }) => name,
		parent: () => "/machines",
		render: ({ params }) => (
			<MachineDetailPage name={params.name} tab="overview" tabs={DETAIL_TABS} />
		),
	}),
	/** `/machines/<name>/<tab>`; old tab names (settings, network, disks, vitals) resolve to their new tab. */
	definePage({
		path: "/machines/$name/$tab",
		app: "machines",
		windowKey: ({ name }) => `machine:${name}`,
		title: ({ name }) => name,
		parent: () => "/machines",
		render: ({ params }) => (
			<MachineDetailPage
				name={params.name}
				tab={resolveTab(params.tab, DETAIL_TABS)}
				tabs={DETAIL_TABS}
			/>
		),
	}),

	/** The console of one machine, immersive: the Machines app's console screen (its parent is the Console tab). */
	definePage({
		path: "/machines/$name/screen",
		app: "machines",
		windowSize: { w: 960, h: 640 },
		windowKey: ({ name }) => `console:${name}`,
		title: ({ name }) => `${name} console`,
		parent: ({ name }) => `/machines/${encodeURIComponent(name)}/console`,
		render: ({ params }) => <ConsoleWindow name={params.name} />,
	}),
];
