// Run with Playwright and Chrome from the site root. Wallet crops the strip
// horizontally on tall cards, so keep every stamp inside the center 72%.
const fs = require("node:fs");
const { chromium } = require("playwright");
function strip(n) {
  const stamps = [0, 1, 2, 3]
    .map((i) => {
      const done = i < n,
        gift = i === 3;
      const ink = gift ? "#d62330" : "#14734b";
      const shape = done
        ? '<path d="M-9 0l6 6 12-13" stroke="white" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>'
        : gift
          ? '<g transform="translate(0 1)" stroke="#d62330" stroke-width="1.9" stroke-linejoin="round" fill="none"><rect x="-10" y="-3" width="20" height="13" rx="1.7"/><rect x="-12" y="-7" width="24" height="5" rx="1.5" fill="#fff5f4"/><path d="M0 10V-7C-14 -7 -7 -18 0 -7C7 -18 14 -7 0 -7"/></g>'
          : '<text y="6.8" font-family="Helvetica Neue,Arial" font-size="19" font-weight="600" fill="#146743" text-anchor="middle">' +
            (i + 1) +
            "</text>";
      return (
        '<g transform="translate(' +
        (79.5 + 72 * i) +
        ' 61.5)"><circle cy="2" r="23" fill="#13482e" opacity=".07"/><circle r="23" fill="' +
        (done ? ink : gift ? "#fff6f4" : "#fff") +
        '" stroke="' +
        (done || gift ? ink : "#69b796") +
        '" stroke-width="1.65"/>' +
        shape +
        "</g>"
      );
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="375" height="123" viewBox="0 0 375 123">
 <defs><linearGradient id="mint" x2="0.85" y2="1"><stop stop-color="#f3fbf6"/><stop offset="1" stop-color="#d4f2e3"/></linearGradient></defs>
 <rect width="375" height="123" fill="url(#mint)"/>
 <path d="M0 93Q66 60 150 96T375 77V123H0Z" fill="#bae8d1" opacity=".48"/>
 <path d="M-5 118 Q85 74 177 106T390 84V130H-5" fill="#87cfae" opacity=".38"/>
 <path d="M-5 118 Q85 74 177 106T390 84" fill="none" stroke="white" stroke-width="1.4" stroke-dasharray="10 6"/>
 <path d="M80 61.5H296" stroke="#86c6a7" stroke-width="2.2"/>
 ${stamps}</svg>`;
}
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const assets = {};
    const src =
      "data:image/png;base64," +
      fs.readFileSync("assets/logo.png").toString("base64");
    for (const scale of [1, 2, 3]) {
      const page = await browser.newPage({ deviceScaleFactor: scale });
      const suffix = scale === 1 ? "" : "@" + scale + "x";
      async function render(name, markup) {
        await page.setContent('<body style="margin:0">' + markup);
        const png = await page
          .locator("body > :first-child")
          .screenshot({ omitBackground: true });
        assets[name + suffix] = png.toString("base64");
        if (scale === 2 && name.startsWith("step"))
          fs.writeFileSync("rewards/" + name + ".png", png);
      }
      await render(
        "logo",
        '<div style="width:110px;height:42px;background:url(' +
          src +
          ') center/136px auto no-repeat"></div>',
      );
      await render(
        "icon",
        `<svg width="29" height="29" viewBox="0 0 29 29" xmlns="http://www.w3.org/2000/svg">
        <rect width="29" height="29" rx="6" fill="#fff"/>
        <ellipse cx="14.5" cy="25" rx="9" ry="1.8" fill="#a4dbad"/>
        <path d="M14.5 25 Q5 15 5 11A9.5 9.5 0 1 1 24 11 Q24 15 14.5 25" fill="#df1625"/>
        <g stroke="#fff" stroke-linejoin="round" stroke-width="1.5">
        <path d="M9 12L11 8H18L20 12M10 14V16M19 14V16" fill="none"/>
        <rect x="8.5" y="11.5" width="12" height="3" rx="1.5" fill="white"/></g>
        <circle cx="10.5" cy="13" r=".9" fill="#df1625"/><circle cx="18.5" cy="13" r=".9" fill="#df1625"/>
      </svg>`,
      );
      for (let i = 0; i <= 4; i++) await render("step" + i, strip(i));
      await page.close();
    }
    fs.writeFileSync(
      "supabase/functions/rewards/art.json",
      JSON.stringify(assets) + "\n",
    );
  } finally {
    await browser.close();
  }
})();
