// After a deploy: asks the live scanner, with signed requests, whether its container can reach the
// internet, and whether it runs the scanners the Worker lists. Fails the deploy if either is wrong.
import { signRequest } from "../src/signature.js";

const url = process.env.SCAN_WORKER_URL?.replace(/\/+$/, "");
const key = process.env.SCAN_SIGNING_KEY;
if (!url || !key) throw new Error("SCAN_WORKER_URL and SCAN_SIGNING_KEY are required");

// A deploy that changes the container can take several minutes to swap the old one out, and the
// scanner answers 5xx, 429 (or not at all), or the old one still answers, until then. Keep asking for up to
// 20 minutes (Cloudflare gives the old one 15 to stop); a 401 or other 4xx means a wrong key or URL, so
// fail at once. One deadline covers every check.
const RETRY_MS = 15_000;
const deadline = Date.now() + 20 * 60_000;

async function get(path: string): Promise<unknown> {
  for (;;) {
    const headers = await signRequest(key!, "GET", path, new Uint8Array());
    let response: Response | undefined;
    let problem: string;
    try {
      response = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(60_000) });
      problem = `answered ${response.status}`;
    } catch (error) {
      problem = `did not answer (${error instanceof Error ? error.message : String(error)})`;
    }
    if (response?.ok) return response.json();
    if (response && response.status < 500 && response.status !== 429) throw new Error(`${path} ${problem}`);
    if (Date.now() + RETRY_MS > deadline) throw new Error(`${path} ${problem} for 20 minutes`);
    console.log(`${path} ${problem}; the new container may still be starting. Trying again.`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

type Scanners = { scanner: string; version: string }[];
const names = (list: Scanners | undefined) => (list ?? []).map((s) => `${s.scanner} ${s.version}`).join(", ");

const { scanners } = await get("/scanners") as { scanners: Scanners };
if (!Array.isArray(scanners) || scanners.length === 0) throw new Error("The scanner lists no scanners.");
for (;;) {
  const live = await get("/selftest") as { internet: boolean; scanners?: Scanners };
  if (live.internet !== false) throw new Error("The scanner container can reach the internet; it must not.");
  if (names(live.scanners) === names(scanners)) break;
  // Only the old container can differ: the Worker's list is made from the image deployed with it.
  if (Date.now() + RETRY_MS > deadline) throw new Error(`The container runs ${names(live.scanners) || "an older build"}, not ${names(scanners)}.`);
  console.log("The old container is still answering. Trying again.");
  await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
}
console.log(`No internet in the container. Scanners: ${names(scanners)}`);
