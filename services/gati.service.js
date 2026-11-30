// backend/services/gati.service.js
const axios = require("axios");

const CACHE_TTL_MS = Number(process.env.GATI_CACHE_TTL_MS) || 5 * 60 * 1000;
const ERP_TIMEOUT_MS = Number(process.env.GATI_TIMEOUT_MS) || 120000;

const GST_RATE = 0.03;
const GOLD_DEFAULT_MAKING_PCT =
  Number(process.env.GOLD_DEFAULT_MAKING_PCT) || 15; // % of material value
const DIAMOND_MAKING_PER_GRAM =
  Number(process.env.DIAMOND_MAKING_PER_GRAM) || 2500; // ₹ per net gram

class GatiConfigError extends Error {
  constructor() {
    super("External API configuration is missing");
    this.code = "GATI_CONFIG";
  }
}

let store = {
  rows: [],
  byCode: new Map(),
  facets: emptyFacets(),
  hasStatusSplit: false,
  loadedAt: 0,
};
let inflight = null;

// ------------------------------------------------------------ small helpers
const str = (v) => (v === null || v === undefined ? "" : String(v).trim());
const lc = (v) => str(v).toLowerCase();
const num = (v) => {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const optNum = (v) =>
  v === undefined || v === null || v === "" || !Number.isFinite(Number(v))
    ? null
    : Number(v);
const rangeOf = (s) => {
  const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(str(s));
  return m ? [Number(m[1]), Number(m[2])] : null;
};
const sum = (arr, key) => arr.reduce((t, x) => t + num(x[key]), 0);

function emptyFacets() {
  return {
    categories: [],
    sub_categories: [],
    metals: [],
    purities: [],
    genders: [],
    collections: [],
    stone_types: [],
  };
}

/** Same rules as the frontend statusOf(). */
function itemStatus(s) {
  const v = lc(s);
  if (/(^|[^a-z])sold($|[^a-z])/.test(v)) return "Sold";
  if (v.includes("reserv") || v.includes("hold")) return "Reserved";
  if (v.includes("exhibit")) return "At exhibition";
  return "In store";
}

// ------------------------------------------------------------ ERP call
async function fetchErp(extraHeaders = {}) {
  const apiUrl = process.env.GATI_API_URL?.trim();
  const token = process.env.GATI_AUTH_TOKEN?.trim();
  if (!apiUrl || !token) throw new GatiConfigError();

  const res = await axios.get(apiUrl, {
    headers: { AuthorizationToken: token, ...extraHeaders },
    timeout: ERP_TIMEOUT_MS,
  });
  if (!Array.isArray(res.data?.data)) {
    throw new Error("Unexpected ERP response shape");
  }
  return res.data.data;
}

// ------------------------------------------------------------ KEY MAPPING
// Every ERP field is passed through unchanged (...r). On top of that we add
// the alias keys the frontend uses, and override only the making fields.
function buildRow(lines) {
  lines.sort((a, b) => num(a.line_no) - num(b.line_no));
  const r = lines[0];

  // ---- Diamond rows (keys for both the listing page and the details page)
  const diamonds = lines
    .filter((l) => num(l.diamond_weight) > 0 || num(l.diamond_amount) > 0)
    .map((l) => {
      const wt = num(l.diamond_weight);
      const amt = num(l.diamond_amount);
      const pcs = num(l.diamond_pieces);
      const rate = num(l.diamond_rate_selling);
      return {
        // used by the listing page
        diamond_weight: wt,
        diamond_amount: amt,
        diamond_pieces: pcs,
        diamond_rate: rate,
        shape: str(l.diamond_shape),
        size: str(l.diamond_size),
        colour: str(l.diamond_colour),
        clarity: str(l.diamond_clarity),
        // used by the details page
        dia_wt: wt,
        dia_amt: amt,
        diamond_pcs: pcs,
        dia_rate: rate,
        dia_size: [str(l.diamond_size), str(l.diamond_shape)]
          .filter(Boolean)
          .join(" | "),
        diamond_colour: str(l.diamond_colour),
        diamond_clarity: str(l.diamond_clarity),
        quality_code: str(l.quality_code),
      };
    });

  // ---- Colour-stone rows (keys for both pages)
  const stones = lines
    .filter((l) => num(l.stone_weight) > 0 || num(l.stone_sale_amount) > 0)
    .map((l) => {
      const wt = num(l.stone_weight);
      const amt = num(l.stone_sale_amount);
      const pcs = num(l.stone_pieces);
      const rate = num(l.stone_sale_rate);
      return {
        // used by the listing page
        stone_type: str(l.stone_type),
        stone_pieces: pcs,
        stone_weight: wt,
        stone_sale_rate: rate,
        stone_sale_amount: amt,
        // used by the details page
        stone_wt: wt,
        stone_amt: amt,
        stone_pcs: pcs,
        stone_rate: rate,
      };
    });

  const category = str(r.product_category);
  const sub = str(r.subcategory);
  const stoneType = stones[0]?.stone_type || str(r.stone_type);

  // Make: Diamond / Polki / Gemstone / Gold (same rule as the frontend makeOf)
  const t = lc(`${r.collection} ${stoneType} ${sub} ${category}`);
  const make =
    t.includes("polki") || t.includes("kundan")
      ? "Polki"
      : diamonds.length
        ? "Diamond"
        : stones.length
          ? "Gemstone"
          : "Gold";

  // Karat: quality_code ("22") else derived from purity (91.6 -> 22)
  const q = parseInt(r.quality_code, 10);
  const material =
    Number.isFinite(q) && q > 0
      ? q
      : num(r.purity)
        ? Math.round((num(r.purity) / 100) * 24)
        : null;

  // ---- Making charge rules (the only values changed from the ERP) ----
  const erpMakingAmt = num(r.making_amount);
  const erpMakingPct = num(r.making_charge);
  let makingAmt;
  let makingPct;

  if (diamonds.length > 0) {
    // Diamond (and Polki) piece: making = net weight × 2500
    makingAmt =
      Math.round(num(r.net_weight) * DIAMOND_MAKING_PER_GRAM * 100) / 100;
    makingPct = 0;
  } else if (erpMakingAmt <= 0 && erpMakingPct <= 0) {
    // Gold piece with no making in the ERP: default 15%
    makingAmt = 0;
    makingPct = GOLD_DEFAULT_MAKING_PCT;
  } else {
    // Gold piece that already has making in the ERP: keep it
    makingAmt = erpMakingAmt;
    makingPct = erpMakingAmt > 0 ? 0 : erpMakingPct;
  }

  const cert = str(r.certification);
  const status = itemStatus(r.status);

  const p = {
    // ---- 1. Everything the ERP sent, unchanged
    ...r,

    // ---- 2. Frontend alias keys (added on top)
    jewel_code: str(r.jewel_code).toUpperCase(),
    sub_category: sub,
    subcategory: sub, // the list view uses this spelling
    vendor: str(r.brand),

    material,
    metal: str(r.metal_colour),

    gross_wt: num(r.gross_weight),
    net_wt: num(r.net_weight),

    metal_amt: num(r.metal_amount),

    diamonds,
    stones,
    stone_type: stoneType,
    dia_quality: [diamonds[0]?.clarity, diamonds[0]?.colour]
      .filter(Boolean)
      .join(" "),
    certificate: /^(no|none|n|false|yes|y|true)?$/i.test(cert) ? "" : cert,

    make_type: make, // Diamond | Polki | Gemstone | Gold (frontend filter)
    making_type: str(r.make_type), // ERP value, e.g. HANDMADE
    item_status: status,

    // ★ ERP has no C. No. – still waiting on which field holds it.
    c_no: num(r.c_no) || null,
    added_on: r.make_date || null,

    // ---- 3. Making fields: the only values changed from the ERP
    making_charge: makingPct, // % of (metal + diamonds + stones); 0 when a fixed amount is used
    making_amount: makingAmt, // same as making_amt, keeps the ERP key name
    making_amt: makingAmt, // fixed amount (₹), key used by the frontend
  };

  // ---- values used only for server-side filter / sort (same maths as frontend)
  const materialValue =
    p.metal_amt +
    sum(diamonds, "diamond_amount") +
    sum(stones, "stone_sale_amount");
  const makingValue = p.making_charge
    ? (materialValue * p.making_charge) / 100
    : p.making_amt;
  const price = (materialValue + makingValue) * (1 + GST_RATE);

  const isPolkiRow = (d) =>
    /polki/.test(lc(`${d.shape} ${d.size} ${d.colour} ${d.clarity}`));
  let polki = diamonds.filter(isPolkiRow);
  if (!polki.length && make === "Polki") polki = diamonds;
  const dia = sum(
    diamonds.filter((d) => !polki.includes(d)),
    "diamond_weight",
  );

  return {
    p,
    price,
    net: p.net_wt,
    dia,
    cNo: num(p.c_no),
    make,
    status,
    added: Date.parse(p.added_on || "") || 0,
    cat: lc(category),
    sub: lc(sub),
    coll: lc(p.collection),
    stone: lc(stoneType),
  };
}

function groupAndMap(lines) {
  const groups = new Map();
  for (const l of lines) {
    const code = str(l.jewel_code).toUpperCase();
    if (!code) continue;
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push(l);
  }
  return [...groups.values()].map(buildRow);
}

function buildFacets(rows) {
  const uniq = (fn) =>
    [...new Set(rows.map(fn).filter(Boolean))].sort((a, b) =>
      String(a).localeCompare(String(b)),
    );
  return {
    categories: uniq((r) => r.p.product_category),
    sub_categories: uniq((r) => r.p.sub_category),
    metals: uniq((r) => r.p.metal),
    purities: uniq((r) => (r.p.purity ? String(r.p.purity) : "")),
    genders: uniq((r) => r.p.gender),
    collections: uniq((r) => r.p.collection),
    stone_types: uniq((r) => r.p.stone_type),
  };
}

// ------------------------------------------------------------ cache
async function loadFromErp() {
  const lines = await fetchErp();
  const rows = groupAndMap(lines);
  const live = rows.filter((r) => r.status !== "Sold");
  store = {
    rows,
    byCode: new Map(rows.map((r) => [r.p.jewel_code, r])),
    facets: buildFacets(live),
    hasStatusSplit: live.some((r) => r.status !== "In store"),
    loadedAt: Date.now(),
  };
  console.log(
    `Gati cache loaded: ${rows.length} jewels from ${lines.length} lines`,
  );
}

/** First call waits for the ERP; later calls are instant and refresh in the background when stale. */
async function ensureFresh({ force = false } = {}) {
  const hasData = store.loadedAt > 0;
  const fresh = hasData && Date.now() - store.loadedAt < CACHE_TTL_MS;
  if (fresh && !force) return;

  if (!inflight) inflight = loadFromErp().finally(() => (inflight = null));
  if (hasData && !force) {
    inflight.catch((e) =>
      console.error("Gati background refresh failed:", e.message),
    );
    return; // serve stale data meanwhile
  }
  await inflight;
}

function warmUp() {
  ensureFresh().catch((e) => console.error("Gati warm-up failed:", e.message));
}

// ------------------------------------------------------------ queries
function query(q = {}) {
  const category = lc(q.category);
  const sub = lc(q.sub_category);
  const collection = lc(q.collection);
  const stoneType = lc(q.stone_type);
  const make = str(q.make);
  const showAll = q.avail === "all";
  const gold = rangeOf(q.goldWt);
  const dia = rangeOf(q.diaWt);
  const cMin = optNum(q.cNoMin);
  const cMax = optNum(q.cNoMax);
  const pMin = optNum(q.priceMin);
  const pMax = optNum(q.priceMax);

  // Everything except the price range, so the slider bounds don't shrink when a price is chosen
  const base = store.rows.filter((r) => {
    if (r.status === "Sold") return false;
    if (!showAll && r.status !== "In store") return false;
    if (category && r.cat !== category) return false;
    if (sub && r.sub !== sub) return false;
    if (collection && r.coll !== collection) return false;
    if (stoneType && r.stone !== stoneType) return false;
    if (make && r.make !== make) return false;
    if (gold && (r.net < gold[0] || r.net > gold[1])) return false;
    if (dia && (r.dia < dia[0] || r.dia > dia[1])) return false;
    if (cMin != null && r.cNo < cMin) return false;
    if (cMax != null && r.cNo > cMax) return false;
    return true;
  });

  let lo = Infinity;
  let hi = 0;
  for (const r of base) {
    if (r.price < lo) lo = r.price;
    if (r.price > hi) hi = r.price;
  }
  const priceBounds = base.length
    ? { min: Math.floor(lo / 1000) * 1000, max: Math.ceil(hi / 1000) * 1000 }
    : { min: 0, max: 0 };

  const list = base.filter(
    (r) =>
      (pMin == null || r.price >= pMin) && (pMax == null || r.price <= pMax),
  );

  switch (q.sort) {
    case "price_asc":
      list.sort((a, b) => a.price - b.price);
      break;
    case "price_desc":
      list.sort((a, b) => b.price - a.price);
      break;
    case "wt":
      list.sort((a, b) => a.net - b.net);
      break;
    default: // "best" and "new": newest first
      list.sort((a, b) => b.added - a.added);
  }

  const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 20));
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(totalPages, Math.max(1, parseInt(q.page, 10) || 1));
  const data = list.slice((page - 1) * limit, page * limit).map((r) => r.p);

  const subCategories = category
    ? [
        ...new Set(
          store.rows
            .filter((r) => r.status !== "Sold" && r.cat === category)
            .map((r) => r.p.sub_category)
            .filter(Boolean),
        ),
      ].sort()
    : null;

  return {
    status: true,
    message: "Jewel data retrieved successfully",
    data,
    total,
    page,
    limit,
    totalPages,
    meta: { priceBounds, hasStatusSplit: store.hasStatusSplit, subCategories },
  };
}

function getFilters() {
  return store.facets;
}

/** Cache first; if the code isn't cached, ask the ERP directly with the JewelCode header. */
async function getByCode(code) {
  const key = str(code).toUpperCase();
  const hit = store.byCode.get(key);
  if (hit) return hit.p;
  const lines = await fetchErp({ JewelCode: key });
  return groupAndMap(lines)[0]?.p ?? null;
}

module.exports = {
  ensureFresh,
  warmUp,
  query,
  getFilters,
  getByCode,
  GatiConfigError,
};
