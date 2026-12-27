import { defineSharedTableSuite } from "./helpers/shared-table-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineSharedTableSuite(label, () => options);
