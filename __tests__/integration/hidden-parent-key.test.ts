import { defineHiddenParentKeySuite } from "./helpers/hidden-parent-key-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineHiddenParentKeySuite(label, () => options);
