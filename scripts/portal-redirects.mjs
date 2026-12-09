const catalogPaths = ["/mcp", "/mcp/health", "/data/crawl4/*", "/data/v2/*", "/catalog-skill-urls.json", "/api/public/skill-readme"];

// app.omgskills.com is retired: every address moves to the same place under omgskills.com/app/.
// Public catalog and MCP addresses keep answering in place (200), so old agent setups that POST there still work.
export const appDomainRedirects = [
  ...catalogPaths.flatMap((route) => {
    const target = `https://omgskills.com${route.replace("*", ":splat")}`;
    return ["https", "http"].map((scheme) =>
      `${scheme}://app.omgskills.com${route}  ${target}  200!`
    );
  }),
  // Public profile and Set pages live at the site root, not inside the app.
  "https://app.omgskills.com/u/*    https://omgskills.com/u/:splat     301!",
  "http://app.omgskills.com/u/*     https://omgskills.com/u/:splat     301!",
  "https://app.omgskills.com/app    https://omgskills.com/app/         301!",
  "http://app.omgskills.com/app     https://omgskills.com/app/         301!",
  "https://app.omgskills.com/app/*  https://omgskills.com/app/:splat  301!",
  "http://app.omgskills.com/app/*   https://omgskills.com/app/:splat  301!",
  "https://app.omgskills.com/*      https://omgskills.com/app/:splat  301!",
  "http://app.omgskills.com/*       https://omgskills.com/app/:splat  301!"
];

// my.omgskills.com is the short address of My skills (the MCP server for the user's own agents). Forced rules run
// before functions here, and a rule whose from and to are the same place is ignored, so each server address on this
// domain is rewritten to its own internal path that the server answers as the short address (the same paths as
// netlify/functions/library-mcp.mts). Anything else moves to omgskills.com.
const shortServer = "/my/short-address";
export const myDomainRewrites = {
  "/": shortServer,
  "/my/mcp": shortServer,
  "/.well-known/oauth-protected-resource": `/.well-known/oauth-protected-resource${shortServer}`,
  "/.well-known/oauth-protected-resource/my/mcp": `/.well-known/oauth-protected-resource${shortServer}`,
  "/.well-known/oauth-authorization-server": `/.well-known/oauth-authorization-server${shortServer}`
};
export const myDomainRedirects = [
  ...Object.entries(myDomainRewrites).map(([from, to]) => `https://my.omgskills.com${from}  ${to}  200!`),
  "http://my.omgskills.com/*   https://my.omgskills.com/:splat  301!",
  "https://my.omgskills.com/*  https://omgskills.com/:splat  301!"
];
