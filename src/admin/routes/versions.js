import { getVersions } from "../services/versions.js";
export const versionsRoute = (env, options) => getVersions(env, options);
