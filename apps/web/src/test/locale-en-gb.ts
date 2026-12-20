// Import for the side effect, in a test that spells out the time of day it expects ("14:35"). The app writes dates and times
// in the browser's locale (`Intl.DateTimeFormat` without a locale), so such a test only passes on a machine whose locale has a
// 24-hour clock: a CI runner has en-US ("02:35 PM"). Importing this gives the formatters a default of en-GB for this test file
// (vitest isolates the modules of each file). Tests that compare with what the machine's own locale writes do not import it.
const RealDateTimeFormat = Intl.DateTimeFormat;
type Args = ConstructorParameters<typeof Intl.DateTimeFormat>;

Intl.DateTimeFormat = new Proxy(RealDateTimeFormat, {
	apply: (target, _this, args: Args) => target(args[0] ?? "en-GB", args[1]),
	construct: (target, args: Args) => new target(args[0] ?? "en-GB", args[1]),
});
