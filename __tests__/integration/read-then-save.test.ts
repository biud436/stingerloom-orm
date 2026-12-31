import { getTestDrivers } from "./helpers/driver-config";
import { defineReadThenSaveSuite } from "./helpers/read-then-save-suite";

for (const { label, options } of getTestDrivers()) defineReadThenSaveSuite(label, () => options);
