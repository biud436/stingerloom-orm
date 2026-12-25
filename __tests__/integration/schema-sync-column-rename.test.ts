import { defineColumnRenameSuite } from "./helpers/column-rename-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineColumnRenameSuite(label, () => options);
