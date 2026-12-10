import { getOverview } from "../services/overview.js";
export const overviewRoute = (env, options) => getOverview(env, options);
