import { defineForeignKeyTargetSuite } from "./helpers/foreign-key-target-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineForeignKeyTargetSuite(label, () => options);
