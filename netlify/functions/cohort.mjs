import { getStore } from "@netlify/blobs";
import { handle } from "../cohort/api.mjs";

/* dylandalal.com/cohort talks to this. All the rules live in ../cohort/api.mjs. */
export default (request) =>
  handle(request, {
    store: getStore({ name: "cohort", consistency: "strong" }),
    env: (name) => Netlify.env.get(name),
  });

export const config = { path: "/api/cohort/*" };
