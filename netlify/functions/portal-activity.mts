import type { Config, Context } from "@netlify/functions";
import { handleActivity } from "./_shared/activity.js";

// The signed-in person's activity: skills added and removed, favorites, and their Sets.
export default async (req: Request, _context: Context) => handleActivity(req);

export const config: Config = {
  path: "/api/portal/activity"
};
