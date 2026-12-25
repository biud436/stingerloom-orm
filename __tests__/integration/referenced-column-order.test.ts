import { defineReferencedColumnOrderSuite } from "./helpers/referenced-column-order-suite";
import { getTestDrivers } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];

for (const { label, options } of drivers) {
  defineReferencedColumnOrderSuite(label, () => options);
}
if (drivers.length === 0) {
  it.skip("runs with INTEGRATION_TEST=true", () => undefined);
}
