import { defineJsonPlainStringsSuite } from "./helpers/json-plain-strings-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineJsonPlainStringsSuite(label, () => options);
