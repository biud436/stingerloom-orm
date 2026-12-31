import { defineBufferIdentitySuite } from "./helpers/buffer-identity-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferIdentitySuite(label, () => options);
