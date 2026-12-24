import type { Config } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { applyAutoUpdates } from "./_shared/set-update-policy.js";

// Moves Sets set to update on their own to their skills' newer versions: library skills as the library changes,
// the owner's saved skills once the background scan finds a new version clean. Runs in the same hour of the day as that scan (scan-queue).
export const config: Config = { schedule: "*/5 9 * * *" };

export default async () => {
  try {
    const result = await applyAutoUpdates(getPgPool());
    if (result.found) console.info("set auto updates", result);
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("set auto updates failed; trying again next run", { error: error instanceof Error ? error.message : String(error) });
    return new Response(null, { status: 500 });
  }
};
