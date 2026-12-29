// Run with Playwright and Chrome from the site root. Wallet crops the strip
// horizontally on tall cards, so keep every stamp inside the center 72%.
const fs = require("node:fs");
const { chromium } = require("playwright");
function strip(n) {
  const stamps = [0, 1, 2, 3]
    .map((i) => {
      const done = i < n,
        gift = i === 3;
      const ink = gift ? "#c30102" : "#207321";
      const shape = done
        ? '<path d="M-9 0l6 6 12-13" stroke="white" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>'
        : gift
          ? '<g transform="translate(0 1)" stroke="#c30102" stroke-width="1.9" stroke-linejoin="round" fill="none"><rect x="-10" y="-3" width="20" height="13" rx="1.7"/><rect x="-12" y="-7" width="24" height="5" rx="1.5" fill="#fff5f4"/><path d="M0 10V-7C-14 -7 -7 -18 0 -7C7 -18 14 -7 0 -7"/></g>'
          : '<text y="6.8" font-family="Helvetica Neue,Arial" font-size="19" font-weight="600" fill="#207321" text-anchor="middle">' +
            (i + 1) +
            "</text>";
      return (
        '<g transform="translate(' +
        (79.5 + 72 * i) +
        ' 88)"><circle cy="2" r="23" fill="#207321" opacity=".07"/><circle r="23" fill="' +
        (done ? ink : gift ? "#fff6f4" : "#fff") +
        '" stroke="' +
        (done || gift ? ink : "#368c2b") +
        '" stroke-width="1.65"/>' +
        shape +
        "</g>"
      );
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="375" height="123" viewBox="0 0 375 123">
 <defs>
  <linearGradient id="paint" x2="0" y2="1"><stop stop-color="#f40201"/><stop offset="1" stop-color="#c30102"/></linearGradient>
  <path id="pine" d="M0 0l-6 12h3l-5 9h7v4h2v-4h7l-5-9h3Z"/>
  <g id="wheel"><circle r="6" fill="#222624"/><circle r="3.6" fill="#fff"/><circle r="2" fill="#7b817d"/></g>
 </defs>
 <rect width="375" height="123" fill="#fff"/>
 <g fill="#207321" opacity=".11">
  <path d="M0 47V34H45V40H87V34H104V25H117V37H133V20H140V16H145V20H151V36H158V29H172V40H180V11H185V7H196V11H201V37H207V24H220V33H229V19H244V35H252V28H261V40H329V33H375V47Z"/>
  <path d="M128 47V38H166V33H180V47M200 47V40H230V31H241V47"/>
 </g>
 <g fill="#368c2b" opacity=".35">
  ${[38,53,112,126,157,224,244,270,285,315,332].map((x,i)=>`<use href="#pine" transform="translate(${x} 47) scale(${[.67,1.15,.86][i%3]}) translate(0 -25)"/>`).join("")}
 </g>
 <path d="M0 51H375" stroke="#207321" stroke-width="8"/>
 <path d="M0 51H375" stroke="#fff" stroke-width="1" stroke-dasharray="11 7"/>
 <g transform="translate(${79.5 + 54 * n} 41)">
  <path d="M-31 1L-30 -7L-23 -9L-13 -15Q-9 -17 2 -16Q7 -16 18 -9L29 -6Q34 -5 34 2L31 3H-28Z" fill="url(#paint)"/>
  <path d="M-22 -8L-12 -14Q-10 -15 -6 -15L-5 -8ZM-4 -15Q3 -16 14 -8H-2Z" fill="#242927"/>
  <path d="M-12 -13L-18 -9H-15L-9 -13M-1 -14L5 -9H9Q4 -13 -1 -14" fill="#fff" opacity=".5"/>
  <path d="M-12 1H14L9 -1H-10" fill="#870403"/>
  <path d="M26 -5L32 -4L33 -2L29 -2Z" fill="white"/>
  <path d="M-31 -6H-26L-27 -4H-31Z" fill="#ffaf88"/>
  <use href="#wheel" x="-20"/><use href="#wheel" x="22"/>
 </g>
 <path d="M80 88H296" stroke="#c0dbb0" stroke-width="2"/>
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
        <ellipse cx="14.5" cy="25" rx="9" ry="1.8" fill="#c0dbb0"/>
        <path d="M14.5 25 Q5 15 5 11A9.5 9.5 0 1 1 24 11 Q24 15 14.5 25" fill="#c30102"/>
        <g stroke="#fff" stroke-linejoin="round" stroke-width="1.5">
        <path d="M9 12L11 8H18L20 12M10 14V16M19 14V16" fill="none"/>
        <rect x="8.5" y="11.5" width="12" height="3" rx="1.5" fill="white"/></g>
        <circle cx="10.5" cy="13" r=".9" fill="#c30102"/><circle cx="18.5" cy="13" r=".9" fill="#c30102"/>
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
