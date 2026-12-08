// Public search defaults are calendar days in Connecticut, never elapsed 24h.
(function (root) {
  'use strict';
  const keys = ['pickupDate','returnDate','pickupTime','returnTime','pickupTimeCustomized','returnTimeCustomized','tripHandoff'];
  const handoffKey = 'rentmect:public-trip-handoff:v1';
  function nextDay(value) {
    const [y,m,d] = value.split('-').map(Number);
    return new Date(Date.UTC(y,m-1,d+1,12)).toISOString().slice(0,10);
  }
  function defaults(now = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit' }).formatToParts(now).map(p=>[p.type,p.value]));
    const pickupDate = nextDay(`${parts.year}-${parts.month}-${parts.day}`);
    return { pickupDate,returnDate:nextDay(pickupDate),pickupTime:'9:00 AM',returnTime:'9:00 AM' };
  }
  function cleanUrl(url) { keys.forEach(key=>url.searchParams.delete(key)); return url; }
  function clearLegacyDates() {
    for (const key of ['rentmect_pending_booking','rentMeCtBooking','pendingBooking','rentmect_period']) {
      try { root.localStorage?.removeItem(key); } catch { /* Storage is optional. */ }
    }
  }
  function createHandoff(url) {
    // Only an opaque, one-use navigation token is kept, never visitor input.
    const token = root.crypto.randomUUID();
    try { root.sessionStorage.setItem(handoffKey,JSON.stringify({token,expires:Date.now()+60000})); url.searchParams.set('tripHandoff',token); }
    catch { cleanUrl(url); } // Without storage, use fresh defaults on arrival.
    return url;
  }
  function consumeHandoff(url) {
    let result = null;
    try {
      const saved = JSON.parse(root.sessionStorage.getItem(handoffKey) || 'null');
      root.sessionStorage.removeItem(handoffKey);
      if(saved && saved.expires>=Date.now() && saved.token===url.searchParams.get('tripHandoff')) {
        result=Object.fromEntries(keys.filter(k=>k!=='tripHandoff').map(k=>[k,url.searchParams.get(k)]));
      }
    } catch { /* Fresh defaults when navigation cannot be verified. */ }
    cleanUrl(url);
    root.history.replaceState(root.history.state,'',url);
    clearLegacyDates();
    return result;
  }
  root.RentMePublicTrip = {defaults,nextDay,cleanUrl,clearLegacyDates,createHandoff,consumeHandoff};
})(window);


let selectedVehicleName = "";
let selectedRentalPeriod = "";
let lastRentalTimeNotice = "";
let quickBookingPickupTimeCustomized = false;
let quickBookingReturnTimeCustomized = false;
const RENT_ME_CT_TIME_ZONE = "America/New_York";
const RENTAL_OPENING_MINUTES = 9 * 60;
const RENTAL_LAST_SLOT_MINUTES = 23 * 60 + 30;
const RENTAL_SLOT_MINUTES = 30;

document.addEventListener("DOMContentLoaded", function () {
  document.querySelectorAll(".chatbot-toggle, .chatbot").forEach((element) => element.remove());
  // Booking controls are critical: initialize them before optional promotions,
  // galleries, and remote image enhancements so those features can never leave
  // homepage dates or time options blank.
  populateTimeSelects();
  setMinDates();
  loadBookingDatesIntoForm();
  normalizeRentalDateInputs();
  normalizeRentalTimeInputs({ notify: true });
  setupBookingPageRouting();
  observeBookingPageLinks();
  setupSitePromotion();
  setupVehicleGalleries();
  setupReviewCarousel();
  loadAdminVehicleImages();
  refreshFeaturedRates();
  setupAvailableCars();
  restoreBookingPreview();
  setupContactModal();
  window.syncVehicleAvailability?.();
});

const SITE_PROMOTIONS_API_URL = "https://gqmiktepthaafupwdmcl.supabase.co/rest/v1/site_promotions";
const SITE_PROMOTIONS_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdxbWlrdGVwdGhhYWZ1cHdkbWNsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc1ODgxNzgsImV4cCI6MjA5MzE2NDE3OH0.dDM6SSAwd03FLWcdOc8OemcFmZ7yOxKsuPq3qpmqoWI";
const SITE_VEHICLES_API_URL = SITE_PROMOTIONS_API_URL.replace(/site_promotions$/, "vehicles");
const ACTIVE_BOOKING_PAGE_PATH = "cars-2.html";
const BOOKING_PAGE_PATHS = new Set(["cars.html", "cars-wheelbase.html", ACTIVE_BOOKING_PAGE_PATH]);
const PUBLIC_REQUEST_DEADLINE_MS = 9000;
let bookingPageLinkObserver = null;

window.getActiveBookingPage = () => ACTIVE_BOOKING_PAGE_PATH;
window.resolveBookingPageUrl = resolveBookingPageUrl;

function setupBookingPageRouting() {
  applyBookingPageRouting();
}

function observeBookingPageLinks() {
  if (bookingPageLinkObserver || !document.body) return;
  bookingPageLinkObserver = new MutationObserver((records) => {
    records.forEach((record) => {
      record.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) applyBookingPageRouting(node);
      });
    });
  });
  bookingPageLinkObserver.observe(document.body, { childList: true, subtree: true });
}

function applyBookingPageRouting(root = document) {
  document.body?.setAttribute("data-booking-provider", "supabase");
  const previewLink = document.getElementById("bookingPreviewLink");
  if (previewLink) {
    previewLink.hidden = true;
    previewLink.setAttribute("aria-hidden", "true");
  }

  const anchors = [];
  if (root.matches?.("a[href]")) anchors.push(root);
  root.querySelectorAll?.("a[href]").forEach((anchor) => anchors.push(anchor));
  anchors.forEach((anchor) => {
    if (anchor.id === "bookingPreviewLink") return;
    const resolved = resolveBookingPageUrl(anchor.getAttribute("href"));
    if (resolved && resolved !== anchor.getAttribute("href")) anchor.setAttribute("href", resolved);
  });
}

function getCurrentBookingSelection() {
  const currentParams = new URLSearchParams(window.location.search);
  const valueFrom = (...ids) => ids
    .map((id) => document.getElementById(id)?.value)
    .find((value) => String(value || "").trim()) || "";
  const hasHomepageWidget = Boolean(document.querySelector("[data-booking-widget]"));
  const pickupDate = valueFrom("pickupDate", "cars2PickupDate") || currentParams.get("pickupDate") || "";
  const returnDate = valueFrom("returnDate", "cars2ReturnDate") || currentParams.get("returnDate") || "";
  const pickupTime = valueFrom("pickupTime", "cars2PickupTime") || currentParams.get("pickupTime") || "";
  const returnTime = valueFrom("returnTime", "cars2ReturnTime") || currentParams.get("returnTime") || "";

  if (!pickupDate || !returnDate || !pickupTime || !returnTime) return null;

  const pickupTimeCustomized = hasHomepageWidget
    ? quickBookingPickupTimeCustomized
    : currentParams.get("pickupTimeCustomized") === "1" || currentParams.get("pickupTimeCustomized") === "true";
  const returnTimeCustomized = hasHomepageWidget
    ? quickBookingReturnTimeCustomized
    : currentParams.get("returnTimeCustomized") === "1" || currentParams.get("returnTimeCustomized") === "true";

  return {
    pickupDate,
    returnDate,
    pickupTime,
    pickupTimeCustomized: pickupTimeCustomized ? "1" : "0",
    returnTime,
    returnTimeCustomized: returnTimeCustomized ? "1" : "0",
  };
}

