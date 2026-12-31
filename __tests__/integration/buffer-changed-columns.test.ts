import { defineChangedColumnsSuite } from "./helpers/changed-columns-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineChangedColumnsSuite(label, () => options);
