import { getTestDrivers } from "./helpers/driver-config";
import { defineStreamSuite } from "./helpers/stream-suite";

for (const { label, options } of getTestDrivers()) defineStreamSuite(label, options);
