// backend/services/gati.service.js
const axios = require("axios");
const CUSTOM_GOLD_MAKING = require("./customMaking"); // { GC02021: { percent: 12 }, ... }

const CACHE_TTL_MS = Number(process.env.GATI_CACHE_TTL_MS) || 5 * 60 * 1000;
const ERP_TIMEOUT_MS = Number(process.env.GATI_TIMEOUT_MS) || 120000;
const GST_RATE = 0.03;
const DEFAULT_GOLD_MAKING_PCT = 15;
const MAKING_PER_GRAM = 2500; // diamond / stone products

class GatiConfigError extends Error {
  constructor() {
    super("External API configuration is missing");
    this.code = "GATI_CONFIG";
  }
}

let store = {
  rows: [],
  byCode: new Map(),
  facets: {},
  hasStatusSplit: false,
  loadedAt: 0,
};
let inflight = null;

// ---------------------------------------------------------------- helpers
const str = (v) => (v == null ? "" : String(v).trim());
const lc = (v) => str(v).toLowerCase();
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0); // null / "" / NaN -> 0
const optNum = (v) =>
  v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
const sum = (arr, key) => arr.reduce((t, x) => t + num(x[key]), 0);
const rangeOf = (s) => {
  const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(str(s));
  return m ? [Number(m[1]), Number(m[2])] : null;
};

function itemStatus(s) {
  const v = lc(s);
  if (/(^|[^a-z])sold($|[^a-z])/.test(v)) return "Sold";
  if (v.includes("reserv") || v.includes("hold")) return "Reserved";
  if (v.includes("exhibit")) return "At exhibition";
  return "In store";
}

// ---------------------------------------------------------------- 1. ERP request
async function fetchErp(extraHeaders = {}) {
  const url = process.env.GATI_API_URL?.trim();
  const token = process.env.GATI_AUTH_TOKEN?.trim();
  if (!url || !token) throw new GatiConfigError();

  const res = await axios.get(url, {
    headers: { AuthorizationToken: token, ...extraHeaders },
    timeout: ERP_TIMEOUT_MS,
  });
  if (!Array.isArray(res.data?.data)) {
    const err = new Error("Unexpected ERP response shape");
    err.code = "GATI_SHAPE";
    // short copy of the ERP answer, for the server log only
    err.erpBody = JSON.stringify(res.data ?? null).slice(0, 300);
    throw err;
  }
  return res.data.data;
}