function resolveBookingPageUrl(value) {
  const href = String(value || "").trim();
  if (!href) return href;
  try {
    const url = new URL(href, window.location.href);
    const currentPage = url.pathname.split("/").pop()?.toLowerCase();
    if (!BOOKING_PAGE_PATHS.has(currentPage)) return href;
    url.pathname = url.pathname.replace(/[^/]+$/, ACTIVE_BOOKING_PAGE_PATH);
    const selection = getCurrentBookingSelection();
    if (selection) {
      Object.entries(selection).forEach(([key, value]) => url.searchParams.set(key, value));
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return url.toString();
    if (href.startsWith("/")) return `${url.pathname}${url.search}${url.hash}`;
    return `${ACTIVE_BOOKING_PAGE_PATH}${url.search}${url.hash}`;
  } catch {
    return href;
  }
}

const VEHICLE_GALLERY_JPG_IMAGES = new Set([
  "001-2", "002-1", "002-2", "100-3", "148-1", "157-2",
  "191-1", "191-2", "210-1", "210-2", "225-2", "321-1",
  "451-2", "474-1", "649-2", "656-1", "656-2", "656-3",
]);
const DEFAULT_SITE_PROMOTION = {
  id: "weekend071726",
  updated_at: "2026-07-19T00:00:00-04:00",
  coupon_code: "WEEKEND071726",
  badge_text: "15% OFF",
  offer_value: "15%",
  offer_suffix: "off",
  popup_kicker: "Weekend Special",
  popup_title: "Your weekend ride just got better.",
  popup_body: "Book before midnight Monday and use this discount code at checkout.",
  banner_title: "Weekend special ends Monday at midnight",
  banner_body: "Use code",
  cta_label: "Choose Your Car",
  cta_url: "cars-2.html",
  fine_print: "Ends at 12:00 AM Tuesday, July 21, 2026 (Eastern)—the end of Monday night. Terms may apply.",
  starts_at: "2026-07-17T00:00:00-04:00",
  ends_at: "2026-07-21T00:00:00-04:00",
  popup_enabled: true,
  banner_enabled: true,
  popup_pages: ["index.html"],
  banner_pages: ["cars-2.html"],
  active: true,
};
let activeSitePromotion = null;
let activeSitePromotionEnd = null;
let weekendPromoTimer = null;
let weekendPromoBannerObserver = null;
let weekendPromoBannerResizeHandler = null;

async function setupSitePromotion() {
  const currentPage = getCurrentPromotionPage();
  const result = await fetchSitePromotions();
  const candidates = result.ok ? result.promotions : [DEFAULT_SITE_PROMOTION];
  const now = Date.now();
  const promotion = candidates.find((candidate) => promotionTargetsPage(candidate, currentPage, now));

  if (!promotion) {
    removePromotionSurfaces();
    return;
  }

  activeSitePromotion = promotion;
  activeSitePromotionEnd = new Date(promotion.ends_at);
  renderPromotionSurfaces(promotion, currentPage);

  const promoModal = document.getElementById("weekendPromoModal");
  const countdowns = [...document.querySelectorAll("[data-promo-countdown]")];
  const promoSurfaces = [...document.querySelectorAll("[data-promo-surface]")];
  const promotionIsActive = Date.now() < activeSitePromotionEnd.getTime();

  if (!promotionIsActive) {
    promoSurfaces.forEach((surface) => surface.hidden = true);
    if (promoModal) promoModal.remove();
    return;
  }

  if (countdowns.length) {
    updateWeekendPromoCountdown();
    weekendPromoTimer = window.setInterval(updateWeekendPromoCountdown, 1000);
  }

  setupWeekendPromoBannerLayout();

  document.querySelectorAll("[data-promo-copy]").forEach((button) => {
    button.addEventListener("click", () => copyWeekendPromoCode(button));
  });

  if (!promoModal || hasSeenSitePromotion(promotion)) return;

  markSitePromotionSeen(promotion);
  window.setTimeout(() => openWeekendPromoModal(), 350);

  promoModal.querySelectorAll("[data-promo-close]").forEach((trigger) => {
    trigger.addEventListener("click", closeWeekendPromoModal);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && promoModal.classList.contains("open")) {
      closeWeekendPromoModal();
    }
  });
}

async function fetchSitePromotions() {
  try {
    const query = new URLSearchParams({
      select: "*",
      active: "eq.true",
      order: "updated_at.desc",
    });
    const response = await fetchWithDeadline(`${SITE_PROMOTIONS_API_URL}?${query}`, {
      cache: "no-store",
      headers: {
        apikey: SITE_PROMOTIONS_ANON_KEY,
        Authorization: `Bearer ${SITE_PROMOTIONS_ANON_KEY}`,
      },
    });
    if (!response.ok) throw new Error(`Promotion request failed (${response.status})`);
    const promotions = await response.json();
    return { ok: true, promotions: Array.isArray(promotions) ? promotions : [] };
  } catch (error) {
    console.warn("Using the built-in promotion because Promotion Manager is unavailable.", error);
    return { ok: false, promotions: [] };
  }
}

function showVehicleSkeletons(grid, count) {
  grid.setAttribute("aria-busy", "true");
  if (grid.firstElementChild?.classList.contains("vehicle-skeleton")) return;
  const card = `<div class="vehicle-skeleton" aria-hidden="true">
    <div class="skeleton-photo"></div>
    <div class="skeleton-body">
      <div class="skeleton-title"></div><div class="skeleton-detail"></div>
      <div class="skeleton-price"></div><div class="skeleton-button"></div>
    </div>
  </div>`;
  grid.innerHTML = card.repeat(count);
}

