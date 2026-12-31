import { getTestDrivers } from "./helpers/driver-config";
import { defineIntrospectionFidelitySuite } from "./helpers/introspection-fidelity-suite";

for (const { label, options } of getTestDrivers()) defineIntrospectionFidelitySuite(label, () => options);
