function setupMobileNavigation() {
  const header = document.querySelector(".site-header");
  const nav = header?.querySelector("nav");
  const trigger = header?.querySelector(".mobile-menu-btn");
  if (!nav || !trigger) return;

  const source = document.querySelector("[data-mobile-menu-links]");
  if (source) {
    for (const link of source.querySelectorAll("a")) nav.append(link.cloneNode(true));
  }
  nav.querySelector(".nav-cta")?.classList.add("menu-primary");
  nav.setAttribute("aria-label", "Main navigation");
  const currentPage = location.pathname.split("/").pop() || "index.html";
  nav.querySelectorAll("a:not(.nav-cta)").forEach((link) => {
    if (new URL(link.href).pathname.split("/").pop() === currentPage) link.setAttribute("aria-current", "page");
  });

  const dialog = document.createElement("dialog");
  dialog.id = "mobile-navigation";
  dialog.className = "mobile-navigation";
  dialog.setAttribute("aria-label", "Site menu");
  dialog.innerHTML = `<div class="menu-toolbar"><button type="button" class="menu-close" aria-label="Close navigation"></button></div>
    <div class="menu-scroll"><div class="menu-links"></div></div>`;
  const toolbar = dialog.querySelector(".menu-toolbar");
  const close = toolbar.querySelector("button");
  toolbar.prepend(header.querySelector(".logo-wrap").cloneNode(true));
  const socials = document.querySelector(".site-header .rental-social");
  if (socials) dialog.querySelector(".menu-scroll").append(socials.cloneNode(true));
  document.body.append(dialog);
  trigger.setAttribute("aria-controls", dialog.id);
  trigger.setAttribute("aria-haspopup", "dialog");
  new ResizeObserver(() => {
    document.documentElement.style.setProperty("--mobile-header-height", header.offsetHeight + "px");
  }).observe(header);

  let savedScrollY = 0;
  function dismiss() {
    if (!dialog.open) return;
    dialog.close();
    header.append(nav);
    document.documentElement.classList.remove("menu-visible");
    trigger.setAttribute("aria-expanded", "false");
    trigger.focus({ preventScroll: true });
    window.scrollTo({ top: savedScrollY, behavior: "instant" });
  }
  trigger.addEventListener("click", event => {
    dialog.classList.toggle("pointer-open", event.detail > 0);
    savedScrollY = window.scrollY;
    dialog.querySelector(".menu-links").append(nav);
    document.documentElement.classList.add("menu-visible");
    trigger.setAttribute("aria-expanded", "true");
    dialog.showModal();
    close.focus({ preventScroll: true });
  });
  close.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target.closest("a")) dismiss();
  });
  dialog.addEventListener("keydown", (event) => {
    dialog.classList.remove("pointer-open");
    if (event.key !== "Tab") return;
    const items = dialog.querySelectorAll("a[href],button");
    const first = items[0], last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  const mobile = window.matchMedia("(max-width: 760px), (orientation: landscape) and (max-height: 540px) and (pointer: coarse)");
  const callButton = document.querySelector(".floating-call");
  let lastScrollY = Math.max(0, window.scrollY);
  function updateCallVisibility() {
    const y = Math.max(0, window.scrollY);
    if (Math.abs(y - lastScrollY) < 4 && y !== 0) return;
    if (y !== lastScrollY) callButton.hidden = y < lastScrollY;
    lastScrollY = y;
  }
  function positionSocials() {
    dismiss();
    if (callButton) {
      window.removeEventListener("scroll", updateCallVisibility);
      callButton.hidden = false;
      lastScrollY = Math.max(0, window.scrollY);
      if (mobile.matches) window.addEventListener("scroll", updateCallVisibility, { passive: true });
    }
    const reserve = nav.querySelector(".nav-cta");
    if (!socials || !reserve) return;
    if (mobile.matches) trigger.before(socials);
    else reserve.before(socials);
  }
  positionSocials();
  mobile.addEventListener("change", positionSocials);
}

document.addEventListener("DOMContentLoaded", setupMobileNavigation);
