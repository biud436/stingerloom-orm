import { definePrimaryKeyNoticeSuite } from "./helpers/primary-key-notice-suite";
import { getTestDrivers } from "./helpers/driver-config";

for (const { label, options } of getTestDrivers()) definePrimaryKeyNoticeSuite(label, () => options);
