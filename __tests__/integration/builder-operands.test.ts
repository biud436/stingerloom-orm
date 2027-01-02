import { defineBuilderOperandsSuite } from "./helpers/builder-operands-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineBuilderOperandsSuite(label, () => options);
