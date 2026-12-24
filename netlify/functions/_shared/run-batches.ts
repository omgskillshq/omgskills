/**
 * Runs a job's batches one after another within a single run, until one reaches the end (no cursor) or `until` passes.
 * `step` saves its own progress, so a run that is cut off or out of time carries on the next day.
 */
export async function runBatches(step: (cursor: string | null) => Promise<string | null>, start: string | null, until: number,
  now: () => number = Date.now): Promise<number> {
  let cursor = start;
  let batches = 0;
  do {
    cursor = await step(cursor);
    batches += 1;
  } while (cursor !== null && now() < until);
  return batches;
}
