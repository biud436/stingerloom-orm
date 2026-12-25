import { defineDropIndexedColumnSuite } from "./helpers/drop-indexed-column-suite";
import { getTestDrivers } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];

for (const { label, type, options } of drivers) {
  defineDropIndexedColumnSuite(label, type, () => options);
}
if (drivers.length === 0) {
  it.skip("runs with INTEGRATION_TEST=true", () => undefined);
}
