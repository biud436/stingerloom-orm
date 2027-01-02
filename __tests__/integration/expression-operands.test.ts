import { defineExpressionOperandsSuite } from "./helpers/expression-operands-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineExpressionOperandsSuite(label, () => options);
