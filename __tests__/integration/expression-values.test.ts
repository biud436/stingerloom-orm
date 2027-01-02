import { defineExpressionValuesSuite } from "./helpers/expression-values-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineExpressionValuesSuite(label, () => options);
