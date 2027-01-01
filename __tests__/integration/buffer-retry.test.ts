import { defineBufferRetrySuite } from "./helpers/buffer-retry-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferRetrySuite(label, () => options);
