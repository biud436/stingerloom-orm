import { defineBufferMoveSuite } from "./helpers/buffer-move-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferMoveSuite(label, () => options);
