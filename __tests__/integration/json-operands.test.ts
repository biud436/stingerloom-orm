import { defineJsonOperandsSuite } from "./helpers/json-operands-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineJsonOperandsSuite(label, () => options);
