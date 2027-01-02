import { defineDateExpressionsSuite } from "./helpers/date-expressions-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) defineDateExpressionsSuite(label, () => options);
