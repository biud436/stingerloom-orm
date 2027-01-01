import { defineDateColumnSuite } from "./helpers/date-column-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineDateColumnSuite(label, () => options);
