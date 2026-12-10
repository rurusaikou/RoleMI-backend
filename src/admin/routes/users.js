import { getUsers } from "../services/users.js";
export const usersRoute = (env, options) => getUsers(env, options);