// ---------------------------------------------------------------- 2. Map response
// The ERP sends one line per diamond / stone. All lines of a jewel are merged into one product.
function buildRow(lines) {
  lines.sort((a, b) => num(a.line_no) - num(b.line_no));
  const r = lines[0];
  const code = str(r.jewel_code).toUpperCase();
  const sub = str(r.subcategory);

  // Diamond rows (both key styles: listing page + details page)
  const diamonds = lines
    .filter((l) => num(l.diamond_weight) > 0 || num(l.diamond_amount) > 0)
    .map((l) => {
      const wt = num(l.diamond_weight);
      const amt = num(l.diamond_amount);
      const pcs = num(l.diamond_pieces);
      const rate = num(l.diamond_rate_selling);
      return {
        diamond_weight: wt,
        diamond_amount: amt,
        diamond_pieces: pcs,
        diamond_rate: rate,
        shape: str(l.diamond_shape),
        size: str(l.diamond_size),
        colour: str(l.diamond_colour),
        clarity: str(l.diamond_clarity),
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

  // Stone rows (both key styles)
  const stones = lines
    .filter((l) => num(l.stone_weight) > 0 || num(l.stone_sale_amount) > 0)
    .map((l) => {
      const wt = num(l.stone_weight);
      const amt = num(l.stone_sale_amount);
      const pcs = num(l.stone_pieces);
      const rate = num(l.stone_sale_rate);
      return {
        stone_type: str(l.stone_type),
        stone_pieces: pcs,
        stone_weight: wt,
        stone_sale_rate: rate,
        stone_sale_amount: amt,
        stone_wt: wt,
        stone_amt: amt,
        stone_pcs: pcs,
        stone_rate: rate,
      };
    });

  const stoneType = stones[0]?.stone_type || str(r.stone_type);
  const status = itemStatus(r.status);

  // Make type, used by the listing filter
  const text = lc(`${r.collection} ${stoneType} ${sub} ${r.product_category}`);
  const make =
    text.includes("polki") || text.includes("kundan")
      ? "Polki"
      : diamonds.length
        ? "Diamond"
        : stones.length
          ? "Gemstone"
          : "Gold";

  // Karat: quality_code, else derived from purity (91.6 -> 22)
  const q = parseInt(r.quality_code, 10);
  const material =
    q > 0 ? q : num(r.purity) ? Math.round((num(r.purity) / 100) * 24) : null;

  // ---- Making ----
  // Default: keep exactly what the API sent
  let makingCharge = r.making_charge;
  let makingAmount = r.making_amount;

  if (sum(diamonds, "diamond_weight") > 0 || sum(stones, "stone_weight") > 0) {
    // Diamond / stone product: flat amount = net weight x 2500 (making_charge untouched)
    makingAmount = Math.round(num(r.net_weight) * MAKING_PER_GRAM * 100) / 100;
  } else if (!num(makingCharge)) {
    // Gold product with no making_charge: custom file by jewel code, else 15%
    makingCharge = CUSTOM_GOLD_MAKING[code]?.percent || DEFAULT_GOLD_MAKING_PCT;
  }

  const p = {
    ...r, // everything from the ERP, unchanged

    // alias keys used by the frontend
    jewel_code: code,
    sub_category: sub,
    subcategory: sub,
    material,
    metal: str(r.metal_colour),
    gross_wt: num(r.gross_weight),
    net_wt: num(r.net_weight),
    metal_amt: num(r.metal_amount),
    diamonds,
    stones,
    stone_type: stoneType,
    make_type: make,
    item_status: status,

    // making
    making_charge: makingCharge,
    making_amount: makingAmount,
    making_amt: num(makingAmount),
  };

  // Price for server-side filter / sort (same maths as the frontend)
  const materialValue =
    p.metal_amt +
    sum(diamonds, "diamond_amount") +
    sum(stones, "stone_sale_amount");
  const makingValue = num(makingCharge)
    ? (materialValue * num(makingCharge)) / 100
    : num(makingAmount);

  return {
    p,
    price: (materialValue + makingValue) * (1 + GST_RATE),
    net: p.net_wt,
    dia: sum(diamonds, "diamond_weight"),
    stoneWt: sum(stones, "stone_weight"),
    metal: lc(p.metal),
    make,
    status,
    added: Date.parse(r.make_date || "") || 0,
    cat: lc(r.product_category),
    sub: lc(sub),
    coll: lc(r.collection),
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

// Lowest and highest values of the pieces in store, for the range sliders
function buildRanges(rows) {
  const inStore = rows.filter((r) => r.status === "In store");
  const max = (key) => inStore.reduce((m, r) => Math.max(m, r[key]), 0);
  const minPrice = inStore.reduce((m, r) => Math.min(m, r.price), Infinity);
  return {
    price: {
      min: inStore.length ? Math.floor(minPrice / 1000) * 1000 : 0,
      max: Math.ceil(max("price") / 1000) * 1000,
    },
    metalWt: { min: 0, max: Math.ceil(max("net")) },
    diamondWt: { min: 0, max: Math.ceil(max("dia")) },
    stoneWt: { min: 0, max: Math.ceil(max("stoneWt")) },
  };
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
    karats: uniq((r) => r.p.material), // 14, 18, 22 ... (customer catalogue)
    genders: uniq((r) => r.p.gender),
    collections: uniq((r) => r.p.collection),
    stone_types: uniq((r) => r.p.stone_type),
    ranges: buildRanges(rows),
  };
}

// ---------------------------------------------------------------- 3. Cache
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

// First call waits for the ERP. Later calls are instant and refresh in the background when stale.
async function ensureFresh({ force = false } = {}) {
  const hasData = store.loadedAt > 0;
  if (hasData && !force && Date.now() - store.loadedAt < CACHE_TTL_MS) return;

  if (!inflight) inflight = loadFromErp().finally(() => (inflight = null));
  if (hasData && !force) {
    inflight.catch((e) =>
      console.error("Gati background refresh failed:", e.message),
    );
    return;
  }
  await inflight;
}

function warmUp() {
  ensureFresh().catch((e) => console.error("Gati warm-up failed:", e.message));
}

// ---------------------------------------------------------------- 4. Queries
function query(q = {}) {
  const category = lc(q.category);
  const sub = lc(q.sub_category);
  const collection = lc(q.collection);
  const stoneType = lc(q.stone_type);
  const make = str(q.make);
  const showAll = q.avail === "all";
  const karats = str(q.karat).split(",").map(Number).filter(Boolean); // ?karat=18,22
  const gold = rangeOf(q.goldWt);
  const dia = rangeOf(q.diaWt);
  const stoneWt = rangeOf(q.stoneWt);
  const metals = lc(q.metal).split(",").filter(Boolean); // ?metal=White,Yellow
  const pMin = optNum(q.priceMin);
  const pMax = optNum(q.priceMax);

  // Everything except the price range, so the slider bounds don't shrink
  const base = store.rows.filter((r) => {
    if (r.status === "Sold") return false;
    if (!showAll && r.status !== "In store") return false;
    if (category && r.cat !== category) return false;
    if (sub && r.sub !== sub) return false;
    if (collection && r.coll !== collection) return false;
    if (stoneType && r.stone !== stoneType) return false;
    if (make && r.make !== make) return false;
    if (karats.length && !karats.includes(r.p.material)) return false;
    if (gold && (r.net < gold[0] || r.net > gold[1])) return false;
    if (dia && (r.dia < dia[0] || r.dia > dia[1])) return false;
    if (stoneWt && (r.stoneWt < stoneWt[0] || r.stoneWt > stoneWt[1]))
      return false;
    if (metals.length && !metals.includes(r.metal)) return false;
    return true;
  });

  let lo = Infinity;
  let hi = 0;
  for (const r of base) {
    lo = Math.min(lo, r.price);
    hi = Math.max(hi, r.price);
  }
  const priceBounds = base.length
    ? { min: Math.floor(lo / 1000) * 1000, max: Math.ceil(hi / 1000) * 1000 }
    : { min: 0, max: 0 };

  const list = base.filter(
    (r) =>
      (pMin == null || r.price >= pMin) && (pMax == null || r.price <= pMax),
  );

  if (q.sort === "price_asc") list.sort((a, b) => a.price - b.price);
  else if (q.sort === "price_desc") list.sort((a, b) => b.price - a.price);
  else if (q.sort === "wt") list.sort((a, b) => a.net - b.net);
  else list.sort((a, b) => b.added - a.added); // newest first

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

// Cache first. If the code is not cached, ask the ERP directly with the JewelCode header.
// Returns null (= "not found") when the ERP has no data for the code,
// and throws only for real failures (ERP down, timeout, config missing).
async function getByCode(code) {
  const key = str(code).toUpperCase();
  if (!key) return null;

  const hit = store.byCode.get(key);
  if (hit) return hit.p;

  let lines;
  try {
    lines = await fetchErp({ JewelCode: key });
  } catch (e) {
    const status = e.response?.status;
    // The ERP answers "no data" for an unknown code with an empty / different
    // body or a 4xx status. That is "not found", not an outage.
    if (e.code === "GATI_SHAPE" || status === 400 || status === 404) {
      console.warn(`Gati: no data for ${key}`, {
        status,
        message: e.message,
        erpBody: e.erpBody,
      });
      return null;
    }
    throw e;
  }

  // Keep only the lines of THIS jewel. If the ERP ignores the JewelCode
  // header and sends the full list, [0] would be a different product.
  const own = lines.filter((l) => str(l.jewel_code).toUpperCase() === key);
  if (!own.length) {
    console.warn(
      `Gati: ${key} not in the ERP answer (${lines.length} lines returned)`,
    );
    return null;
  }

  const row = buildRow(own);
  store.byCode.set(key, row); // next lookup is instant (cleared on refresh)
  return row.p;
}

module.exports = {
  ensureFresh,
  warmUp,
  query,
  getFilters,
  getByCode,
  GatiConfigError,
};