function setupAvailableCars() {
  const section = document.getElementById("available-cars");
  if (!section) return;
  const grid = section.querySelector("[data-featured-grid]");
  const tripLabel = section.querySelector("[data-featured-trip]");
  const status = section.querySelector("[data-featured-status]");
  const more = section.querySelector("[data-featured-more]");
  const template = section.querySelector("template");
  const headers = { apikey: SITE_PROMOTIONS_ANON_KEY, Authorization: `Bearer ${SITE_PROMOTIONS_ANON_KEY}` };
  let currentKey;
  let controller;
  let timer;

  function showState(message, label, href, loading = false) {
    if (loading) showVehicleSkeletons(grid, 4);
    else {
      if (message) grid.replaceChildren();
      grid.setAttribute("aria-busy", "false");
    }
    status.textContent = message;
    status.hidden = !message;
    more.textContent = label;
    more.setAttribute("href", href);
  }

  function buildCard(vehicle, days) {
    const card = template.content.firstElementChild.cloneNode(true);
    const name = vehicle.name.replace(/\s*#[\w]+\s*$/, "") || vehicle.name;
    card.querySelector("h3").textContent = name;
    const type = vehicle.vehicle_type || vehicle.brand || "";
    card.querySelector("[data-featured-type]").textContent = type.toLowerCase() === "suv" ? "SUV" : type.charAt(0).toUpperCase() + type.slice(1);
    const photo = card.querySelector("img");
    if (vehicle.image_urls?.[0]) photo.src = vehicle.image_urls[0];
    else photo.remove();
    const price = Number(vehicle.daily_rate) * days;
    card.querySelector(".featured-rental-price").textContent = price.toLocaleString("en-US", { style: "currency", currency: "USD" });
    card.querySelector(".featured-rate span").textContent = `/ ${days} ${days === 1 ? "day" : "days"}`;
    const link = card.querySelector("a");
    link.href = `${ACTIVE_BOOKING_PAGE_PATH}?vehicle=${encodeURIComponent(vehicle.id)}`;
    link.setAttribute("aria-label", `View and book ${vehicle.name}`);
    return card;
  }

  async function refresh(trip, signal) {
    const period = { p_pickup_date: trip.pickupDate, p_pickup_time: trip.pickupTime,
      p_return_date: trip.returnDate, p_return_time: trip.returnTime };
    async function getJson(url, options = {}) {
      const response = await fetchWithDeadline(url, { headers, signal, ...options });
      if (!response.ok) throw new Error("Fleet request failed");
      return response.json();
    }
    const rpc = (name, params) => getJson(SITE_VEHICLES_API_URL.replace(/vehicles$/, "rpc/" + name), {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(params),
    });
    const query = new URLSearchParams({ select: "id,name,brand,model,vehicle_type,daily_rate,image_urls",
      published: "eq.true", id: "neq.00000000-0000-4000-8000-000000000015", order: "daily_rate.asc.nullslast,name.asc" });
    try {
      const [vehicles, calendar, quote] = await Promise.all([
        getJson(`${SITE_VEHICLES_API_URL}?${query}`),
        rpc("get_admin_calendar_fleet_availability", period), rpc("get_booking_quote", { ...period, p_vehicle_id: null }),
      ]);
      if (signal.aborted) return;
      if (!quote?.valid) {
        showState(quote?.error || "Choose a valid rental period.", "Change dates", "#pickupDate");
        return;
      }
      const available = new Map(calendar.map(row => [row.vehicle_id, row.available]));
      if (vehicles.some(v => typeof available.get(v.id) !== "boolean") || !(quote.billable_days > 0)) throw new Error("Incomplete fleet response");
      const pool = vehicles.filter(v => available.get(v.id) && v.daily_rate != null);
      const chosen = [];
      const models = new Set();
      const types = new Set();
      for (const variety of ["type", "model", "any"]) {
        for (const vehicle of pool) {
          const model = vehicle.name.replace(/\s*#\w+\s*$/, "").toLowerCase().trim();
          const type = (vehicle.vehicle_type || "").toLowerCase().trim();
          if (chosen.includes(vehicle) || (variety !== "any" && models.has(model)) || (variety === "type" && types.has(type))) continue;
          chosen.push(vehicle);
          models.add(model);
          types.add(type);
          if (chosen.length === 4) break;
        }
        if (chosen.length === 4) break;
      }
      grid.replaceChildren(...chosen.map(v => buildCard(v, quote.billable_days)));
      if (chosen.length) showState("", "View All Rentals", ACTIVE_BOOKING_PAGE_PATH + "?available=1");
      else showState("No cars are available for these dates.", "Change dates", "#pickupDate");
    } catch {
      if (!signal.aborted) showState("We couldn’t check live availability.", "Browse fleet", ACTIVE_BOOKING_PAGE_PATH);
    }
  }

  window.syncVehicleAvailability = () => {
    const trip = getCurrentBookingSelection();
    const key = JSON.stringify(trip);
    if (key === currentKey) return;
    currentKey = key;
    controller?.abort();
    clearTimeout(timer);
    grid.replaceChildren();
    tripLabel.replaceChildren();
    if (trip) {
      const dates = new Intl.DateTimeFormat("en-US", {
        month: "short", day: "numeric",
        year: trip.pickupDate.slice(0, 4) === trip.returnDate.slice(0, 4) ? undefined : "numeric",
      });
      const pickup = new Date(trip.pickupDate + "T12:00");
      const dropoff = new Date(trip.returnDate + "T12:00");
      const range = pickup <= dropoff ? dates.formatRange(pickup, dropoff) : dates.format(pickup) + " – " + dates.format(dropoff);
      const time = value => value.replace(":00 ", " ");
      tripLabel.textContent = trip.pickupTime === trip.returnTime
        ? `${range} · ${time(trip.pickupTime)} pickup and return`
        : `${range} · ${time(trip.pickupTime)} pickup · ${time(trip.returnTime)} return`;
    }
    if (!trip) return showState("Choose pickup and return dates.", "Change dates", "#pickupDate");
    controller = new AbortController();
    showState("Checking availability…", "View All Rentals", ACTIVE_BOOKING_PAGE_PATH, true);
    timer = setTimeout(() => refresh(trip, controller.signal), 180);
  };

  function prepareLink(event) {
    const link = event.target.closest("a");
    if (!link) return;
    if (link.hash === "#pickupDate") {
      event.preventDefault();
      const picker = document.querySelector('[data-booking-date-button="pickup"]');
      picker.focus();
      picker.click();
      return;
    }
    const target = new URL(link.href);
    const selection = getCurrentBookingSelection();
    if (!selection) return;
    for (const [key, value] of Object.entries(selection)) target.searchParams.set(key, value);
    link.href = window.RentMePublicTrip.createHandoff(target).href;
  }
  section.addEventListener("click", prepareLink);
  section.addEventListener("auxclick", prepareLink);
}

async function refreshFeaturedRates() {
  const cards = document.querySelectorAll(".featured-price-card[data-vehicle-id]");
  if (!cards.length) return;
  const ids = Array.from(cards, card => card.dataset.vehicleId);
  const query = new URLSearchParams({ select: "id,daily_rate", id: "in.(" + ids.join(",") + ")", published: "eq.true" });
  try {
    const response = await fetchWithDeadline(SITE_VEHICLES_API_URL + "?" + query, {
      headers: { apikey: SITE_PROMOTIONS_ANON_KEY, Authorization: "Bearer " + SITE_PROMOTIONS_ANON_KEY },
    });
    if (!response.ok) return;
    const rates = new Map((await response.json()).map(vehicle => [vehicle.id, vehicle.daily_rate]));
    const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 0 });
    for (const card of cards) {
      const rate = rates.get(card.dataset.vehicleId);
      const price = card.querySelector(".featured-rental-price");
      if (!price) continue;
      if (Number.isFinite(rate) && rate > 0) price.textContent = currency.format(3 * rate);
      else price.parentElement.textContent = "Rate unavailable";
    }
  } catch {
    // Keep the published three-day prices when the fleet service is offline.
  }
}

async function loadAdminVehicleImages() {
  const vehicleCards = [...document.querySelectorAll(".car-item[data-vehicle-id]")];
  if (!vehicleCards.length) return;

  try {
    const query = new URLSearchParams({ select: "id,image_urls,published" });
    const response = await fetchWithDeadline(`${SITE_VEHICLES_API_URL}?${query}`, {
      headers: {
        apikey: SITE_PROMOTIONS_ANON_KEY,
        Authorization: `Bearer ${SITE_PROMOTIONS_ANON_KEY}`,
      },
    });
    if (!response.ok) throw new Error(`Vehicle image request failed (${response.status})`);

    const vehicles = await response.json();
    const imageByVehicleId = new Map(
      (Array.isArray(vehicles) ? vehicles : [])
        .filter((vehicle) => vehicle?.id && Array.isArray(vehicle.image_urls) && vehicle.image_urls[0])
        .map((vehicle) => [vehicle.id, vehicle.image_urls[0]])
    );
    const publicationByVehicleId = new Map(
      (Array.isArray(vehicles) ? vehicles : [])
        .filter((vehicle) => vehicle?.id)
        .map((vehicle) => [vehicle.id, vehicle.published !== false])
    );

    vehicleCards.forEach((card) => {
      if (publicationByVehicleId.get(card.dataset.vehicleId) === false) {
        card.hidden = true;
        card.setAttribute("aria-hidden", "true");
        return;
      }

      card.hidden = false;
      card.removeAttribute("aria-hidden");
      const customImageUrl = imageByVehicleId.get(card.dataset.vehicleId);
      const image = card.querySelector(".vehicle-image img");
      if (!customImageUrl || !image || image.src === customImageUrl) return;

      const gallery = card.vehicleGallery;
      if (gallery) {
        gallery.images[0] = customImageUrl;
        if (gallery.index === 0) gallery.show(0);
        return;
      }

      image.src = customImageUrl;
    });
  } catch (error) {
    console.warn("Using built-in optimized vehicle pictures because admin pictures are unavailable.", error);
  }
}

async function fetchWithDeadline(url, options = {}, deadlineMs = PUBLIC_REQUEST_DEADLINE_MS) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(new DOMException("Request deadline exceeded", "TimeoutError")), deadlineMs);
  const suppliedSignal = options.signal;
  const abortFromCaller = () => controller.abort(suppliedSignal?.reason);
  suppliedSignal?.addEventListener("abort", abortFromCaller, { once: true });
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && !suppliedSignal?.aborted) {
      throw new Error("Public data request timed out.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
    suppliedSignal?.removeEventListener("abort", abortFromCaller);
  }
}

