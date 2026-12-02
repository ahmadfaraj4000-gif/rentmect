// The homepage contains the canonical navigation and footer. Materialize it in each static
// page so links work in GitHub Pages, local previews and without JavaScript.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
const footer = /<footer class="rental-footer">[\s\S]*?<\/footer>/;
const homepage = readFileSync("index.html", "utf8");
const source = homepage.match(footer)[0];
const header = /(<header class="site-header[^"]*">)[\s\S]*?<\/header>/;
const headerContent = homepage.match(header)[0].slice(homepage.match(header)[1].length);
for (const file of readdirSync(".").filter(name => name.endsWith(".html"))) {
  const html = readFileSync(file, "utf8");
  if (!html.includes('id="mainNav"')) continue;
  if (!footer.test(html)) throw new Error("Missing shared footer in " + file);
  const next = html.replace(footer, () => source).replace(header, (_, opening) => opening + headerContent);
  if (next !== html) writeFileSync(file, next);
}
