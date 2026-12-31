import { defineJoinedRowKeysSuite } from "./helpers/joined-row-keys-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineJoinedRowKeysSuite(label, () => options);