function getFleetGalleryImages(fleetNumber) {
  const highResolutionImages = window.RENTMECT_FLEET_GALLERY_IMAGES?.[fleetNumber];
  if (Array.isArray(highResolutionImages) && highResolutionImages.length >= 4) {
    return highResolutionImages.slice(0, 4);
  }
  return Array.from({ length: 4 }, (_, index) => {
    const imageKey = `${fleetNumber}-${index + 1}`;
    const extension = VEHICLE_GALLERY_JPG_IMAGES.has(imageKey) ? "jpg" : "webp";
    return `assets/fleet-2/${imageKey}.${extension}`;
  });
}

function setupVehicleGalleries() {
  document.querySelectorAll(".car-item").forEach((card) => {
    const imageContainer = card.querySelector(".vehicle-image");
    const image = imageContainer?.querySelector("img");
    const vehicleName = card.querySelector("h3")?.textContent.trim() || "Vehicle";
    const fleetNumber = vehicleName.match(/#([a-z0-9]+)/i)?.[1]?.toUpperCase();
    if (!imageContainer || !image || !fleetNumber) return;

    const images = [image.currentSrc || image.src, ...getFleetGalleryImages(fleetNumber)];
    const originalAlt = image.alt;
    const counter = document.createElement("span");
    const previousButton = document.createElement("button");
    const nextButton = document.createElement("button");

    counter.className = "vehicle-gallery-counter";
    counter.setAttribute("aria-live", "polite");
    previousButton.className = "vehicle-gallery-arrow vehicle-gallery-previous";
    nextButton.className = "vehicle-gallery-arrow vehicle-gallery-next";
    previousButton.type = "button";
    nextButton.type = "button";
    previousButton.setAttribute("aria-label", `Show previous photo of ${vehicleName}`);
    nextButton.setAttribute("aria-label", `Show next photo of ${vehicleName}`);
    previousButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M15 18 9 12l6-6" /></svg>';
    nextButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 18 6-6-6-6" /></svg>';

    const gallery = {
      images,
      index: 0,
      show(index) {
        this.index = (index + this.images.length) % this.images.length;
        image.src = this.images[this.index];
        image.alt = `${originalAlt} — photo ${this.index + 1} of ${this.images.length}`;
        counter.textContent = `${this.index + 1} / ${this.images.length}`;
      },
    };

    previousButton.addEventListener("click", () => gallery.show(gallery.index - 1));
    nextButton.addEventListener("click", () => gallery.show(gallery.index + 1));
    imageContainer.append(previousButton, nextButton, counter);
    card.vehicleGallery = gallery;
    gallery.show(0);
  });
}

function getCurrentPromotionPage() {
  const fileName = window.location.pathname.split("/").pop();
  return fileName || "index.html";
}

function promotionTargetsPage(promotion, page, now = Date.now()) {
  if (!promotion?.active) return false;
  const startsAt = promotion.starts_at ? new Date(promotion.starts_at).getTime() : Number.NEGATIVE_INFINITY;
  const endsAt = new Date(promotion.ends_at).getTime();
  if (!Number.isFinite(endsAt) || now < startsAt || now >= endsAt) return false;
  const popupMatches = promotion.popup_enabled && promotion.popup_pages?.includes(page);
  const bannerMatches = promotion.banner_enabled && promotion.banner_pages?.includes(page);
  return Boolean(popupMatches || bannerMatches);
}

function renderPromotionSurfaces(promotion, page) {
  const showPopup = Boolean(promotion.popup_enabled && promotion.popup_pages?.includes(page));
  const showBanner = Boolean(promotion.banner_enabled && promotion.banner_pages?.includes(page));
  const existingPopup = document.getElementById("weekendPromoModal");
  const existingBanner = document.querySelector(".promo-banner");

  if (showPopup) hydratePromotionPopup(existingPopup || createPromotionPopup(), promotion);
  else existingPopup?.remove();

  if (showBanner) hydratePromotionBanner(existingBanner || createPromotionBanner(), promotion);
  else if (existingBanner) existingBanner.hidden = true;
}

function createPromotionPopup() {
  const modal = document.createElement("div");
  modal.className = "promo-modal";
  modal.id = "weekendPromoModal";
  modal.setAttribute("aria-hidden", "true");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "weekendPromoTitle");
  modal.innerHTML = `
    <div class="promo-modal-backdrop" data-promo-close></div>
    <div class="promo-modal-panel">
      <button class="promo-modal-close" type="button" data-promo-close aria-label="Close promotion">×</button>
      <p class="promo-discount"><strong data-promo-offer></strong> <span data-promo-offer-suffix></span></p>
      <h2 id="weekendPromoTitle" data-promo-popup-title></h2>
      <p class="promo-copy" data-promo-popup-body></p>
      <button class="promo-code" type="button" data-promo-copy>
        <span>Discount code</span>
        <strong data-promo-code></strong>
        <small data-promo-copy-label>Tap to copy</small>
      </button>
      <div class="promo-countdown-wrap">
        <p>Offer ends in</p>
        <div class="promo-countdown" data-promo-countdown aria-label="Time remaining in promotion"></div>
      </div>
      <a class="promo-cta" data-promo-cta><span data-promo-cta-label></span></a>
      <p class="promo-fine-print" data-promo-fine-print></p>
    </div>`;
  document.body.appendChild(modal);
  return modal;
}

function createPromotionBanner() {
  const banner = document.createElement("aside");
  banner.className = "promo-banner";
  banner.dataset.promoSurface = "banner";
  banner.setAttribute("aria-label", "Current promotion");
  banner.innerHTML = `
    <div class="promo-banner-main">
      <span class="promo-banner-badge" data-promo-badge></span>
      <div><strong data-promo-banner-title></strong><span data-promo-banner-body></span></div>
      <button class="promo-banner-code" type="button" data-promo-copy>
        <span data-promo-code></span>
        <small data-promo-copy-label>Copy</small>
      </button>
    </div>
    <div class="promo-banner-timer">
      <span>Time left</span>
      <div class="promo-countdown promo-countdown-compact" data-promo-countdown aria-label="Time remaining in promotion"></div>
    </div>`;
  const header = document.querySelector("header");
  if (header) header.insertAdjacentElement("afterend", banner);
  else document.body.prepend(banner);
  return banner;
}

function hydratePromotionPopup(modal, promotion) {
  setPromotionText(modal, "[data-promo-offer]", promotion.offer_value);
  setPromotionText(modal, "[data-promo-offer-suffix]", promotion.offer_suffix);
  setPromotionText(modal, "[data-promo-popup-title]", promotion.popup_title);
  setPromotionText(modal, "[data-promo-popup-body]", promotion.popup_body);
  setPromotionText(modal, "[data-promo-code]", promotion.coupon_code);
  setPromotionText(modal, "[data-promo-cta-label]", promotion.cta_label);
  setPromotionText(modal, "[data-promo-fine-print]", promotion.fine_print || formatPromotionEnd(promotion.ends_at));
  const copyButton = modal.querySelector("[data-promo-copy]");
  copyButton.dataset.promoCopy = promotion.coupon_code;
  copyButton.setAttribute("aria-label", `Copy discount code ${promotion.coupon_code}`);
  const cta = modal.querySelector("[data-promo-cta]");
  const destination = new URL(resolveBookingPageUrl(safePromotionUrl(promotion.cta_url)), window.location.href);
  if (promotion.coupon_code) destination.searchParams.set("promo", promotion.coupon_code);
  cta.href = destination.toString();
}

function hydratePromotionBanner(banner, promotion) {
  banner.hidden = false;
  setPromotionText(banner, "[data-promo-badge]", promotion.badge_text);
  setPromotionText(banner, "[data-promo-banner-title]", promotion.banner_title);
  setPromotionText(banner, "[data-promo-banner-body]", promotion.banner_body);
  setPromotionText(banner, "[data-promo-code]", promotion.coupon_code);
  const copyButton = banner.querySelector("[data-promo-copy]");
  copyButton.dataset.promoCopy = promotion.coupon_code;
  copyButton.setAttribute("aria-label", `Copy discount code ${promotion.coupon_code}`);
}

