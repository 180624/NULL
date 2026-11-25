// what must never appear in a file the web edition serves: provider or model names, key patterns, the local
// helper's port and files, local paths. shared by tests/web.test.js (the built files) and web/check-deploy.js (the live site).
"use strict";
const FORBIDDEN = /groq|gemini|cerebras|openrouter|qwen|llama|gpt-oss|kimi|moonshot|alibaba|openai|deepseek|mistral|ollama|google ai studio|gsk_|AIza|csk-|sk-or-|sb_secret_|service_role|41932|bridge_token\.js|\.env\b|archive_roblox|shortcut-backup/i;
const LOCAL_PATH = /\b[A-Z]:\\\\?[A-Za-z_]{2}/;   // E:\NULL or E:\\NULL. case-sensitive, so "code:\n" isn't a path
// the text files to scan (everything else that ships is an image or icon)
const TEXT = ["index.html", "null_core.client.js", "null_state.js", "null_store.js", "null.webmanifest", "terms.html", "privacy.html", "404.html", "sample_project.json", "_headers", "_routes.json"];

// lines of `text` that leak, as "line: excerpt"
function leaks(text) {
  return text.split("\n").map((l, i) => (FORBIDDEN.test(l) || LOCAL_PATH.test(l)) ? (i + 1) + ": " + l.trim().slice(0, 120) : null).filter(Boolean);
}
module.exports = { FORBIDDEN, LOCAL_PATH, TEXT, leaks };
