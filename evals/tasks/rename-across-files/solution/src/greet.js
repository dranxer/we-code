import { findUserById } from "./users.js";

export const greet = (id) => `Hello ${findUserById(id)?.name ?? "stranger"}`;