function setPromotionText(container, selector, value) {
  const element = container.querySelector(selector);
  if (element) element.textContent = value || "";
}

function safePromotionUrl(value) {
  const url = String(value || "cars-2.html").trim();
  return /^(?:https?:\/\/|\/|\.\/|\.\.\/|[a-z0-9][a-z0-9._/-]*\.html(?:[?#].*)?$)/i.test(url) ? url : "cars-2.html";
}

function formatPromotionEnd(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Terms may apply.";
  return `Ends ${new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "America/New_York" }).format(date)} Eastern. Terms may apply.`;
}

function promotionSeenKey(promotion) {
  const version = String(promotion.updated_at || promotion.ends_at || "").replace(/[^a-z0-9]/gi, "");
  return `rentmect_promotion_${promotion.id || promotion.coupon_code}_${version}_seen`;
}

function hasSeenSitePromotion(promotion) {
  if (!window.rentmectConsent?.allows("functional")) return false;
  try {
    return localStorage.getItem(promotionSeenKey(promotion)) === "true";
  } catch {
    return false;
  }
}

function markSitePromotionSeen(promotion) {
  if (!window.rentmectConsent?.allows("functional")) return;
  try {
    localStorage.setItem(promotionSeenKey(promotion), "true");
  } catch {
    // The promotion still works when storage is unavailable.
  }
}

function openWeekendPromoModal() {
  const modal = document.getElementById("weekendPromoModal");
  if (!modal || !activeSitePromotionEnd || Date.now() >= activeSitePromotionEnd.getTime()) return;

  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
  document.body.classList.add("promo-modal-open");
  modal.querySelector(".promo-modal-close")?.focus();
}

function closeWeekendPromoModal() {
  const modal = document.getElementById("weekendPromoModal");
  if (!modal) return;

  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("promo-modal-open");
}

function updateWeekendPromoCountdown() {
  const remaining = activeSitePromotionEnd?.getTime() - Date.now();

  if (!Number.isFinite(remaining) || remaining <= 0) {
    window.clearInterval(weekendPromoTimer);
    removePromotionSurfaces();
    return;
  }

  const totalSeconds = Math.floor(remaining / 1000);
  const values = [
    [Math.floor(totalSeconds / 86400), "Days"],
    [Math.floor((totalSeconds % 86400) / 3600), "Hrs"],
    [Math.floor((totalSeconds % 3600) / 60), "Min"],
    [totalSeconds % 60, "Sec"]
  ];

  document.querySelectorAll("[data-promo-countdown]").forEach((countdown) => {
    countdown.innerHTML = values.map(([value, label]) => `
      <span class="promo-time-unit"><strong>${String(value).padStart(2, "0")}</strong><small>${label}</small></span>
    `).join("");
  });
}

function removePromotionSurfaces() {
  document.querySelectorAll("[data-promo-surface]").forEach((surface) => surface.hidden = true);
  teardownWeekendPromoBannerLayout();
  closeWeekendPromoModal();
  document.getElementById("weekendPromoModal")?.remove();
}

function setupWeekendPromoBannerLayout() {
  const banner = document.querySelector(".promo-banner:not([hidden])");
  if (!banner) return;

  const header = banner.previousElementSibling?.closest(".site-header");
  const syncBannerHeight = () => {
    if (header) document.body.style.setProperty("--promo-header-height", `${header.getBoundingClientRect().height}px`);
    document.body.style.setProperty("--promo-banner-height", `${Math.ceil(banner.getBoundingClientRect().height)}px`);
  };

  document.body.classList.add("promo-banner-active");
  syncBannerHeight();

  if ("ResizeObserver" in window) {
    weekendPromoBannerObserver = new ResizeObserver(syncBannerHeight);
    weekendPromoBannerObserver.observe(banner);
    if (header) weekendPromoBannerObserver.observe(header, { box: "border-box" });
  } else {
    weekendPromoBannerResizeHandler = syncBannerHeight;
    window.addEventListener("resize", weekendPromoBannerResizeHandler);
  }
}

function teardownWeekendPromoBannerLayout() {
  weekendPromoBannerObserver?.disconnect();
  weekendPromoBannerObserver = null;
  if (weekendPromoBannerResizeHandler) {
    window.removeEventListener("resize", weekendPromoBannerResizeHandler);
    weekendPromoBannerResizeHandler = null;
  }
  document.body.classList.remove("promo-banner-active");
  document.body.style.removeProperty("--promo-banner-height");
  document.body.style.removeProperty("--promo-header-height");
}

async function copyWeekendPromoCode(button) {
  const code = button.dataset.promoCopy || activeSitePromotion?.coupon_code || "";
  const label = button.querySelector("[data-promo-copy-label]");

  try {
    await navigator.clipboard.writeText(code);
    if (label) label.textContent = "Copied!";
  } catch {
    if (label) label.textContent = code;
  }

  window.setTimeout(() => {
    if (label) label.textContent = button.classList.contains("promo-banner-code") ? "Copy" : "Tap to copy";
  }, 1800);
}

function setupContactModal() {
  if (!document.getElementById("contactModal")) {
    const modal = document.createElement("div");
    modal.className = "contact-modal";
    modal.id = "contactModal";
    modal.setAttribute("aria-hidden", "true");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "contactModalTitle");
    modal.innerHTML = `
      <div class="contact-modal-backdrop" data-contact-close></div>
      <div class="contact-modal-panel">
        <button class="contact-modal-close" type="button" data-contact-close aria-label="Close contact popup">×</button>
        <h2 id="contactModalTitle">Call Rent Me CT</h2>
        <div class="contact-number-list">
          <div class="contact-number-row">
            <div>
              <span>Office Cell</span>
              <strong>959-261-0721</strong>
            </div>
            <a class="btn-primary" href="tel:+19592610721">Call Office</a>
          </div>
          <div class="contact-number-row">
            <div>
              <span>Services Cell</span>
              <strong>860-558-6031</strong>
            </div>
            <a class="btn-primary" href="tel:+18605586031">Call Services</a>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  }

  document.querySelectorAll('.site-footer a[href^="tel:"], a[data-contact-modal]').forEach((link) => {
    link.setAttribute("data-contact-modal", "");
  });

  document.addEventListener("click", function (event) {
    const closeTrigger = event.target.closest("[data-contact-close]");
    if (closeTrigger) {
      closeContactModal();
      return;
    }

    const contactLink = event.target.closest("a[data-contact-modal]");
    if (!contactLink) return;

    event.preventDefault();
    openContactModal();
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closeContactModal();
  });
}

function openContactModal() {
  const modal = document.getElementById("contactModal");
  if (!modal) return;
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
}

function closeContactModal() {
  const modal = document.getElementById("contactModal");
  if (!modal) return;
  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
}

function setupReviewCarousel() {
  const carousel = document.querySelector("[data-review-carousel]");
  if (!carousel) return;

  const slides = [...carousel.querySelectorAll("[data-review-slide]")];
  const dots = [...carousel.querySelectorAll("[data-review-dot]")];
  const toggle = carousel.querySelector("[data-review-toggle]");
  if (slides.length < 2) return;

  let activeIndex = 0;
  let intervalId = 0;
  let paused = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const showReview = (nextIndex) => {
    activeIndex = (nextIndex + slides.length) % slides.length;
    slides.forEach((slide, index) => {
      const active = index === activeIndex;
      slide.classList.toggle("active", active);
      slide.setAttribute("aria-hidden", String(!active));
    });
    dots.forEach((dot, index) => {
      const active = index === activeIndex;
      dot.classList.toggle("active", active);
      if (active) dot.setAttribute("aria-current", "true");
      else dot.removeAttribute("aria-current");
    });
  };

  const stopCarousel = () => {
    window.clearInterval(intervalId);
    intervalId = 0;
  };

  const startCarousel = () => {
    stopCarousel();
    if (!paused && document.visibilityState !== "hidden") {
      intervalId = window.setInterval(() => showReview(activeIndex + 1), 3000);
    }
  };

  const updateToggle = () => {
    if (!toggle) return;
    toggle.textContent = paused ? "Play" : "Pause";
    toggle.setAttribute("aria-label", paused ? "Play review slideshow" : "Pause review slideshow");
  };

  carousel.querySelector("[data-review-previous]")?.addEventListener("click", () => {
    showReview(activeIndex - 1);
    startCarousel();
  });
  carousel.querySelector("[data-review-next]")?.addEventListener("click", () => {
    showReview(activeIndex + 1);
    startCarousel();
  });
  dots.forEach((dot) => {
    dot.addEventListener("click", () => {
      showReview(Number(dot.dataset.reviewDot) || 0);
      startCarousel();
    });
  });
  toggle?.addEventListener("click", () => {
    paused = !paused;
    updateToggle();
    startCarousel();
  });
  document.addEventListener("visibilitychange", startCarousel);

  showReview(0);
  updateToggle();
  startCarousel();
}

function populateTimeSelects() {
  const pickup = document.getElementById("pickupTime");
  const dropoff = document.getElementById("returnTime");

  if (!pickup || !dropoff) return;

  const currentPickupValue = pickup.value;
  const currentReturnValue = dropoff.value;


  [pickup, dropoff].forEach((select) => {
    select.innerHTML = "";
    getRentalTimeOptions(select === dropoff).forEach((time) => {
      const option = document.createElement("option");
      option.value = time;
      option.textContent = time;
      select.appendChild(option);
    });
  });

  const defaultTime = getDefaultRentalSlot().time;
  pickup.value = currentPickupValue || defaultTime;
  dropoff.value = currentReturnValue || defaultTime;
  normalizeRentalTimeInputs();
}

function getRentalTimeOptions(isReturn = false) {
  const times = [];
  const firstSlot = isReturn ? 0 : 9 * 60;
  const lastSlot = isReturn ? 23 * 60 + 30 : 21 * 60;
  for (let minutes = firstSlot; minutes <= lastSlot; minutes += 30) {
    times.push(minutesToRentalTime(minutes));
  }
  return times;
}

function getDefaultRentalSlot(now = new Date()) {
  const trip = window.RentMePublicTrip.defaults(now);
  return { date: trip.pickupDate, time: trip.pickupTime };
}

function getEasternDateTimeParts(value = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: RENT_ME_CT_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

function minutesToRentalTime(minutes) {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const suffix = hour >= 12 && hour < 24 ? "PM" : "AM";
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

function getRentalDateTime(dateValue, timeLabel) {
  const match = String(timeLabel || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!dateValue || !match) return null;

  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  const period = match[3].toUpperCase();

  if (period === "AM" && hours === 12) hours = 0;
  if (period === "PM" && hours !== 12) hours += 12;

  const [year, month, day] = dateValue.split("-").map(Number);
  const targetWallClock = Date.UTC(year, month - 1, day, hours, minutes, 0);
  let instant = targetWallClock;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const eastern = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: RENT_ME_CT_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(instant)).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
    const observedWallClock = Date.UTC(
      Number(eastern.year),
      Number(eastern.month) - 1,
      Number(eastern.day),
      Number(eastern.hour),
      Number(eastern.minute),
      Number(eastern.second),
    );
    instant += targetWallClock - observedWallClock;
  }
  return new Date(instant);
}

function getFirstFutureRentalTime(dateValue) {
  const now = new Date();
  return getRentalTimeOptions().find((time) => {
    const dateTime = getRentalDateTime(dateValue, time);
    return dateTime && dateTime > now;
  }) || "";
}

function setRentalTimeNotice(message) {
  const note = document.querySelector("#bookingPanel .booking-note");
  if (note && message) note.textContent = message;
}

function notifyRentalTimeAdjusted(message, noticeKey) {
  setRentalTimeNotice(message);
  updateQuickBookingSummary(message, "valid");
  if (!noticeKey || lastRentalTimeNotice === noticeKey) return;

  lastRentalTimeNotice = noticeKey;
}

function normalizeRentalTimeInputs(options = {}) {
  const shouldNotify = Boolean(options.notify);
  const pickupDate = document.getElementById("pickupDate");
  const returnDate = document.getElementById("returnDate");
  const pickupTime = document.getElementById("pickupTime");
  const returnTime = document.getElementById("returnTime");

  if (!pickupDate || !returnDate || !pickupTime || !returnTime) return;

  const today = getLocalDateInputValue();
  let timeWasAdjusted = false;
  if (pickupDate.value === today) {
    const nextTime = getFirstFutureRentalTime(today);

    if (!nextTime) {
      const nextPickupDate = getNextDateInputValue(today);
      pickupDate.value = getNextDateInputValue(today);
      returnDate.min = getNextDateInputValue(pickupDate.value);
      if (returnDate.value < returnDate.min) returnDate.value = returnDate.min;
      pickupTime.value = "9:00 AM";
      if (shouldNotify) {
        timeWasAdjusted = true;
        notifyRentalTimeAdjusted(
          "Pickup is closed for today, so we moved your pickup to tomorrow at 9:00 AM.",
          `closed-${nextPickupDate}`
        );
      }
    } else {
      const selectedPickup = getRentalDateTime(today, pickupTime.value);
      if (!selectedPickup || selectedPickup <= new Date()) {
        pickupTime.value = nextTime;
        if (shouldNotify) {
          timeWasAdjusted = true;
          notifyRentalTimeAdjusted(
            `That pickup time has passed, so we moved pickup to ${nextTime}.`,
            `time-${today}-${nextTime}`
          );
        }
      }
    }
  }

  if (!returnTime.value) returnTime.value = pickupTime.value || "9:00 AM";
  if (!quickBookingReturnTimeCustomized && pickupTime.value) {
    returnTime.value = pickupTime.value;
  }
  updatePickupTimeAvailability();
  if (!timeWasAdjusted) updateQuickBookingSummary();
  applyBookingPageRouting();
  window.syncVehicleAvailability?.();
}

function updatePickupTimeAvailability() {
  const pickupDate = document.getElementById("pickupDate");
  const pickupTime = document.getElementById("pickupTime");
  if (!pickupDate || !pickupTime) return;

  const now = new Date();
  const today = getLocalDateInputValue(now);
  [...pickupTime.options].forEach((option) => {
    const optionDateTime = getRentalDateTime(pickupDate.value, option.value);
    option.disabled = pickupDate.value === today && Boolean(optionDateTime && optionDateTime <= now);
  });
}

function updateQuickBookingSummary(message = "", state = "") {
  const summary = document.getElementById("bookingSelectionSummary");
  if (!summary) return;

  summary.classList.remove("valid", "error");
  summary.hidden = true;
  summary.textContent = "";
  if (message) {
    summary.textContent = message;
    summary.hidden = false;
    if (state) summary.classList.add(state);
    return;
  }

  const pickupDate = document.getElementById("pickupDate")?.value;
  const returnDate = document.getElementById("returnDate")?.value;
  const pickupTime = document.getElementById("pickupTime")?.value;
  const returnTime = document.getElementById("returnTime")?.value;
  const pickup = getRentalDateTime(pickupDate, pickupTime);
  const dropoff = getRentalDateTime(returnDate, returnTime);

  if (!pickup || !dropoff) {
    return;
  }
  if (dropoff <= pickup) {
    summary.textContent = "Return must be after pickup.";
    summary.hidden = false;
    summary.classList.add("error");
    return;
  }
}

function checkFleetAvailability(event) {
  event?.preventDefault();

  const pickupDate = document.getElementById("pickupDate")?.value;
  const returnDate = document.getElementById("returnDate")?.value;
  const pickupTime = document.getElementById("pickupTime")?.value;
  const returnTime = document.getElementById("returnTime")?.value;
  const pickup = getRentalDateTime(pickupDate, pickupTime);
  const dropoff = getRentalDateTime(returnDate, returnTime);

  if (!pickup || !dropoff) {
    updateQuickBookingSummary("Choose all four date and time fields.", "error");
    return;
  }
  if (dropoff <= pickup) {
    updateQuickBookingSummary("Return must be after pickup.", "error");
    return;
  }
  if (pickup <= new Date()) {
    updateQuickBookingSummary("Pickup must be later than the current time.", "error");
    normalizeRentalTimeInputs({ notify: true });
    return;
  }

  updateQuickBookingSummary();
  window.syncVehicleAvailability?.();
  document.getElementById("availabilityFilterStatus")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

function setMinDates() {
  const today = getLocalDateInputValue();

  const pickup = document.getElementById("pickupDate");
  const dropoff = document.getElementById("returnDate");

  if (pickup) pickup.min = today;
  if (dropoff) dropoff.min = getNextDateInputValue(today);

  pickup?.addEventListener("change", () => {
    normalizeRentalDateInputs();
    normalizeRentalTimeInputs({ notify: true });
    window.syncVehicleAvailability?.();
  });

  dropoff?.addEventListener("change", () => {
    normalizeRentalDateInputs();
    normalizeRentalTimeInputs({ notify: true });
    window.syncVehicleAvailability?.();
  });

  document.getElementById("pickupTime")?.addEventListener("change", () => {
    if (document.querySelector("[data-booking-widget]")) quickBookingPickupTimeCustomized = true;
    const returnTime = document.getElementById("returnTime");
    if (document.querySelector("[data-booking-widget]") && returnTime && !quickBookingReturnTimeCustomized) {
      returnTime.value = document.getElementById("pickupTime").value;
    }
    normalizeRentalTimeInputs({ notify: true });
  });
  document.getElementById("returnTime")?.addEventListener("change", () => {
    if (document.querySelector("[data-booking-widget]")) quickBookingReturnTimeCustomized = true;
    normalizeRentalTimeInputs({ notify: true });
  });

  window.setInterval(() => {
    if (document.visibilityState !== "hidden") normalizeRentalTimeInputs({ notify: true });
  }, 60000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") normalizeRentalTimeInputs({ notify: true });
  });
}

function getLocalDateInputValue(date = new Date()) {
  return getEasternDateTimeParts(date).date;
}

function getNextDateInputValue(value) {
  const [year, month, day] = String(value).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + 1, 12));
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function normalizeRentalDateInputs() {
  const pickup = document.getElementById("pickupDate");
  const dropoff = document.getElementById("returnDate");
  if (!pickup || !dropoff) return;

  const today = getLocalDateInputValue();
  const datesAreOptional = document.getElementById("bookingPanel")?.dataset.optionalDates === "true";

  pickup.min = today;
  if (datesAreOptional) {
    if (pickup.value) {
      dropoff.min = getNextDateInputValue(pickup.value);
      if (dropoff.value && dropoff.value < dropoff.min) dropoff.value = "";
    } else {
      dropoff.min = getNextDateInputValue(today);
    }
    normalizeRentalTimeInputs();
    return;
  }

  const defaultReturn = getNextDateInputValue(today);

  if (!pickup.value || pickup.value < today) pickup.value = today;

  const minReturn = getNextDateInputValue(pickup.value);
  dropoff.min = minReturn;

  if (!dropoff.value || dropoff.value < minReturn) {
    dropoff.value = pickup.value === today ? defaultReturn : minReturn;
  }

  normalizeRentalTimeInputs();
}

function loadBookingDatesIntoForm() {
  if (!document.getElementById('pickupDate')) return;
  window.RentMePublicTrip.clearLegacyDates();
  const trip = window.RentMePublicTrip.defaults();
  quickBookingPickupTimeCustomized = false;
  quickBookingReturnTimeCustomized = false;
  for (const [id,value] of Object.entries(trip)) {
    const input = document.getElementById(id);
    if(input) input.value = value;
  }
  const clean = window.RentMePublicTrip.cleanUrl(new URL(window.location.href));
  history.replaceState(history.state, '', clean);
  window.syncBookingRangePickers?.();
}

window.addEventListener('pageshow', event => {
  if (!event.persisted || !document.querySelector('[data-booking-widget]')) return;
  loadBookingDatesIntoForm();
  normalizeRentalDateInputs();
  normalizeRentalTimeInputs();
});

function startBooking(event) {
  event?.preventDefault();

  const pickupDate = document.getElementById("pickupDate")?.value;
  const returnDate = document.getElementById("returnDate")?.value;
  const pickupTime = document.getElementById("pickupTime")?.value;
  const returnTime = document.getElementById("returnTime")?.value;

  if (!pickupDate || !returnDate || !pickupTime || !returnTime) {
    updateQuickBookingSummary("Choose your pickup date, return date, pickup time, and return time.", "error");
    return;
  }

  const pickup = getRentalDateTime(pickupDate, pickupTime);
  const dropoff = getRentalDateTime(returnDate, returnTime);

  if (!pickup || !dropoff || dropoff <= pickup) {
    updateQuickBookingSummary("Return must be after pickup.", "error");
    return;
  }

  if (pickup <= new Date()) {
    updateQuickBookingSummary("Pickup must be later than the current time.", "error");
    normalizeRentalTimeInputs({ notify: true });
    return;
  }

  selectedRentalPeriod = `${formatDate(pickupDate)} ${pickupTime} - ${formatDate(returnDate)} ${returnTime}`;

  const existingVehicle = selectedVehicleName || localStorage.getItem("rentmect_vehicle") || "";

  const bookingData = {
    pickupDate,
    returnDate,
    pickupTime,
    pickupTimeCustomized: quickBookingPickupTimeCustomized,
    returnTime,
    returnTimeCustomized: quickBookingReturnTimeCustomized,
    selectedVehicle: existingVehicle
  };

  window.RentMePublicTrip.clearLegacyDates();

  const selectedPeriod = document.getElementById("selectedPeriod");
  if (selectedPeriod) selectedPeriod.textContent = selectedRentalPeriod;

  const params = new URLSearchParams({
    pickupDate,
    returnDate,
    pickupTime,
    pickupTimeCustomized: quickBookingPickupTimeCustomized ? "1" : "0",
    returnTime,
    returnTimeCustomized: quickBookingReturnTimeCustomized ? "1" : "0",
  });
  updateQuickBookingSummary("Loading vehicles available for your dates…", "valid");
  window.location.href = window.RentMePublicTrip.createHandoff(new URL(`${ACTIVE_BOOKING_PAGE_PATH}?${params.toString()}`, window.location.href)).href;
}

function formatDate(value) {
  const date = new Date(`${value}T00:00:00`);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}

function filterCars(filter, button) {
  const cars = document.querySelectorAll(".car-item");
  const buttons = document.querySelectorAll(".filter-btn");

  buttons.forEach((btn) => btn.classList.remove("active"));
  if (button) button.classList.add("active");

  cars.forEach((car) => {
    const brand = car.dataset.brand || "";
    const type = car.dataset.type || "";

    if (filter === "all" || brand.includes(filter) || type.includes(filter)) {
      car.style.display = "block";
    } else {
      car.style.display = "none";
    }
  });
}

function restoreBookingPreview() {
  const savedVehicle = localStorage.getItem("rentmect_vehicle");
  const savedPeriod = localStorage.getItem("rentmect_period");

  const selectedVehicle = document.getElementById("selectedVehicle");
  const selectedPeriod = document.getElementById("selectedPeriod");

  if (savedVehicle && selectedVehicle) selectedVehicle.textContent = savedVehicle;
  if (savedPeriod && selectedPeriod) selectedPeriod.textContent = savedPeriod;
}

function toggleChatbot() {
  const chatbot = document.getElementById("chatbot");
  if (chatbot) chatbot.classList.toggle("open");
}

const RENT_ME_CT_CHATBOT_TOPICS = [
  {
    keywords: ["insurance", "insured", "coverage", "declaration", "policy", "own insurance"],
    response: "Valid coverage is required before pickup. If you use personal auto insurance, upload your declarations page showing the policyholder, effective dates, and coverage. You can also review the third-party options on our site."
  },
  {
    keywords: ["deposit", "security deposit", "hold", "refundable", "200", "2000"],
    response: "A security deposit is required and varies by vehicle class, rental risk, damage, cleaning needs, policy violations, and other contract issues. Deposits and post-rental charges may range from $200 to $2,000 depending on the rental."
  },
  {
    keywords: ["drop off", "drop-off", "dropoff", "delivery", "deliver", "pickup service", "pick up service", "transportation", "bring the car", "come to me"],
    response: "Pickup and drop-off services may be offered only when Rent Me CT approves them. Local pickup or return transportation within 15 miles may carry a $30 fee each way. Call or text 860-558-6031 to confirm whether it is available for your rental."
  },
  {
    keywords: ["pickup", "pick up", "return", "address", "location", "where are you", "where located", "hours", "open", "time window"],
    response: "The pickup address is provided after checkout and in your booking confirmation email. Pickup is available from 9 AM to 9 PM. Returns are available 24 hours a day."
  },
  {
    keywords: ["license", "driver license", "driver's license", "drivers license", "documents", "paperwork", "what do i need", "requirements", "required"],
    response: "To rent, you need to be at least 21, have a valid unexpired driver's license, provide the declarations page of your active auto insurance policy, provide billing and contact information including your email address, and sign the rental agreement and addendum. A driver's license photo upload may be required."
  },
  {
    keywords: ["age", "old", "21", "under 25", "young driver", "younger"],
    response: "Renters must be at least 21 years old. Renters under 25 may be subject to a young driver fee. Only approved drivers listed on the rental may operate the vehicle."
  },
  {
    keywords: ["miles", "mileage", "extra miles", "unlimited", "per mile", "250 miles"],
    response: "Rentals include 250 miles per day. Extra mileage is billed at $0.35 per mile unless another mileage option is purchased or agreed to."
  },
  {
    keywords: ["late", "late return", "return late", "after return", "30 minutes", "2 hours", "miss return"],
    response: "Vehicles must be returned by the scheduled date and time. At 30 minutes late without approval, a $25 late-return fee applies. If the vehicle remains unreturned for more than 2 hours, one additional rental day is also assessed at the applicable daily rate. Recovery, towing, storage, transportation, and administrative fees may also apply."
  },
  {
    keywords: ["damage", "accident", "crash", "collision", "scratch", "dent", "theft", "stolen", "police"],
    response: "Renters are responsible for vehicle damage during the rental period, regardless of fault, including damage, theft, vandalism, loss of use, towing, storage, and administrative fees. Any accident, collision, theft, or damage must be reported to Rent Me CT immediately, and a police report may be required."
  },
  {
    keywords: ["smoke", "smoking", "weed", "cigarette", "vape", "odor", "cleaning", "pet hair", "dirty", "trash"],
    response: "Smoking is not allowed in any vehicle. Vehicles must be returned reasonably clean. Smoke residue, strong odors, stains, trash, pet hair, sand, bodily fluids, or abnormal cleaning needs may lead to cleaning or remediation fees. Smoking remediation may range from $200 to $2,000."
  },
  {
    keywords: ["toll", "tolls", "ticket", "tickets", "parking", "violation", "citation", "ez pass", "e-zpass"],
    response: "Renters are responsible for tolls, parking tickets, traffic violations, and related administrative fees during the rental period. Rent Me CT may transfer liability or charge the renter directly."
  },
  {
    keywords: ["gps", "tracker", "tracking", "telematics", "speed", "90", "disable", "disabled"],
    response: "Vehicles may include GPS and telematics for theft prevention, recovery, speed monitoring, diagnostics, and driving behavior. Speeds over 90 mph are not permitted, and reckless driving may lead to warnings, remote disabling where legally permitted and safe, and reactivation fees."
  },
  {
    keywords: ["fuel", "gas", "refuel", "gas level", "premium", "tank"],
    response: "Vehicles must be returned with the same fuel level and the manufacturer-recommended fuel type. Refueling charges may include the actual fuel cost plus a $20 service fee."
  },
  {
    keywords: ["rideshare", "uber", "lyft", "doordash", "delivery", "tow", "towing", "race", "racing", "illegal", "unauthorized driver"],
    response: "Vehicles may not be used by unauthorized drivers, under the influence of alcohol or drugs, for racing, towing, pushing, unauthorized rideshare or delivery work, illegal activity, or travel outside permitted geographic areas."
  },
  {
    keywords: ["payment", "pay", "card", "checkout", "tax", "fees", "when do i pay"],
    response: "Rental payment is due before pickup. Sales tax and applicable fees are collected at checkout. Renters also authorize rental-related charges such as excess mileage, tolls, tickets, cleaning, smoking, damage, fuel, late return, and administrative fees when applicable."
  },
  {
    keywords: ["bradley", "airport", "bdl", "hartford", "windsor locks", "west hartford", "new britain", "plainville", "bristol", "southington", "service area"],
    response: "Rent Me CT serves Hartford, West Hartford, New Britain, Bristol, Plainville, Southington, Windsor Locks, Bradley International Airport travelers, and nearby Connecticut areas. We are not located inside Bradley Airport."
  },
  {
    keywords: ["available", "availability", "reserve", "reservation", "book", "booking", "car available", "choose a car"],
    response: "To check availability, choose your pickup and return dates on the fleet page, then select a vehicle. Final availability, renter details, documents, insurance, and payment are confirmed during checkout."
  },
  {
    keywords: ["cars", "vehicles", "fleet", "suv", "sedan", "luxury", "truck", "van", "audi", "bmw", "mercedes", "cadillac", "ford", "dodge", "kia", "buick"],
    response: "Vehicle categories may include sedans, SUVs, luxury vehicles, trucks, compact vehicles, and passenger vans depending on current fleet availability. The fleet can include brands such as Audi, BMW, Mercedes-Benz, Cadillac, Ford, Dodge, Kia, and Buick."
  },
  {
    keywords: ["phone", "call", "text", "contact", "number", "help", "human", "person"],
    response: "For the fastest help, call or text Rent Me CT at 860-558-6031."
  }
];

function normalizeChatText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^\w\s$.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getChatbotReply(message) {
  const text = normalizeChatText(message);
  if (!text) return "Ask me about insurance, deposits, mileage, documents, pickup, drop-off, late returns, damage, tolls, vehicle rules, or availability.";

  const scored = RENT_ME_CT_CHATBOT_TOPICS
    .map((topic, index) => {
      const score = topic.keywords.reduce((total, keyword) => (
        text.includes(normalizeChatText(keyword)) ? total + normalizeChatText(keyword).split(" ").length : total
      ), 0);
      return { topic, index, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  if (scored.length) return scored[0].topic.response;

  if (["hi", "hello", "hey"].some((greeting) => text === greeting || text.startsWith(`${greeting} `))) {
    return "Hey! I can help with rental requirements, insurance, deposits, mileage, pickup and return, documents, agreement rules, and availability. What would you like to know?";
  }

  return "I may not have the exact answer to that yet. You can ask me about requirements, insurance, deposits, mileage, pickup/drop-off, late returns, damage, tolls, smoking, vehicle rules, availability, or call/text 860-558-6031 for help.";
}

function sendChatMessage(event) {
  event.preventDefault();

  const input = document.getElementById("chatInput");
  const messages = document.getElementById("chatMessages");

  if (!input || !messages || !input.value.trim()) return;

  const userMessage = document.createElement("div");
  userMessage.className = "user-message";
  userMessage.textContent = input.value.trim();
  messages.appendChild(userMessage);

  const botMessage = document.createElement("div");
  botMessage.className = "bot-message";
  botMessage.textContent = getChatbotReply(userMessage.textContent);
  messages.appendChild(botMessage);

  input.value = "";
  messages.scrollTop = messages.scrollHeight;
}
