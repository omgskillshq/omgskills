import { getStore } from "@netlify/blobs";
import {
  CATALOG_DOWNLOAD_STORE,
  LARGE_CATALOG_FILE,
  createCatalogDownloadLimiter,
} from "../shared/catalog-download-limit.mjs";

// Caps how many large catalog files one address can download in a day.
export default createCatalogDownloadLimiter({ store: () => getStore(CATALOG_DOWNLOAD_STORE) });

export const config = {
  pattern: LARGE_CATALOG_FILE.source,
  method: "GET",
  // If the limiter itself breaks, serve the file.
  onError: "bypass",
};
