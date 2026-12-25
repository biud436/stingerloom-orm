import { defineChildJoinTableSuite } from "./helpers/child-join-table-suite";
import { getTestDrivers } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];

for (const { label, type, options } of drivers) {
  defineChildJoinTableSuite(label, type, () => options);
}
if (drivers.length === 0) {
  it.skip("runs with INTEGRATION_TEST=true", () => undefined);
}
