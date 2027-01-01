import { defineBufferPartialCollectionsSuite } from "./helpers/buffer-partial-collections-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBufferPartialCollectionsSuite(label, () => options);
