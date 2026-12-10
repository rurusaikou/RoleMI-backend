import { getFeedback } from "../services/feedback.js";
export const feedbackRoute = (env, options) => getFeedback(env, options);
