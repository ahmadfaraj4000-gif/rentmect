// The homepage contains the canonical footer. Materialize it in each static
// page so links work in GitHub Pages, local previews and without JavaScript.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
const footer = /<footer class="rental-footer">[\s\S]*?<\/footer>/;
const source = readFileSync("index.html", "utf8").match(footer)[0];
for (const file of readdirSync(".").filter(name => name.endsWith(".html"))) {
  const html = readFileSync(file, "utf8");
  if (!html.includes('id="mainNav"')) continue;
  if (!footer.test(html)) throw new Error("Missing shared footer in " + file);
  const next = html.replace(footer, () => source);
  if (next !== html) writeFileSync(file, next);
}
