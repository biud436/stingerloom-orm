import { defineBufferRollbackRelationsSuite } from "./helpers/buffer-rollback-relations-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferRollbackRelationsSuite(label, () => options);
