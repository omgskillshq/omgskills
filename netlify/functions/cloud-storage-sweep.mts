import type { Config } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { createCloudObjectStore } from "./_shared/cloud-store.js";
import { sweepCloudStorage } from "./_shared/cloud-storage-sweep.js";
import { backfillSavedSkillDescriptions } from "./_shared/saved-skill-description.js";

export const config: Config = { schedule: "0 * * * *" };

export default async () => {
  try {
    const store = createCloudObjectStore();
    const result = await sweepCloudStorage(getPgPool(), store);
    console.info("cloud storage sweep", result);
    // Saved skills from before descriptions were read from SKILL.md; a few at a time, in what's left of the run.
    try {
      console.info("saved skill descriptions", await backfillSavedSkillDescriptions(getPgPool(), store, { deadline: Date.now() + 5_000 }));
    } catch (error) {
      console.error("saved skill descriptions failed; retrying next hour", error instanceof Error ? error.message : String(error));
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("cloud storage sweep failed; retrying next hour", { error: error instanceof Error ? error.message : String(error) });
    return new Response(null, { status: 500 });
  }
};
