import { defineBufferKeySuite } from "./helpers/buffer-key-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferKeySuite(label, () => options);
