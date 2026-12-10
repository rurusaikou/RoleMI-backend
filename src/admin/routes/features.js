import { getFeatures } from "../services/features.js";
export const featuresRoute = (env, options) => getFeatures(env, options);
