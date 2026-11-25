// Cloudflare Pages Function: every /api/* request goes to NULL's server code (web/server/pages.js).
// it is bundled into the Function at deploy time and never served as a file, so the core prompt in
// null_core.js stays on the server.
import pages from "../../web/server/pages.js";

export const onRequest = context => pages.handle(context);
