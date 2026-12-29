const $ = (id) => document.getElementById(id),
  base = "https://gqmiktepthaafupwdmcl.supabase.co/functions/v1/rewards/",
  storage = "rentmect.rewards";
let key = localStorage.getItem(storage),
  busy = false;
async function api(path, body) {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(16000),
  });
  if (r.status === 401) {
    forget();
    throw Error("Please verify your number again.");
  }
  const result = await r.json();
  if (!r.ok) throw Error(result.error || "Please try again.");
  return result;
}
function forget() {
  localStorage.removeItem(storage);
  location.reload();
}
const test = new URLSearchParams(location.search).get("walletTest") === "1";
$("google").onclick = async () => {
  $("google").disabled = true;
  try {
    const result = await api("google", { key, test });
    if (!result.link?.startsWith("https://pay.google.com/gp/v/save/"))
      throw Error();
    location.assign(result.link);
  } catch {
    $("status").textContent =
      "Could not open Google Wallet. Your browser card still works.";
  } finally {
    $("google").disabled = false;
  }
};
function render(m) {
  const step = m.points % 4 || (m.coupons.length ? 4 : 0);
  $("strip").src = "step" + step + ".png";
  $("count").textContent = step + " of 4";
  $("name").textContent = m.name;
  const qr = qrcode(0, "Q");
  qr.addData("RM-" + m.id);
  qr.make();
  $("qr").style.width = (qr.getModuleCount() + 8) * 5 + "px";
  $("qr").innerHTML = qr.createSvgTag({
    cellSize: 8,
    margin: 32,
    scalable: true,
  });
  $("coupons").replaceChildren(
    ...m.coupons.map((c) => {
      const el = document.createElement("section");
      el.innerHTML =
        "<strong>25% off unlocked</strong><code></code><p>Use or share this single-use code for a new rental. Base rate only.</p><button>Copy code</button>";
      el.querySelector("code").textContent = c;
      const copy = el.querySelector("button");
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(c);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Select the code above to copy";
        }
      };
      return el;
    }),
  );
  $("key").value = key;
  $("wallet").action = base + "pass";
  $("wallet").hidden = !/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
  $("google").hidden =
    !test && (!m.google || /iPhone|iPad|iPod/.test(navigator.userAgent));
  $("demo").hidden = !test || m.google;
  $("member").hidden = false;
  $("join").hidden = true;
}
async function load(event) {
  event?.preventDefault();
  if (busy) return;
  busy = true;
  $("status").textContent = "";
  $("submit").disabled = $("refresh").disabled = $("restart").disabled = true;
  try {
    if (!key) {
      $("join").hidden = false;
      if (!event) return;
      const b = {
        phone: $("phone").value,
        name: $("fullname").value,
        code: $("code").value.trim(),
      };
      if ($("otp").hidden) {
        await api("send", b);
        $("otp").hidden = $("restart").hidden = false;
        $("phone").readOnly =
          $("fullname").readOnly =
          $("code").required =
            true;
        $("submit").textContent = "Open my card";
        $("code").focus();
        return;
      }
      key = (await api("verify", b)).key;
      localStorage.setItem(storage, key);
    }
    render(await api("card", { key }));
  } catch (e) {
    $("status").textContent = e.message || "Unable to connect. Try again.";
    if (key && $("member").hidden) {
      $("status").append(" ");
      const retry = document.createElement("button");
      retry.textContent = "Retry";
      retry.onclick = () => load();
      $("status").append(retry);
    }
  } finally {
    busy = false;
    $("submit").disabled =
      $("refresh").disabled =
      $("restart").disabled =
        false;
  }
}
$("join").onsubmit = load;
$("restart").onclick = () => location.reload();
$("refresh").onclick = () => load();
$("forget").onclick = forget;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && key) load();
});
setInterval(() => {
  if (!document.hidden && key && !$("member").hidden) load();
}, 30000);
load();
