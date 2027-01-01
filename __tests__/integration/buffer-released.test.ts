import { defineBufferReleasedSuite } from "./helpers/buffer-released-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferReleasedSuite(label, () => options);
