import type { Config } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { createCloudObjectStore } from "./_shared/cloud-store.js";
import { sweepCloudStorage } from "./_shared/cloud-storage-sweep.js";
import { backfillSavedSkillDescriptions } from "./_shared/saved-skill-description.js";

// Four times in the daily hour (see scan-queue).
export const config: Config = { schedule: "*/15 9 * * *" };

export default async () => {
  // Saved skills from before descriptions were read from SKILL.md; a few at a time, whether or not the sweep works.
  try {
    console.info("saved skill descriptions", await backfillSavedSkillDescriptions(getPgPool(), createCloudObjectStore(), { deadline: Date.now() + 5_000 }));
  } catch (error) {
    console.error("saved skill descriptions failed; retrying next run", error instanceof Error ? error.message : String(error));
  }
  try {
    const result = await sweepCloudStorage(getPgPool(), createCloudObjectStore());
    console.info("cloud storage sweep", result);
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("cloud storage sweep failed; retrying next run", { error: error instanceof Error ? error.message : String(error) });
    return new Response(null, { status: 500 });
  }
};
