import { defineBufferRollbackSuite } from "./helpers/buffer-rollback-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferRollbackSuite(label, () => options);
