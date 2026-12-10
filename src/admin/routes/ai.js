import { getAiPerformance } from "../services/ai.js";
export const aiRoute = (env, options) => getAiPerformance(env, options);
