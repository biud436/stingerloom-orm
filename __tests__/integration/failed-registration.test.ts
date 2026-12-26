import { defineFailedRegistrationSuite } from "./helpers/failed-registration-suite";
import { getTestDrivers } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];

for (const { label, options } of drivers) {
  defineFailedRegistrationSuite(
    label,
    () => options,
    () => ({ host: "127.0.0.1", port: 1 }),
  );
}
if (drivers.length === 0) {
  it.skip("runs with INTEGRATION_TEST=true", () => undefined);
}
