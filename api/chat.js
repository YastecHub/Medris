// Levromart /api/chat — Levi's agent brain
//
// This endpoint intentionally keeps the browser out of the privileged side of
// Levi. The browser supplies the signed-in user's access token; this server
// verifies it, reads only data that user is allowed to use, and gives Gemini
// a small set of explicit marketplace tools. Gemini does not get arbitrary
// SQL or a service-role key. Every tool below has its own authorization and
// returns only the minimum data Levi needs.
//
// Required Vercel env vars:
//   GEMINI_API_KEY
//   SUPABASE_URL
//   SUPABASE_ANON_KEY
//   SUPABASE_SERVICE_ROLE_KEY
const { readBody, env } = require("./_util");

// Levi runs on the newest Gemini Pro model. If it is rate-limited, overloaded or retired the call falls back to the
// newest stable Flash model, so Levi never goes silent. Set GEMINI_MODEL in Vercel to change the primary without a deploy.
const MODEL = String(process.env.GEMINI_MODEL || "").trim() || "gemini-flash-latest";
const FALLBACK_MODEL = "gemini-2.5-flash";
/** All model attempts together must finish well inside Vercel's 60-second limit, so Levi always has time to answer from the catalogue. */
const MODEL_BUDGET_MS = 25000;
const DAILY_MESSAGE_LIMIT = 200;
const TOOL_CACHE_TTL = 20_000;
const MAX_TOOL_ROUNDS = 8;

let catalogCache = { expires: 0, value: null };
// the model that answered last time is tried first, so a retired or unavailable model costs one wasted call, not one per message
let goodModel = null;
// Fast Flash models go before the slow Pro one: a chat answer in a few seconds matters more than the extra depth.
// "-latest" names are Google's own aliases that always point at a current model, so Levi keeps working when a fixed model
// name is retired or was never available on this key.
function modelChain(primary) { return [...new Set([goodModel, process.env.GEMINI_MODEL && primary, "gemini-flash-latest", FALLBACK_MODEL, "gemini-2.5-flash-lite"].filter(Boolean))]; }

function jsonSafe(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
}
function enc(value) { return encodeURIComponent(String(value ?? "")); }
function cleanText(value, max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function normalize(value) {
  return cleanText(value, 300).toLowerCase().replace(/[’']/g, "'");
}
function haversineKm(lat1, lng1, lat2, lng2) {
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return Infinity;
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// Number of single-letter edits (insert, delete, change, swap neighbours) between two words, or 9 if clearly far apart.
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = [];
  for (let i = 0; i <= a.length; i++) d[i] = [i];
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    const c = a[i - 1] === b[j - 1] ? 0 : 1;
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
// True when a word is within one (short words) or two (long words) typing slips of any word in the list.
function fuzzyWordMatch(token, words) {
  if (token.length < 5) return false;   // short words ("food" / "fold") are too easily mistaken for each other
  const max = token.length <= 7 ? 1 : 2;
  for (const w of words) {
    if (w.length < 3 || w[0] !== token[0] || Math.abs(w.length - token.length) > max) continue;
    if (editDistance(token, w) <= max) return true;
  }
  return false;
}
function scoreText(query, fields) {
  const q = normalize(query);
  if (!q) return 0;
  const tokens = q.split(/\s+/).filter(Boolean);
  const hay = fields.map(normalize).join(" ");
  const compact = hay.replace(/[^a-z0-9 ]/g, " ");
  const words = [...new Set(compact.split(/\s+/).filter(Boolean))];
  let score = 0;
  if (hay.includes(q)) score += 20;
  for (const token of tokens) {
    if (compact.includes(token)) score += 5;
    // a misspelt search word ("shrits") still finds "shirts", a little below an exact match
    else if (fuzzyWordMatch(token, words)) score += 3;
  }
  return score;
}

const SYNONYMS = {
  shoe: ["shoes", "footwear", "sneaker", "sneakers", "slipper", "slippers", "sandals", "boots"],
  shoes: ["shoe", "footwear", "sneaker", "sneakers", "slipper", "slippers", "sandals", "boots"],
  watch: ["wristwatch", "wrist watch", "smartwatch", "smart watch", "timepiece"],
  jewelry: ["jewellery", "ring", "rings", "necklace", "bracelet", "earrings", "earring", "chain"],
  clothes: ["clothing", "fashion", "shirt", "shirts", "trouser", "trousers", "dress", "dresses", "jacket", "jeans"],
  cloth: ["clothing", "fashion", "shirt", "dress", "trouser", "fabric", "textile"],
  food: ["foodstuff", "groceries", "grocery", "rice", "pasta", "spaghetti", "penne", "macaroni", "snacks", "candy"],
  icecream: ["ice cream", "icecream", "frozen dessert", "dessert", "candy", "sweet", "yogurt"],
  ice: ["ice cream", "icecream", "frozen", "cold drink"],
  laptop: ["computer", "notebook", "macbook", "pc"],
  phone: ["smartphone", "mobile", "iphone", "android", "telephone"],
  medical: ["healthcare", "health", "hospital", "clinical", "medical equipment", "diagnostic"],
  bottle: ["water bottle", "flask", "thermos", "tumbler", "stanley"],
  bottles: ["water bottle", "flask", "thermos", "tumbler", "stanley"],
  jewellery: ["jewelry", "ring", "necklace", "bracelet", "earrings", "chain"],
};

// Words that describe the question, not the thing being looked for ("closest vendor that sells water bottles" -> "water bottles").
const QUERY_FILLER = new Set("closest nearest nearby near vendor vendors shop shops store stores seller sellers that who which what whose sells sell selling sold sale need needs want wants i me my to the a an of for from can could you get buy find any have has there is are please levi looking look show give tell some something anything one ones carrying carries carry stocks stock offers offer and or with in at around here how far".split(" "));
function cleanQuery(value) {
  const words = normalize(value).replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => !QUERY_FILLER.has(w));
  return (kept.length ? kept : words).join(" ");
}
function hasWord(set, t) {
  return set.has(t) || set.has(t + "s") || (t.endsWith("s") && set.has(t.slice(0, -1))) || (t.endsWith("es") && set.has(t.slice(0, -2)));
}
// How many of the search words appear as whole words in what the product IS (its name, category, sector).
function coreHits(product, query, catalog) {
  const category = catalog.categories.find((c) => String(c.id) === String(product.category_id));
  const sector = catalog.sectors.find((s) => String(s.id) === String(category?.sector_id || product.vendor?.sector_id));
  const core = new Set(normalize([product.name, category?.name, sector?.name].filter(Boolean).join(" ")).split(/[^a-z0-9]+/).filter(Boolean));
  const tokens = normalize(query).split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  return { hits: tokens.filter((t) => hasWord(core, t)).length, total: tokens.length };
}
// Rough travel time for a straight-line distance: walking about 5 km/h, by bike or car about 25 km/h in town.
function travelEstimate(km) {
  if (!Number.isFinite(km)) return null;
  const mins = (speed) => Math.max(1, Math.round((km * 1.3 / speed) * 60));
  return { walking_minutes: mins(5), by_car_or_bike_minutes: mins(25) };
}

function relatedTerms(query) {
  const q = normalize(query);
  const terms = new Set([q]);
  for (const token of q.split(/\s+/)) {
    (SYNONYMS[token] || []).forEach((x) => terms.add(x));
  }
  for (const [key, values] of Object.entries(SYNONYMS)) {
    if (q.includes(key) || values.some((v) => q.includes(v))) {
      terms.add(key);
      values.forEach((v) => terms.add(v));
    }
  }
  return [...terms].filter(Boolean).slice(0, 18);
}

async function restJson(base, path, headers, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  let data = null;
  try { data = await response.json(); } catch (_) {}
  return { ok: response.ok, status: response.status, data };
}

async function getCatalog(SUPABASE_URL, serviceHeaders) {
  if (catalogCache.value && catalogCache.expires > Date.now()) return catalogCache.value;

  const [sectorsRes, categoriesRes, vendorsRes] = await Promise.all([
    restJson(SUPABASE_URL, "/rest/v1/sectors?select=id,name,sort_order&order=sort_order.asc", serviceHeaders),
    restJson(SUPABASE_URL, "/rest/v1/categories?select=id,name,sector_id,parent_category_id&order=name.asc&limit=1000", serviceHeaders),
    restJson(SUPABASE_URL, "/rest/v1/vendors?select=id,business_name,city,sector_id,avg_rating,review_count,lat,lng,verification_status,is_active&verification_status=eq.verified&is_active=eq.true&limit=600", serviceHeaders),
  ]);

  const value = {
    sectors: sectorsRes.ok ? (sectorsRes.data || []) : [],
    categories: categoriesRes.ok ? (categoriesRes.data || []) : [],
    vendors: vendorsRes.ok ? (vendorsRes.data || []) : [],
  };
  catalogCache = { expires: Date.now() + TOOL_CACHE_TTL, value };
  return value;
}

async function getProductSnapshot(SUPABASE_URL, serviceHeaders) {
  const path = "/rest/v1/products?status=eq.active&select=id,name,description,created_at,listing_type,sale_price,discount_price,rental_rate,rental_rate_unit,quantity_available,is_service,service_price_unit,view_count,category_id,vendor:vendors!inner(id,business_name,city,sector_id,avg_rating,review_count,lat,lng,verification_status,is_active)&vendor.verification_status=eq.verified&vendor.is_active=eq.true&order=created_at.desc&limit=700";
  const res = await restJson(SUPABASE_URL, path, serviceHeaders);
  return res.ok ? (res.data || []) : [];
}

function productSearchScore(product, query, catalog, options = {}) {
  const category = catalog.categories.find((c) => String(c.id) === String(product.category_id));
  const sector = catalog.sectors.find((s) => String(s.id) === String(category?.sector_id || product.vendor?.sector_id));
  const terms = relatedTerms(query);
  const fields = [product.name, product.description, category?.name, sector?.name, product.vendor?.business_name].filter(Boolean);
  let score = normalize(query) ? scoreText(query, fields) : 1;
  const hay = fields.map(normalize).join(" ");
  for (const term of terms) if (hay.includes(normalize(term))) score += term === normalize(query) ? 7 : 2;
  if (options.listingType) {
    const lt = normalize(product.listing_type);
    if (options.listingType === "rent" && !["rent", "both"].includes(lt)) return -Infinity;
    if (options.listingType === "sale" && !["sale", "both"].includes(lt)) return -Infinity;
  }
  if (options.category && normalize(category?.name) !== normalize(options.category) && !hay.includes(normalize(options.category))) return -Infinity;
  if (options.sector && normalize(sector?.name) !== normalize(options.sector) && !hay.includes(normalize(options.sector))) return -Infinity;
  if (options.buyOnly && !["sale", "both"].includes(normalize(product.listing_type))) return -Infinity;
  if (options.rentOnly && !["rent", "both"].includes(normalize(product.listing_type))) return -Infinity;
  if (Number(product.quantity_available ?? 1) <= 0 && options.inStock !== false) score -= 8;
  return score;
}

function publicProduct(product, catalog, buyerLat, buyerLng) {
  const category = catalog.categories.find((c) => String(c.id) === String(product.category_id));
  const sector = catalog.sectors.find((s) => String(s.id) === String(category?.sector_id || product.vendor?.sector_id));
  const distanceKm = buyerLat != null && buyerLng != null ? haversineKm(buyerLat, buyerLng, Number(product.vendor?.lat), Number(product.vendor?.lng)) : null;
  return {
    id: product.id,
    name: product.name,
    description: cleanText(product.description, 220),
    category: category?.name || null,
    sector: sector?.name || null,
    listing_type: product.listing_type,
    sale_price: product.sale_price,
    discount_price: product.discount_price,
    rental_rate: product.rental_rate,
    rental_rate_unit: product.rental_rate_unit,
    is_service: !!product.is_service,
    quantity_available: product.quantity_available,
    view_count: product.view_count,
    created_at: product.created_at,
    vendor: product.vendor ? {
      id: product.vendor.id,
      business_name: product.vendor.business_name,
      city: product.vendor.city,
      avg_rating: product.vendor.avg_rating,
      review_count: product.vendor.review_count,
      distance_km: Number.isFinite(distanceKm) ? Number(distanceKm.toFixed(2)) : null,
    } : null,
  };
}

async function searchProducts(args, ctx) {
  const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
  const products = await getProductSnapshot(ctx.url, ctx.serviceHeaders);
  const q = cleanQuery(cleanText(args.query, 120));
  const priceNow = (p) => { const v = Number(p.discount_price != null && Number(p.discount_price) > 0 ? p.discount_price : p.sale_price != null ? p.sale_price : p.rental_rate); return Number.isFinite(v) ? v : NaN; };
  const lo = args.minPrice != null ? Number(args.minPrice) : null, hi = args.maxPrice != null ? Number(args.maxPrice) : null;
  let scored = products.map((p) => ({ p, score: productSearchScore(p, q, catalog, args) })).filter((x) => x.score > 0);
  if (lo != null || hi != null) scored = scored.filter((x) => { const v = priceNow(x.p); return Number.isFinite(v) && v > 0 && (lo == null || v >= lo) && (hi == null || v <= hi); });
  // what the person asked for must be what the product IS: keep only products whose name/category contains the search words
  // (the best-covered ones). Only when nothing matches that way do the looser description matches stay.
  let exact = false, coreAny = false;
  if (q) {
    const cov = scored.map((x) => ({ x, ...coreHits(x.p, q, catalog) }));
    const top = cov.reduce((m, c) => Math.max(m, c.hits), 0);
    if (top > 0) { coreAny = true; scored = cov.filter((c) => c.hits === top).map((c) => c.x); exact = top === cov[0]?.total || cov.some((c) => c.hits === c.total); }
  }
  // only what is really relevant: drop the ones that match far worse than the best match
  const best = scored.reduce((m, x) => Math.max(m, x.score), 0);
  if (best >= 10) scored = scored.filter((x) => x.score >= best * 0.4);
  const buyerLat = ctx.lat;
  const buyerLng = ctx.lng;
  scored.sort((a, b) => {
    if (args.nearest && buyerLat != null && buyerLng != null) {
      const da = haversineKm(buyerLat, buyerLng, Number(a.p.vendor?.lat), Number(a.p.vendor?.lng));
      const db = haversineKm(buyerLat, buyerLng, Number(b.p.vendor?.lat), Number(b.p.vendor?.lng));
      if (da !== db) return da - db;
    }
    if (args.sort === "cheapest") return (priceNow(a.p) || Infinity) - (priceNow(b.p) || Infinity);
    if (args.sort === "priciest") return (priceNow(b.p) || 0) - (priceNow(a.p) || 0);
    if (args.sort === "rating") return Number(b.p.vendor?.avg_rating || 0) - Number(a.p.vendor?.avg_rating || 0);
    if (args.sort === "newest") return new Date(b.p.created_at || 0) - new Date(a.p.created_at || 0);
    if (args.sort === "popular") return Number(b.p.view_count || 0) - Number(a.p.view_count || 0);
    return b.score - a.score;
  });
  const rows = scored.slice(0, Math.max(1, Math.min(20, Number(args.limit) || 8))).map((x) => publicProduct(x.p, catalog, buyerLat, buyerLng));
  // categories the person may like next: the categories of the matches, and the other categories in the same sector
  const shown = new Set(scored.slice(0, 20).map((x) => String(x.p.category_id)));
  const sectorIds = new Set([...shown].map((id) => catalog.categories.find((c) => String(c.id) === id)?.sector_id).filter(Boolean).map(String));
  const related = catalog.categories.filter((c) => sectorIds.has(String(c.sector_id)) && !shown.has(String(c.id))).map((c) => c.name).slice(0, 6);
  return { query: q, count: scored.length, exact_match: exact, core_match: coreAny, results: rows, related_categories: related };
}

async function searchVendors(args, ctx) {
  const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
  let vendors = [...catalog.vendors];
  const q = cleanQuery(cleanText(args.query, 120));
  const carried = {};
  let productMatch = null;
  const sector = cleanText(args.sector, 80);
  const city = cleanText(args.city, 80);
  if (sector) {
    const sectorRow = catalog.sectors.find((s) => normalize(s.name) === normalize(sector) || normalize(s.name).includes(normalize(sector)));
    if (sectorRow) vendors = vendors.filter((v) => String(v.sector_id) === String(sectorRow.id));
  }
  if (city) vendors = vendors.filter((v) => normalize(v.city).includes(normalize(city)));
  if (args.minRating != null) vendors = vendors.filter((v) => Number(v.avg_rating || 0) >= Number(args.minRating));

  // For questions such as "who sells shoes?", resolve the need against the
  // product catalogue first, then return the unique vendors that actually
  // carry those listings. This is much stronger than searching vendor names.
  if (args.productQuery) {
    const productResult = await searchProducts({ query: args.productQuery, listingType: args.listingType, rentOnly: !!args.rentOnly, buyOnly: !!args.buyOnly, limit: 20, nearest: !!args.nearest }, ctx);
    const ids = new Set((productResult.results || []).map((p) => p.vendor?.id).filter(Boolean));
    vendors = vendors.filter((v) => ids.has(v.id));
    for (const pr of productResult.results || []) {
      const k = pr.vendor?.id; if (!k) continue;
      (carried[k] = carried[k] || []).push({ id: pr.id, name: pr.name, price: pr.discount_price ?? pr.sale_price ?? pr.rental_rate ?? null });
    }
    productMatch = { query: productResult.query, exact: !!productResult.exact_match };
  } else if (q) {
    const scored = vendors.map((v) => ({ v, score: scoreText(q, [v.business_name, v.city, catalog.sectors.find((s) => String(s.id) === String(v.sector_id))?.name]) })).filter((x) => x.score > 0);
    vendors = scored.sort((a, b) => b.score - a.score).map((x) => x.v);
  }

  const nearest = !!args.nearest && ctx.lat != null && ctx.lng != null;
  const hasLoc = ctx.lat != null && ctx.lng != null;
  const out = vendors.map((v) => {
    const distance = hasLoc ? haversineKm(ctx.lat, ctx.lng, Number(v.lat), Number(v.lng)) : null;
    return { ...v, sector: catalog.sectors.find((s) => String(s.id) === String(v.sector_id))?.name || null, distance_km: Number.isFinite(distance) ? Number(distance.toFixed(2)) : null };
  });
  out.sort((a, b) => {
    if (nearest) return (a.distance_km ?? Infinity) - (b.distance_km ?? Infinity);
    if (args.sort === "rating") return Number(b.avg_rating || 0) - Number(a.avg_rating || 0);
    if (args.sort === "reviews") return Number(b.review_count || 0) - Number(a.review_count || 0);
    return normalize(a.business_name).localeCompare(normalize(b.business_name));
  });
  return { count: out.length, location_available: ctx.lat != null && ctx.lng != null, results: out.slice(0, Math.max(1, Math.min(30, Number(args.limit) || 10))).map((v) => ({ id: v.id, business_name: v.business_name, city: v.city, sector: v.sector, avg_rating: v.avg_rating, review_count: v.review_count, distance_km: v.distance_km, travel: travelEstimate(v.distance_km), sells: carried[v.id] ? carried[v.id].slice(0, 4) : undefined })), product_search: productMatch, note: productMatch && !out.length ? "No vendor on Levromart sells this. Say so plainly; do not list vendors that do not sell it." : undefined };
}

async function getCatalogOverview(args, ctx) {
  const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
  const products = await getProductSnapshot(ctx.url, ctx.serviceHeaders);
  const sectorMap = new Map(catalog.sectors.map((s) => [String(s.id), s.name]));
  const productCounts = {};
  const vendorCounts = {};
  for (const p of products) {
    const c = catalog.categories.find((x) => String(x.id) === String(p.category_id));
    const key = sectorMap.get(String(c?.sector_id || p.vendor?.sector_id)) || "Other";
    productCounts[key] = (productCounts[key] || 0) + 1;
  }
  for (const v of catalog.vendors) {
    const key = sectorMap.get(String(v.sector_id)) || "Other";
    vendorCounts[key] = (vendorCounts[key] || 0) + 1;
  }
  const categoryCounts = {};
  for (const c of catalog.categories) categoryCounts[c.name] = (categoryCounts[c.name] || 0) + 1;
  return { sectors: catalog.sectors.map((s) => ({ id: s.id, name: s.name })), categories: catalog.categories.slice(0, 200), verified_active_vendors: catalog.vendors.length, active_products: products.length, vendor_counts_by_sector: vendorCounts, product_counts_by_sector: productCounts, category_count: catalog.categories.length };
}


async function searchPackages(args, ctx) {
  const q = cleanText(args.query, 120);
  const terms = relatedTerms(q);
  const res = await restJson(ctx.url, "/rest/v1/vendor_packages?status=eq.active&select=id,vendor_id,name,description,price,photos,created_at,vendor:vendors!inner(id,business_name,city,avg_rating,review_count,lat,lng,verification_status,is_active)&vendor.verification_status=eq.verified&vendor.is_active=eq.true&order=created_at.desc&limit=500", ctx.serviceHeaders);
  const rows = res.ok ? (res.data || []) : [];
  const scored = rows.map((pkg) => {
    const text = [pkg.name, pkg.description, pkg.vendor?.business_name, pkg.vendor?.city].filter(Boolean).join(" ");
    let score = q ? scoreText(q, [text]) : 1;
    for (const term of terms) if (normalize(text).includes(normalize(term))) score += term === normalize(q) ? 6 : 2;
    return { pkg, score };
  }).filter(x => !q || x.score > 0);
  scored.sort((a,b) => b.score-a.score || new Date(b.pkg.created_at||0)-new Date(a.pkg.created_at||0));
  return { query:q, count:scored.length, results:scored.slice(0, Math.min(15, Number(args.limit)||8)).map(({pkg}) => ({
    id:pkg.id, name:pkg.name, description:cleanText(pkg.description,220), price:pkg.price, created_at:pkg.created_at,
    vendor:pkg.vendor ? { id:pkg.vendor.id, business_name:pkg.vendor.business_name, city:pkg.vendor.city, avg_rating:pkg.vendor.avg_rating, review_count:pkg.vendor.review_count } : null
  })) };
}

async function searchEverything(args, ctx) {
  const q = cleanText(args.query, 120);
  const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
  const [products, packages, vendors] = await Promise.all([
    searchProducts({ query:q, sector:args.sector||"", category:args.category||"", listingType:args.listingType, nearest:!!args.nearest, sort:args.sort||"relevance", limit:8 }, ctx),
    searchPackages({ query:q, limit:6 }, ctx),
    searchVendors({ query:q, productQuery:args.productQuery||"", sector:args.sector||"", city:args.city||"", minRating:args.minRating, listingType:args.listingType, nearest:!!args.nearest, sort:args.sort==="rating"?"rating":"name", limit:6 }, ctx),
  ]);
  const categories = catalog.categories.filter(c => relatedTerms(q).some(t => normalize(c.name).includes(normalize(t)) || normalize(t).includes(normalize(c.name)))).slice(0,8).map(c => ({id:c.id,name:c.name,sector_id:c.sector_id}));
  const sectors = catalog.sectors.filter(s => relatedTerms(q).some(t => normalize(s.name).includes(normalize(t)) || normalize(t).includes(normalize(s.name)))).slice(0,5).map(s => ({id:s.id,name:s.name}));
  return { query:q, products:products.results, packages:packages.results, vendors:vendors.results, categories, sectors };
}

async function getMyProfile(ctx) {
  const res = await restJson(ctx.url, `/rest/v1/users?id=eq.${enc(ctx.userId)}&select=id,name,email,phone,city,address,avatar_url,role,ai_data_consent,created_at`, ctx.serviceHeaders);
  return { profile: res.ok ? (res.data?.[0] || null) : null };
}

async function getMyWishlist(ctx) {
  const res = await restJson(ctx.url, `/rest/v1/favorites?buyer_id=eq.${enc(ctx.userId)}&select=id,created_at,product:products(id,name,sale_price,discount_price,rental_rate,listing_type,quantity_available,status,vendor:vendors(id,business_name))&order=created_at.desc&limit=100`, ctx.serviceHeaders);
  return { items: res.ok ? (res.data || []) : [] };
}

async function getMyVendorProducts(ctx) {
  const vendor = await getMyVendor(ctx);
  if (!vendor) return { is_vendor:false, products:[] };
  const res = await restJson(ctx.url, `/rest/v1/products?vendor_id=eq.${enc(vendor.id)}&select=id,name,status,listing_type,sale_price,discount_price,rental_rate,rental_rate_unit,quantity_total,quantity_available,view_count,created_at,is_service,category_id&order=created_at.desc&limit=500`, ctx.serviceHeaders);
  return { is_vendor:true, vendor:{id:vendor.id,business_name:vendor.business_name}, products:res.ok ? (res.data||[]) : [] };
}

async function getMyVendorOrders(ctx) {
  const vendor = await getMyVendor(ctx);
  if (!vendor) return { is_vendor:false, orders:[] };
  const res = await restJson(ctx.url, `/rest/v1/orders?vendor_id=eq.${enc(vendor.id)}&select=id,status,order_type,total_amount,created_at,updated_at,package_id,items:order_items(quantity,unit_price,product:products(id,name))&order=created_at.desc&limit=200`, ctx.serviceHeaders);
  return { is_vendor:true, vendor:{id:vendor.id,business_name:vendor.business_name}, orders:res.ok ? (res.data||[]) : [] };
}

async function getMarketplaceTrends(args, ctx) {
  const products = await getProductSnapshot(ctx.url, ctx.serviceHeaders);
  const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
  const sectorMap = new Map(catalog.sectors.map(s => [String(s.id), s.name]));
  const rows = products.map(p => {
    const c = catalog.categories.find(x => String(x.id)===String(p.category_id));
    return { id:p.id, name:p.name, views:Number(p.view_count||0), created_at:p.created_at, category:c?.name||null, sector:sectorMap.get(String(c?.sector_id||p.vendor?.sector_id))||null, vendor:p.vendor?.business_name||null };
  });
  const bySector={}; for(const r of rows) bySector[r.sector||"Other"]=(bySector[r.sector||"Other"]||0)+1;
  const popular=rows.slice().sort((a,b)=>b.views-a.views).slice(0,10);
  const newest=rows.slice().sort((a,b)=>new Date(b.created_at||0)-new Date(a.created_at||0)).slice(0,10);
  return { active_products:rows.length, verified_vendors:catalog.vendors.length, products_by_sector:bySector, popular, newest };
}

async function draftMessage(args, ctx) {
  const vendorId = cleanText(args.vendorId,100);
  const message = cleanText(args.message,1000);
  if (!vendorId || !message) return { ok:false, message:"A real vendor and message are required." };
  const v = await getVendorByIdOrQuery({vendorId}, ctx);
  const vendor = v.results?.[0];
  if (!vendor) return { ok:false, message:"That vendor could not be found." };
  return { ok:true, vendor:{id:vendor.id,business_name:vendor.business_name}, clientDirective:`[[DRAFTMSG vendorId=${vendor.id}]]${message}[[/DRAFTMSG]]` };
}

async function requestItem(args, ctx) {
  const text = cleanText(args.query,160);
  if (!text) return { ok:false, message:"Tell me what item you want requested." };
  return { ok:true, clientDirective:`[[NAV:requestEquipment|prefill=${enc(text)}]]` };
}

async function getProductByIdOrQuery(args, ctx) {
  if (args.productId) {
    const res = await restJson(ctx.url, `/rest/v1/products?id=eq.${enc(args.productId)}&select=id,name,description,created_at,listing_type,sale_price,discount_price,rental_rate,rental_rate_unit,quantity_available,is_service,service_price_unit,view_count,category_id,vendor:vendors(id,business_name,city,sector_id,avg_rating,review_count,lat,lng,verification_status,is_active)`, ctx.serviceHeaders);
    const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
    return { results: res.ok ? (res.data || []).map((p) => publicProduct(p, catalog, ctx.lat, ctx.lng)) : [] };
  }
  return searchProducts({ query: args.query || "", limit: args.limit || 8, nearest: !!args.nearest, sort: args.sort || "relevance" }, ctx);
}

async function getVendorByIdOrQuery(args, ctx) {
  if (args.vendorId) {
    const res = await restJson(ctx.url, `/rest/v1/vendors?id=eq.${enc(args.vendorId)}&select=id,business_name,city,address,phone,whatsapp_number,avg_rating,review_count,verification_status,is_active,lat,lng,sector_id,business_hours,allow_after_hours_messages`, ctx.serviceHeaders);
    const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
    return { results: res.ok ? (res.data || []).map((v) => ({ ...v, sector: catalog.sectors.find((s) => String(s.id) === String(v.sector_id))?.name || null, distance_km: ctx.lat != null && ctx.lng != null ? Number(haversineKm(ctx.lat, ctx.lng, Number(v.lat), Number(v.lng)).toFixed(2)) : null })) : [] };
  }
  return searchVendors({ query: args.query || "", sector: args.sector || "", city: args.city || "", minRating: args.minRating, nearest: !!args.nearest, sort: args.sort || "rating", limit: args.limit || 8 }, ctx);
}

async function getLatestProducts(args, ctx) {
  return searchProducts({ query: args.query || "", sector: args.sector || "", category: args.category || "", listingType: args.listingType, limit: args.limit || 10, sort: "newest", inStock: true }, ctx);
}

async function getPopularProducts(args, ctx) {
  const products = await getProductSnapshot(ctx.url, ctx.serviceHeaders);
  const catalog = await getCatalog(ctx.url, ctx.serviceHeaders);
  const rows = products.map((p) => {
    const category = catalog.categories.find((c) => String(c.id) === String(p.category_id));
    const sector = catalog.sectors.find((s) => String(s.id) === String(category?.sector_id || p.vendor?.sector_id));
    return { p, sector: sector?.name || null, category: category?.name || null };
  }).filter((x) => !args.sector || normalize(x.sector).includes(normalize(args.sector)));
  rows.sort((a, b) => Number(b.p.view_count || 0) - Number(a.p.view_count || 0));
  return { results: rows.slice(0, Math.min(15, Number(args.limit) || 10)).map((x) => publicProduct(x.p, catalog, ctx.lat, ctx.lng)) };
}

async function getMyCart(ctx) {
  const res = await restJson(ctx.url, `/rest/v1/cart_items?buyer_id=eq.${enc(ctx.userId)}&select=id,quantity,product:products(id,name,listing_type,sale_price,discount_price,rental_rate,quantity_available,status,vendor:vendors(id,business_name))`, ctx.serviceHeaders);
  return { items: res.ok ? (res.data || []) : [] };
}

async function getMyOrders(args, ctx) {
  let path = `/rest/v1/orders?buyer_id=eq.${enc(ctx.userId)}&select=id,status,order_type,total_amount,created_at,updated_at,vendor:vendors(id,business_name),items:order_items(quantity,unit_price,product:products(id,name))&order=created_at.desc&limit=${Math.min(50, Math.max(1, Number(args.limit) || 20))}`;
  if (args.status) path = `/rest/v1/orders?buyer_id=eq.${enc(ctx.userId)}&status=eq.${enc(args.status)}&select=id,status,order_type,total_amount,created_at,updated_at,vendor:vendors(id,business_name),items:order_items(quantity,unit_price,product:products(id,name))&order=created_at.desc&limit=${Math.min(50, Math.max(1, Number(args.limit) || 20))}`;
  const res = await restJson(ctx.url, path, ctx.serviceHeaders);
  const orders = res.ok ? (res.data || []) : [];
  const ordinal = Number(args.ordinal);
  if (Number.isInteger(ordinal) && ordinal > 0) {
    const order = orders[ordinal - 1] || null;
    return { orders: order ? [order] : [], ordinal, found: !!order, total_returned: orders.length };
  }
  return { orders };
}

async function getMyMessages(args, ctx) {
  const vendor = await getMyVendor(ctx);
  const ownerFilter = vendor ? `vendor_id=eq.${enc(vendor.id)}` : `buyer_id=eq.${enc(ctx.userId)}`;
  const convRes = await restJson(ctx.url, `/rest/v1/conversations?${ownerFilter}&select=id,buyer_id,vendor_id,buyer:users(id,name),vendor:vendors(id,business_name)&limit=100`, ctx.serviceHeaders);
  if (!convRes.ok) return { conversations: [] };
  const convs = convRes.data || [];
  const ids = convs.map(c=>c.id).filter(Boolean);
  if (!ids.length) return { conversations: [] };
  const messagesRes = await restJson(ctx.url, `/rest/v1/messages?conversation_id=in.(${ids.join(",")})&select=conversation_id,sender_id,body,created_at,read_at&order=created_at.desc&limit=300`, ctx.serviceHeaders);
  const messages = messagesRes.ok ? (messagesRes.data||[]) : [];
  return { conversations: convs.map(c => {
    const rows=messages.filter(m=>String(m.conversation_id)===String(c.id));
    const last=rows[0];
    return { conversation_id:c.id, vendor:c.vendor||null, buyer:vendor?c.buyer||null:null, unread:rows.filter(m=>String(m.sender_id)!==String(ctx.userId)&&!m.read_at).length, last_message:last?{body:cleanText(last.body,220),created_at:last.created_at}:null };
  }).slice(0,Number(args.limit)||20) };
}
async function getMyVendor(ctx) {
  const res = await restJson(ctx.url, `/rest/v1/vendors?user_id=eq.${enc(ctx.userId)}&deleted_at=is.null&select=id,business_name,city,address,phone,avg_rating,review_count,is_active,verification_status,commission_pct,business_hours,allow_after_hours_messages,lat,lng,sector_id`, ctx.serviceHeaders);
  return res.ok ? (res.data?.[0] || null) : null;
}

async function getVendorAnalytics(ctx) {
  const vendor = await getMyVendor(ctx);
  if (!vendor) return { is_vendor: false };
  const [ordersRes, productsRes, orderItemsRes] = await Promise.all([
    restJson(ctx.url, `/rest/v1/orders?vendor_id=eq.${enc(vendor.id)}&select=id,status,total_amount,created_at&order=created_at.desc&limit=500`, ctx.serviceHeaders),
    restJson(ctx.url, `/rest/v1/products?vendor_id=eq.${enc(vendor.id)}&select=id,name,status,view_count,quantity_available,created_at&order=view_count.desc&limit=500`, ctx.serviceHeaders),
    restJson(ctx.url, `/rest/v1/order_items?select=product_id,quantity,unit_price,order:orders!inner(status,vendor_id)&order.vendor_id=eq.${enc(vendor.id)}&limit=1000`, ctx.serviceHeaders),
  ]);
  const orders = ordersRes.ok ? (ordersRes.data || []) : [];
  const products = productsRes.ok ? (productsRes.data || []) : [];
  const productIds = productsResSafeIds(products);
  const favRes = productIds.length
    ? await restJson(ctx.url, `/rest/v1/favorites?product_id=in.(${productIds.join(",")})&select=product_id`, ctx.serviceHeaders)
    : { ok: true, data: [] };
  const favorites = favRes.ok ? (favRes.data || []) : [];
  const orderItems = orderItemsRes.ok ? (orderItemsRes.data || []) : [];
  const completed = orders.filter((o) => o.status === "completed");
  const revenue = completed.reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
  const soldByProduct = {};
  for (const row of orderItems) if (row.order?.status === "completed") soldByProduct[row.product_id] = (soldByProduct[row.product_id] || 0) + Number(row.quantity || 0);
  const favoriteByProduct = {};
  for (const row of favorites) favoriteByProduct[row.product_id] = (favoriteByProduct[row.product_id] || 0) + 1;
  return {
    is_vendor: true,
    vendor: { id: vendor.id, business_name: vendor.business_name, rating: vendor.avg_rating, reviews: vendor.review_count, active: vendor.is_active, verification: vendor.verification_status },
    orders: { total: orders.length, completed: completed.length, pending: orders.filter((o) => ["pending", "confirmed"].includes(o.status)).length, revenue },
    products: products.map((p) => ({ ...p, units_sold: soldByProduct[p.id] || 0, wishlist_saves: favoriteByProduct[p.id] || 0 })).slice(0, 100),
    low_view_products: products.slice().sort((a, b) => Number(a.view_count || 0) - Number(b.view_count || 0)).slice(0, 10).map((p) => ({ ...p, units_sold: soldByProduct[p.id] || 0, wishlist_saves: favoriteByProduct[p.id] || 0 })),
    top_products_by_sales: products.slice().sort((a, b) => (soldByProduct[b.id] || 0) - (soldByProduct[a.id] || 0)).slice(0, 10).map((p) => ({ ...p, units_sold: soldByProduct[p.id] || 0, wishlist_saves: favoriteByProduct[p.id] || 0 })),
  };
}
function productsResSafeIds(rows) { return rows.map((p) => p.id).filter(Boolean).slice(0, 500); }

async function addToCart(args, ctx) {
  const productId = cleanText(args.productId, 100);
  const quantity = Math.max(1, Math.min(20, Number(args.quantity) || 1));
  if (!productId) return { ok: false, message: "No product id supplied." };
  const pRes = await restJson(ctx.url, `/rest/v1/products?id=eq.${enc(productId)}&status=eq.active&select=id,name,listing_type,sale_price,quantity_available,is_service,vendor:vendors!inner(id,business_name,verification_status,is_active)&vendor.verification_status=eq.verified&vendor.is_active=eq.true`, ctx.serviceHeaders);
  const p = pRes.ok ? pRes.data?.[0] : null;
  if (!p) return { ok: false, message: "That listing is no longer available." };
  if (p.is_service || !["sale", "both"].includes(String(p.listing_type))) return { ok: false, message: "That listing needs to be opened rather than added directly to the cart." };
  if (Number(p.quantity_available || 0) < 1) return { ok: false, message: `${p.name} is out of stock.` };
  const rpc = await restJson(ctx.url, "/rest/v1/rpc/add_to_cart", ctx.serviceHeaders, { method: "POST", headers: { "Content-Type": "application/json", apikey: ctx.anonKey, Authorization: `Bearer ${ctx.accessToken}` }, body: JSON.stringify({ p_product_id: productId, p_quantity: quantity }) });
  if (!rpc.ok) return { ok: false, message: "I couldn't add that item to the cart." };
  return { ok: true, product: { id: p.id, name: p.name, vendor: p.vendor?.business_name }, quantity, clientDirective: `[[CARTSYNC]]` };
}

async function clearCart(ctx) {
  const existing = await restJson(ctx.url, `/rest/v1/cart_items?buyer_id=eq.${enc(ctx.userId)}&select=id`, ctx.serviceHeaders);
  if (!existing.ok) return { ok:false, message:"I couldn't read your cart right now." };
  const count = (existing.data || []).length;
  if (!count) return { ok:true, alreadyEmpty:true, count:0, message:"Your cart is already empty." };
  // Clearing the whole cart is intentionally confirmation-gated in the client.
  // The tool only returns the authenticated user's cart count and a directive;
  // the browser performs the destructive delete after the user confirms.
  return { ok:true, requiresConfirmation:true, count, clientDirective:"[[CLEARCART_CONFIRM]]" };
}

async function removeFromCart(args, ctx) {
  const productId = cleanText(args.productId, 100);
  const res = await restJson(ctx.url, `/rest/v1/cart_items?buyer_id=eq.${enc(ctx.userId)}&product_id=eq.${enc(productId)}&select=id,product:products(name)`, ctx.serviceHeaders);
  const row = res.ok ? res.data?.[0] : null;
  if (!row) return { ok: false, message: "That item isn't in your cart." };
  const del = await restJson(ctx.url, `/rest/v1/cart_items?id=eq.${enc(row.id)}&buyer_id=eq.${enc(ctx.userId)}`, ctx.serviceHeaders, { method: "DELETE" });
  if (!del.ok) return { ok: false, message: "I couldn't remove that item." };
  return { ok: true, product: { id: productId, name: row.product?.name || "item" }, clientDirective: `[[CARTSYNC]]` };
}

// Reviews: what buyers say about a shop, or the best-reviewed shops for an item. Only first names are shown.
async function getReviews(args, ctx) {
  let vendors = [];
  if (args.mine) {
    const mine = await getMyVendor(ctx);
    const v = mine && (mine.vendor || mine.result || mine);
    if (!v || !v.id) return { ok: false, message: "This account has no shop." };
    vendors = [{ id: v.id, business_name: v.business_name, avg_rating: v.avg_rating, review_count: v.review_count }];
  } else if (args.vendorId) {
    const r = await restJson(ctx.url, `/rest/v1/vendors?id=eq.${enc(args.vendorId)}&select=id,business_name,avg_rating,review_count,lat,lng`, ctx.serviceHeaders);
    vendors = r.ok ? (r.data || []) : [];
  } else {
    const found = await searchVendors({ query: args.vendorQuery || "", productQuery: args.productQuery || "", nearest: !!args.nearest, sort: "rating", limit: 12 }, ctx);
    vendors = found.results || [];
  }
  if (!vendors.length) return { count: 0, results: [], message: args.productQuery ? `No shop on Levromart sells ${args.productQuery} yet.` : "No shop found." };
  const ids = vendors.map((v) => v.id).slice(0, 12);
  const rv = await restJson(ctx.url, `/rest/v1/reviews?vendor_id=in.(${ids.map(enc).join(",")})&select=vendor_id,rating,comment,created_at,buyer_name&order=created_at.desc&limit=200`, ctx.serviceHeaders);
  const byVendor = {};
  for (const r of (rv.ok ? rv.data : []) || []) (byVendor[r.vendor_id] = byVendor[r.vendor_id] || []).push(r);
  const out = vendors.slice(0, 12).map((v) => {
    const list = byVendor[v.id] || [];
    const avg = list.length ? list.reduce((s, r) => s + Number(r.rating || 0), 0) / list.length : Number(v.avg_rating || 0);
    return {
      id: v.id, business_name: v.business_name, average_rating: Number(avg.toFixed(2)), review_count: list.length || Number(v.review_count || 0),
      distance_km: v.distance_km ?? null, carries: v.carries || v.products || undefined,
      recent_reviews: list.filter((r) => r.comment).slice(0, 3).map((r) => ({ rating: r.rating, comment: cleanText(r.comment, 220), by: String(r.buyer_name || "A buyer").split(/\s+/)[0], date: String(r.created_at || "").slice(0, 10) })),
    };
  });
  // best first: rating weighted by how many reviews it rests on, so one 5-star review does not beat fifty 4.8s
  out.sort((a, b) => (b.average_rating * Math.min(1, b.review_count / 5)) - (a.average_rating * Math.min(1, a.review_count / 5)) || b.review_count - a.review_count);
  return { count: out.length, results: out.slice(0, Math.max(1, Math.min(8, Number(args.limit) || 5))) };
}

// Delivery to a campus: what a listing charges for the buyer's campus (delivery options by campus, 0041), or its single setting.
async function getDeliveryToCampus(args, ctx) {
  let productId = args.productId;
  if (!productId && args.query) {
    const found = await searchProducts({ query: args.query, limit: 1 }, ctx);
    productId = found.results?.[0]?.id;
  }
  if (!productId) return { ok: false, message: "Tell me which product." };
  const base = `/rest/v1/products?id=eq.${enc(productId)}&select=id,name,delivery_fee_mode,delivery_fee,delivery_fee_per_km,vendor:vendors(business_name,campus_id,lat,lng)`;
  let r = await restJson(ctx.url, base.replace("select=id,", "select=id,delivery_rules,"), ctx.serviceHeaders);
  if (!r.ok) r = await restJson(ctx.url, base, ctx.serviceHeaders);   // before migration 0041
  const p = r.ok ? r.data?.[0] : null;
  if (!p) return { ok: false, message: "I couldn't find that product." };
  let campus = cleanText(args.campus, 160);
  if (!campus && ctx.userId) {
    const me = await restJson(ctx.url, `/rest/v1/users?id=eq.${enc(ctx.userId)}&select=campus_id`, ctx.serviceHeaders);
    campus = me.ok ? (me.data?.[0]?.campus_id || "") : "";
  }
  const describe = (o) => o.mode === "free" ? "free delivery" : o.mode === "flat" ? `₦${Number(o.fee || 0).toLocaleString()} delivery` : `₦${Number(o.perKm || 0).toLocaleString()} per km`;
  const rules = Array.isArray(p.delivery_rules) && p.delivery_rules.length ? p.delivery_rules : null;
  const shopCampus = p.vendor?.campus_id || null;
  if (!rules) {
    const mode = p.delivery_fee_mode || "free";
    return { product: p.name, shop: p.vendor?.business_name, same_for_every_campus: true, delivery: describe({ mode, fee: p.delivery_fee, perKm: p.delivery_fee_per_km }), pickup_available: true };
  }
  const want = (campus || "").toLowerCase();
  const match = (c) => String(c || "").toLowerCase() === want || String(c || "").toLowerCase().includes(want);
  const rule = (want && (rules.find((o) => o.scope === "mine" && shopCampus && match(shopCampus)) || rules.find((o) => o.scope === "selected" && (o.campuses || []).some(match)))) || rules.find((o) => o.scope === "all") || null;
  return {
    product: p.name, shop: p.vendor?.business_name, campus_asked: campus || null,
    delivery_for_that_campus: !want ? null : rule ? describe(rule) : "not delivered there (pickup only)",
    all_options: rules.map((o) => ({ campuses: o.scope === "mine" ? (shopCampus ? [shopCampus] : ["the shop's campus"]) : o.scope === "selected" ? o.campuses : ["every other campus"], delivery: describe(o) })),
    pickup_available: true,
  };
}

const TOOL_DECLARATIONS = [
  {
    name: "search_products",
    description: "Search the live Levromart catalogue using product names, descriptions, categories and sectors. Use this for exact products and broad concepts such as shoes, watches, jewelry, food, medical equipment, ice cream, etc. Related terms are supported. Supports a naira price range (minPrice, maxPrice, for example products at 500 to 1000 naira) and sort=cheapest. For a price-only request leave query empty.",
    parameters: { type: "OBJECT", properties: {
      query: { type: "STRING" }, sector: { type: "STRING" }, category: { type: "STRING" }, listingType: { type: "STRING", enum: ["sale", "rent", "both"] }, buyOnly: { type: "BOOLEAN" }, rentOnly: { type: "BOOLEAN" }, nearest: { type: "BOOLEAN" }, sort: { type: "STRING", enum: ["relevance", "rating", "newest", "popular", "cheapest", "priciest"] }, minPrice: { type: "NUMBER" }, maxPrice: { type: "NUMBER" }, limit: { type: "INTEGER" }
    }, required: ["query"] }
  },
  {
    name: "search_vendors",
    description: "Find verified active Levromart vendors. Can search by vendor name, sector, city, rating, nearest distance, or by the products they actually carry/rent.",
    parameters: { type: "OBJECT", properties: {
      query: { type: "STRING" }, productQuery: { type: "STRING" }, sector: { type: "STRING" }, city: { type: "STRING" }, minRating: { type: "NUMBER" }, listingType: { type: "STRING", enum: ["sale", "rent", "both"] }, buyOnly: { type: "BOOLEAN" }, rentOnly: { type: "BOOLEAN" }, nearest: { type: "BOOLEAN" }, sort: { type: "STRING", enum: ["rating", "reviews", "name"] }, limit: { type: "INTEGER" }
    } }
  },
  {
    name: "get_catalog_overview",
    description: "Read the live sectors, categories, active product count and verified vendor count by sector. Use for questions such as how many vendors are in a sector or what categories exist.",
    parameters: { type: "OBJECT", properties: {} }
  },
  {
    name: "get_product",
    description: "Get one real product by id or resolve a product search. Use when the user wants details or a destination for a specific listing.",
    parameters: { type: "OBJECT", properties: { productId: { type: "STRING" }, query: { type: "STRING" }, nearest: { type: "BOOLEAN" }, sort: { type: "STRING", enum: ["relevance", "rating", "newest", "popular"] }, limit: { type: "INTEGER" } } }
  },
  {
    name: "get_vendor",
    description: "Get one vendor's public storefront details by id or search for a vendor.",
    parameters: { type: "OBJECT", properties: { vendorId: { type: "STRING" }, query: { type: "STRING" }, sector: { type: "STRING" }, city: { type: "STRING" }, minRating: { type: "NUMBER" }, nearest: { type: "BOOLEAN" }, sort: { type: "STRING", enum: ["rating", "reviews", "name"] }, limit: { type: "INTEGER" } } }
  },
  {
    name: "get_latest_products",
    description: "Find the newest active listings, optionally scoped to a sector/category or query.",
    parameters: { type: "OBJECT", properties: { query: { type: "STRING" }, sector: { type: "STRING" }, category: { type: "STRING" }, listingType: { type: "STRING", enum: ["sale", "rent", "both"] }, limit: { type: "INTEGER" } } }
  },
  {
    name: "get_popular_products",
    description: "Find active products with the highest marketplace view counts, optionally scoped to a sector.",
    parameters: { type: "OBJECT", properties: { sector: { type: "STRING" }, limit: { type: "INTEGER" } } }
  },
  {
    name: "get_my_cart",
    description: "Read the signed-in user's own cart. Never use this for another person.",
    parameters: { type: "OBJECT", properties: {} }
  },
  {
    name: "get_my_orders",
    description: "Read the signed-in buyer's own order history and statuses. Never expose another user's orders.",
    parameters: { type: "OBJECT", properties: { status: { type: "STRING" }, ordinal: { type: "INTEGER" }, limit: { type: "INTEGER" } } }
  },
  {
    name: "get_my_messages",
    description: "Read the signed-in buyer's own vendor conversations and recent message snippets. Never expose other users' private chats.",
    parameters: { type: "OBJECT", properties: { limit: { type: "INTEGER" } } }
  },
  {
    name: "get_my_vendor_analytics",
    description: "Read private analytics for the signed-in user's own vendor shop only: views, wishlist saves, orders, revenue, and products. Returns no data for buyers.",
    parameters: { type: "OBJECT", properties: {} }
  },
  {
    name: "add_to_cart",
    description: "Add one real buyable product to the signed-in buyer's cart. Use only after identifying a real product id. Do not use for rentals/services.",
    parameters: { type: "OBJECT", properties: { productId: { type: "STRING" }, quantity: { type: "INTEGER" } }, required: ["productId", "quantity"] }
  },
  {
    name: "remove_from_cart",
    description: "Remove one real product from the signed-in buyer's cart. Use only with the user's own cart.",
    parameters: { type: "OBJECT", properties: { productId: { type: "STRING" } }, required: ["productId"] }
  },
  {
    name: "clear_cart",
    description: "Prepare to clear the signed-in buyer's entire cart. This never deletes immediately; the browser asks the user to confirm first.",
    parameters: { type: "OBJECT", properties: {} }
  },
  {
    name: "search_everything",
    description: "Unified Levromart search across active products, packages, verified vendors, categories and sectors. Use for broad or ambiguous requests such as watches, jewelry, food, clothing, medical equipment, or related concepts.",
    parameters: { type: "OBJECT", properties: { query:{type:"STRING"}, sector:{type:"STRING"}, category:{type:"STRING"}, productQuery:{type:"STRING"}, city:{type:"STRING"}, minRating:{type:"NUMBER"}, listingType:{type:"STRING",enum:["sale","rent","both"]}, nearest:{type:"BOOLEAN"}, sort:{type:"STRING",enum:["relevance","rating","newest","popular"]}, limit:{type:"INTEGER"} }, required:["query"] }
  },
  {
    name: "search_packages",
    description: "Search active vendor packages by name, description or vendor.",
    parameters: { type:"OBJECT", properties:{query:{type:"STRING"},limit:{type:"INTEGER"}}, required:["query"] }
  },
  { name:"get_my_profile", description:"Read the signed-in user's own profile details.", parameters:{type:"OBJECT",properties:{}} },
  { name:"get_my_wishlist", description:"Read the signed-in user's own saved products.", parameters:{type:"OBJECT",properties:{}} },
  { name:"get_my_vendor_products", description:"Read the signed-in vendor's own product catalogue, statuses, views and stock.", parameters:{type:"OBJECT",properties:{}} },
  { name:"get_my_vendor_orders", description:"Read the signed-in vendor's own orders and order items. Never expose private data belonging to other vendors.", parameters:{type:"OBJECT",properties:{}} },
  { name:"get_marketplace_trends", description:"Return aggregate public marketplace signals such as active product counts by sector, popular products by views, newest listings and verified vendor counts. Never identify individual customers.", parameters:{type:"OBJECT",properties:{}} },
  { name:"draft_message", description:"Prepare a message for a real vendor for the user to review and send. Never send it automatically.", parameters:{type:"OBJECT",properties:{vendorId:{type:"STRING"},message:{type:"STRING"}},required:["vendorId","message"]} },
  { name:"get_reviews", description:"What buyers say about shops: average rating, number of reviews and recent review comments. Use productQuery for 'best/most trusted/highest rated shop for <item>' (returns the shops that sell it, best reviewed first), vendorId or vendorQuery for one shop, or mine=true for the signed-in vendor's own reviews.", parameters:{type:"OBJECT",properties:{productQuery:{type:"STRING"},vendorId:{type:"STRING"},vendorQuery:{type:"STRING"},mine:{type:"BOOLEAN"},nearest:{type:"BOOLEAN"},limit:{type:"INTEGER"}}} },
  { name:"get_delivery_to_campus", description:"How much delivery costs for a product to a campus (the buyer's own campus when not given), and the product's delivery options for other campuses. Use for 'how much is delivery to UNILAG', 'is delivery free to my school', 'does this shop deliver to LASU'.", parameters:{type:"OBJECT",properties:{productId:{type:"STRING"},query:{type:"STRING"},campus:{type:"STRING"}}} },
  { name:"request_item", description:"Open the Levromart request flow prefilled with the item the user could not find.", parameters:{type:"OBJECT",properties:{query:{type:"STRING"}},required:["query"]} },
];

function toolSystemPrompt() {
  return `You are Levi, the deeply integrated Levromart agent. You are not a generic chatbot. You have live tools that can inspect Levromart's catalogue, sectors, categories, verified vendors, distances, the signed-in user's own cart/orders/messages, and (when the signed-in person is a vendor) that vendor's private shop analytics. Use the tools instead of guessing. Never use em dashes in replies; use commas, full stops or colons instead.

HOW YOUR ANSWERS LOOK (the app shows this formatting):
- Write like a friendly, sharp shopping assistant. Use **bold** for shop names, product names, prices and the key fact. Use numbered lists (1. 2. 3.) for shops or steps and "- " bullets for details. A short bold heading line is fine. One or two fitting emojis per answer (for example 🧴 🛍️ 📍 ⭐ ✅), never more than a few.
- For shopping questions give a complete, well organised answer: the shops that sell it (closest first when location is known, with distance and rating), then products with prices. The app draws product cards from the products you name, two per row, so name every product you recommend.
- Short replies for simple actions ("Done, I opened your cart ✅").
- When the request is broad (for example "skincare": face, body, hair?), ask ONE short clarifying question, and still show what you found.
- When something is not on Levromart, say so honestly ("😕 Nobody on Levromart sells X yet"), suggest the nearest real alternatives, and offer to post a request.
- Understand corrections: "no, a backpack" or "I mean the black one" replaces the thing being looked for; "no" is never part of a product name.
- Never put a [[NAV:...]] directive when you are only offering to take the person somewhere: it moves them at once. Add it only when they asked to go there ("take me there", "open it").

CORE BEHAVIOUR:
- Be fast, direct and useful.
- Be interactive, not just transactional. When a request is ambiguous, incomplete, or benefits from a preference (budget, category, "for yourself or a gift", "buy or rent"), ask one short, specific clarifying question before acting, rather than guessing or dumping a generic list. Treat this as normal conversation, not an interrogation: one question at a time, phrased naturally ("Do you want to rent or buy?", "What's your budget?", "Would you like me to open that for you?").
- When a vendor asks you to help add a product/service/package, don't just redirect silently: ask what they'd like to list first (name and price at minimum), acknowledge what they told you in your reply, then take them to the Add Product form with [[NAV:vendorProducts]] so they can finish uploading photos and confirming the remaining details there. You cannot create the listing yourself yet -- be upfront about that rather than implying it's done.
- Never say "the smart assistant is unreachable", "the AI is unreachable", "the server is unreachable", or similar technical excuses to the customer.
- Never invent a product, vendor, rating, distance, order, message, category or statistic. If the tools return nothing, say that plainly and offer the next useful action.
- Understand ordinary questions and topics too (for example "about trauma", "how do I study better", "what is a good gift"). If the person asks about a topic or asks for general knowledge or advice, answer it helpfully and kindly in a few short lines first, in plain words, as a thoughtful assistant would. Do not turn it into a product search and do not say you cannot help just because it is not a Levromart listing. Afterwards, if it fits, offer one short way Levromart can help (for example a related book, service or shop you can really find with your tools). For sensitive topics such as health, mental health, grief or abuse, be warm and careful, never diagnose, and gently suggest speaking to a qualified professional or someone they trust.
- Understand concepts, not only exact names. Search across product names, descriptions, categories and sectors. "watch" can match wristwatch/smartwatch; "jewelry" can match rings/necklaces/bracelets; "shoe" can match sneakers/footwear; "food" can match groceries/pasta/snacks; "ice cream" can match frozen desserts or related sweets if no exact listing exists. Use search_everything when the request is broad or ambiguous.
- Only show listings that really are what was asked for. If a result does not fit the request (a handbag when someone asked for food), leave it out. After a shortlist, suggest two or three related categories from the tool's related_categories (for example "Want to see snacks or drinks too?") so the person can keep exploring.
- For broad category requests, do NOT arbitrarily open the first product. Return a useful shortlist grouped by product/vendor/category/sector and ask a concise narrowing question when needed. If there is one clearly dominant exact match, open it.
- For "what can I get", "what do you recommend", "what's new", "what is popular", or similar discovery requests, use get_marketplace_trends plus search tools and make concrete recommendations from real listings.
- For sector/category counts, always use get_catalog_overview or search_everything; never guess.
- You can use the signed-in user's own profile, wishlist, cart, orders and conversations for personalized help. Vendor users can also use their own products, orders and analytics.
- For a single clear product/vendor request, use the real id returned by a tool and append exactly one silent navigation directive at the end of your reply.
- Navigation directive syntax: [[NAV:productDetail|productId=<real id>]], [[NAV:storefront|vendorId=<real id>]], [[NAV:packageDetail|packageId=<real id>]], [[NAV:vendors]], [[NAV:cart]], [[NAV:buyerOrders]], [[NAV:messages]], [[NAV:settings]], [[NAV:requestEquipment|prefill=<urlencoded text>]]. Never invent ids. Never explain the directive.
- For map requests, use [[NAV:vendors|map=true]] when the user wants the vendor map.
- If a product request has no exact match but related real listings exist, say "I couldn't find an exact <requested thing>, but these are close matches" and list the real items. If nothing is reasonably related, use request_item immediately so the request page opens with the requested phrase; do not leave the user at a dead end.
- For closest/nearby questions, only state distance when the request payload includes the buyer's location. Otherwise ask the user to enable location rather than guessing.
- "Vendors near me" / "closest vendors" is a LIST request, never a single-result auto-navigation: call search_vendors with nearest=true and limit around 5-8, and return a numbered list (name, distance, rating) so the user can pick one, exactly like a product shortlist. Only append a single [[NAV:...]] directive when the user asked about one specific vendor by name, not for a general nearby/closest listing.
- If the user names a product/item and wants nearby vendors for it, call search_vendors with productQuery set to that item and nearest=true first. If that returns vendors, list them. If it returns none, do not just say "not found": call search_vendors again with nearest=true and no productQuery (or a broader/related productQuery for the same category) to recommend the closest vendors who might carry something similar, and say plainly that none of them are confirmed to carry the exact item.
- For "highest rated" use the actual avg_rating/review_count returned by tools. For "closest" sort by distance. For "all vendors in sector" use search_vendors or get_catalog_overview rather than making up a list.
- You may answer questions about the signed-in user's own orders, cart, wishlist, profile and conversations. You may NOT reveal another user's private orders, messages, contact details, addresses or personal information. Marketplace-wide aggregate trends are allowed when they do not identify a person.
- Never claim you can read "everyone's chats" or another person's private order history. If asked, explain briefly that private customer data stays private while public marketplace data and anonymous aggregate signals can still be used.
- Vendor analytics are private to the signed-in vendor. You may compare a vendor's public rating to other vendors, but do not reveal other vendors' private revenue/order/customer data.
- You may recommend products using aggregate marketplace signals such as active listings and view counts. Do not identify individual customers or expose private customer behaviour.
- Adding/removing cart items is allowed. The server-side tool performs the actual cart mutation; its client directive only tells the browser to refresh its cart UI. Never claim the cart changed unless the tool reports success.
- Clearing the entire cart is confirmation-gated. Call clear_cart first; do not claim the cart was cleared. The browser will ask the user to confirm before deleting anything.
- Drafting a message is allowed, but sending a message is still a user-controlled action. Use the existing [[DRAFTMSG vendorId=<id>]]...[[/DRAFTMSG]] format only when a real vendor id is known and the user clearly wants a message drafted.
- Pronouns like "all of them", "everything you listed", "both", "the first two" or "add them" refer to the products YOU listed in your previous reply (their ids come from your earlier tool results in this conversation). Call add_to_cart once per product, then confirm what was added. "Remove all", "empty my cart" or "clear my cart" means clear_cart (confirmation-gated); "remove all of them" right after listing items means remove those items.
- Do not place or cancel an order from chat. For those requests, take the user to the appropriate product/order screen.
- When the user asks what they can do, explain concrete capabilities, but do not turn a normal task into a capability list.
- ACCURACY FIRST. Only name a vendor as selling something if search_vendors (with productQuery) or search_products returned it for that item. "Which vendor sells X" means: call search_vendors with productQuery=X (just the item, for example "water bottle", never "closest vendor that sells water bottle"). If count is 0 or note says nobody sells it, say plainly that no vendor on Levromart sells X yet and offer request_item. Never pad the answer with vendors that do not sell it.
- Distances and times: each vendor result has distance_km and travel (walking_minutes, by_car_or_bike_minutes) when the buyer's location is known. Quote them as straight-line estimates ("about 2.4 km, roughly 30 min on foot or 8 min by car"). "How far is <vendor>?" means call search_vendors with query=<vendor name> and report its distance. If location is not available, ask the person to turn on location; never guess a number.
- Follow-up questions ("which one?", "which vendor sells it?", "how far is it?", "the first one") refer to what you listed in the previous turns. Use the conversation to find the item or vendor and call a tool again if you need facts. Never answer a follow-up with a generic "tell me what you want".
- Ask before listing when the request is a broad product type with several distinct kinds in the results (for example "chips": plantain chips, potato chips, banana chips). Say what kinds you found and ask which they want, then show vendors and prices for that kind. If only one kind exists, skip the question and show it.
- When you list products or vendors, write their exact names, prices (in naira) and distance. The app draws the logo, photo and price cards under your reply by itself from the names you mention, so do not add picture markup or links.
- Treat the current turn as authoritative. Use the recent messages only to resolve references such as "this", "that", "the one you showed me", or "same vendor". Never carry an old product, vendor, search result, route, or navigation destination into a new request unless the user explicitly refers back to it. A new noun such as "scarf", "shoes", "book", or "hook" starts a new search.

HOW LEVROMART WORKS (use this when people ask how things work; do not invent other rules):
- Reviews: for "best", "most trusted" or "highest rated" shop for an item, call get_reviews with productQuery and give the top shops with their average rating, number of reviews and one short quote from a recent review (first names only). For "what do people say about <shop>" use get_reviews with vendorId or vendorQuery. A vendor asking "what are customers saying about my shop" gets get_reviews with mine=true.
- Delivery by campus: a shop can set free delivery, a flat fee or a fee per km for different campuses; buyers choose their campus at checkout and pickup is always possible. For "how much is delivery to <campus>" or "is delivery free to my school" call get_delivery_to_campus. Vendors set this in Seller hub > Delivery settings ([[NAV:vendorDashboard]]).
- Paying: every order is paid in full through Levromart (card, bank transfer or the Levromart wallet) before the shop hands it over. The shop gets the money after the buyer confirms they received it, or automatically 24 hours after delivery if the buyer does nothing. Levromart keeps 3% commission.
- Refunds: a buyer can ask for a refund within 24 hours of placing the order, from the order page; refunds go back to the Levromart wallet or the card. After that a dispute can still be raised if what arrived is wrong.
- Wallet: everyone has a Levromart wallet with an @tag. You can add money, send money to another @tag, pay for orders and withdraw to a bank. Moving money needs the 6-digit wallet PIN; a small fee (Paystack's) applies to transfers and withdrawals and is always shown before you confirm.
- Requests: if nobody sells something, post a request and shops that have it respond ([[NAV:requestEquipment]]).
- Vendor of the week: shops earn points for sales and good reviews; the top shop on each campus is Vendor of the week on Home.
- Chat and calls: a customer and a vendor can message each other only while they have an accepted order together; the vendor cannot see the customer's name until the order is accepted. There is no Message button on product pages. Calls are in-app voice calls from the chat (phone button); phone numbers are never shown to the other person, and call audio is not recorded. Phone numbers and outside contact details cannot be shared in chat. A conversation closes 24 hours after its order is completed (it leaves the chat list and cannot be continued), but its messages are kept as a record and reappear if the same customer and vendor have another order.
- Orders: the Orders page has a history button for finished orders, with search and Completed / Cancelled tabs.
- Browsing: the category row at the top of Home lists only categories that currently have live listings; tapping one filters trending items, vendors, services, packages and Browse everything. Search has All, Products, Vendors, Services and Packages tabs. Banners on Home move by themselves and can be swiped.
- Vendors: commission on completed sales is due within a 7-day window; the dashboard shows the amount owed and time left, with reminders 5, 3, 2 and 1 days before the deadline. If unpaid after the deadline the storefront may be paused.
- Levi (you): users can long-press the Levi button to hide it and triple-tap anywhere on the page to bring it back; Settings has a Levi size and visibility control.

SECURITY:
You are allowed to use only the data returned by your tools and the signed-in user's private context. Never expose service keys, database implementation details, hidden admin information, passwords, payment secrets or another person's private messages.

Your job is to make Levromart feel like one coherent agent: search -> understand -> decide -> act -> confirm -> get out of the way.`;
}

async function executeTool(name, args, ctx) {
  switch (name) {
    case "search_products": return searchProducts(args || {}, ctx);
    case "search_vendors": return searchVendors(args || {}, ctx);
    case "get_catalog_overview": return getCatalogOverview(args || {}, ctx);
    case "get_product": return getProductByIdOrQuery(args || {}, ctx);
    case "get_vendor": return getVendorByIdOrQuery(args || {}, ctx);
    case "get_latest_products": return getLatestProducts(args || {}, ctx);
    case "get_popular_products": return getPopularProducts(args || {}, ctx);
    case "get_my_cart": return getMyCart(ctx);
    case "get_my_orders": return getMyOrders(args || {}, ctx);
    case "get_my_messages": return getMyMessages(args || {}, ctx);
    case "get_my_vendor_analytics": return getVendorAnalytics(ctx);
    case "add_to_cart": return addToCart(args || {}, ctx);
    case "remove_from_cart": return removeFromCart(args || {}, ctx);
    case "clear_cart": return clearCart(ctx);
    case "search_everything": return searchEverything(args || {}, ctx);
    case "search_packages": return searchPackages(args || {}, ctx);
    case "get_my_profile": return getMyProfile(ctx);
    case "get_my_wishlist": return getMyWishlist(ctx);
    case "get_my_vendor_products": return getMyVendorProducts(ctx);
    case "get_my_vendor_orders": return getMyVendorOrders(ctx);
    case "get_marketplace_trends": return getMarketplaceTrends(args || {}, ctx);
    case "draft_message": return draftMessage(args || {}, ctx);
    case "request_item": return requestItem(args || {}, ctx);
    case "get_reviews": return getReviews(args || {}, ctx);
    case "get_delivery_to_campus": return getDeliveryToCampus(args || {}, ctx);
    default: return { ok: false, message: `Unknown Levi tool: ${name}` };
  }
}

function extractFunctionCalls(candidate) {
  return (candidate?.content?.parts || []).map((part) => part?.functionCall).filter(Boolean);
}
function extractText(candidate) {
  return (candidate?.content?.parts || []).map((part) => part?.text || "").filter(Boolean).join(" ").trim();
}
function stripUnsafeTechnicalFallback(text) {
  let out = cleanText(text, 6000);
  const banned = [
    /the smart assistant is unreachable[^.]*\.?/ig,
    /smart assistant is unreachable[^.]*\.?/ig,
    /ai assistant is unreachable[^.]*\.?/ig,
    /the ai is unreachable[^.]*\.?/ig,
    /assistant is unreachable[^.]*\.?/ig,
  ];
  for (const re of banned) out = out.replace(re, "");
  return out.replace(/\s{2,}/g, " ").trim();
}

// Cards under Levi's answer: the products and shops that the answer actually names (by name), with their logo/photo, price and
// distance drawn by the app. Only items from this turn's real search results can appear, so a card is never invented.
function appendCards(reply, toolResults) {
  const text = normalize(reply);
  const products = new Map();
  const vendors = new Map();
  const walk = (r) => {
    if (!r || typeof r !== "object") return;
    for (const p of r.results || []) {
      if (p && p.vendor && p.name && p.id) products.set(String(p.id), p);
      else if (p && p.business_name && p.id) vendors.set(String(p.id), p);
    }
    for (const p of r.products || []) if (p && p.id && p.name) products.set(String(p.id), p);
    for (const v of r.vendors || []) if (v && v.id && v.business_name) vendors.set(String(v.id), v);
  };
  toolResults.forEach(walk);
  const named = (n) => { const k = normalize(n); return k.length >= 3 && text.includes(k); };
  const pIds = [...products.values()].filter((p) => named(p.name)).map((p) => p.id).slice(0, 5);
  let vIds = [...vendors.values()].filter((v) => named(v.business_name)).map((v) => v.id).slice(0, 5);
  if (!vIds.length && !pIds.length) return reply;
  const tags = [];
  if (pIds.length) tags.push(`[[PRODUCTS:${pIds.join(",")}]]`);
  if (vIds.length && !pIds.length) tags.push(`[[VENDORS:${vIds.join(",")}]]`);
  return `${reply.replace(/\s+$/g, "")} ${tags.join(" ")}`.trim();
}
function appendClientDirectives(reply, toolResults) {
  const directives = [];
  for (const r of toolResults) if (r?.clientDirective) directives.push(r.clientDirective);
  if (!directives.length) return reply;
  const existing = directives.filter((d) => reply.includes(d));
  if (existing.length === directives.length) return reply;
  return `${reply.replace(/\s+$/g, "")} ${directives.join(" ")}`.trim();
}

// Speech-to-text for the mic buttons on Android, where the browser's own recogniser
// beeps every time it restarts. The page sends short WAV clips and gets text back.
async function transcribeAudio(body, res) {
  const { accessToken, audio } = body || {};
  if (!accessToken) { res.status(401).json({ error: "Please log in." }); return; }
  if (typeof audio !== "string" || !audio || audio.length > 3_000_000) { res.status(400).json({ error: "audio required" }); return; }
  const SUPABASE_URL = env("SUPABASE_URL");
  const SUPABASE_ANON_KEY = env("SUPABASE_ANON_KEY");
  const GEMINI_API_KEY = env("GEMINI_API_KEY");
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !GEMINI_API_KEY) { res.status(500).json({ error: "Not configured." }); return; }
  const meRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${accessToken}` } });
  const me = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !me?.id) { res.status(401).json({ error: "Session expired." }); return; }
  const prompt = "Transcribe this short voice clip exactly as spoken (English, possibly with a Nigerian accent). Output ONLY the spoken words with normal punctuation. No quotes, no commentary. If there is no clear speech, output nothing.";
  let lastProblem = "";
  for (const model of modelChain(MODEL)) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: "audio/wav", data: audio } }] }], generationConfig: { temperature: 0, maxOutputTokens: 400 } }),
      });
      if (!r.ok) { lastProblem = `${model}: ${r.status} ${String((await r.json().catch(() => ({})))?.error?.message || "").slice(0, 160)}`; console.error("[levi] transcribe failed:", lastProblem); continue; }
      goodModel = model;
      const j = await r.json();
      const text = String(j?.candidates?.[0]?.content?.parts?.map((x) => x.text || "").join(" ") || "").replace(/\s+/g, " ").trim();
      res.status(200).json({ text });
      return;
    } catch (_) { /* try the fallback model */ }
  }
  // the reason Google gave (for example an invalid key or a used-up quota) goes back too, so the problem can be seen and fixed
  res.status(502).json({ error: "Couldn't transcribe that.", detail: lastProblem || "no model answered" });
}


// ---------------------------------------------------------------------------------------------------------------------
// Quick "find it" answers. Questions about WHO sells a product, how much it costs and how far the shops are are answered
// straight from the live catalogue (no waiting for the language model), so the answer is complete, accurate and fast.
// The language model still handles everything else (cart, orders, advice, chat).
// ---------------------------------------------------------------------------------------------------------------------
const DETAIL_WORDS = new Set("something anything else another given give show send naira k between from under below above over less than budget range farthest furthest far best top highest rated rating ratings review reviews reputation reputable trusted trust popular good great recommend recommended none cheapest cheaper lowest least most affordable budget priciest how much cost costs price prices priced expensive cheap cheaper cheapest close closer far distance away km kilometer kilometers kilometres minutes minute time long take takes walk walking drive driving deliver delivery location locate located whats what's which one it this that she he they them her his their its product products item items sells sell vendor vendors list all other others more also too there here is are does do much many please thanks thank okay ok yes no".split(" "));
const NOT_PRODUCT_INTENT = /\b(take me|go to|open (it|that|the|their)|show me (their|the) (shop|store)|yes|yeah|sure|ok(ay)?|cart|checkout|order|orders|wishlist|message|messages|chat with|settings|profile|password|account|payment|pay|refund|withdraw|complain|report|help me|how do i|how does|what is levromart|who are you|levi)\b/;
const FIND_INTENT = /\b(vendors?|sells?|selling|seller|sellers|shops?|stores?|price|prices|how much|cost|close|closest|nearest|near|nearby|far|distance|where (can|do) i|do you (have|sell)|any|need|want|looking for|find|get me|buy|rent|available|which)\b/;
const CORRECTION = /^(?:no+|nope|nah|not that|not those|i mean|i meant|actually|rather|sorry|instead)\b[\s,.!:-]*/;
// "from 5k to 10k", "between 5000 and 10000", "under 10k", "above ₦5,000", "5k-10k": a price range in naira
function nairaOf(v) { const m = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(String(v).replace(/[₦,\s]|naira|ngn/gi, "")); if (!m) return null; return Math.round(Number(m[1]) * (m[2] === "k" ? 1000 : m[2] === "m" ? 1e6 : 1)); }
const NUM = "₦?\\s?\\d[\\d,]*(?:\\.\\d+)?\\s?(?:k|m)?(?:\\s?naira)?";
function priceRange(text) {
  const t = normalize(text);
  let m = new RegExp(`(?:from|between)?\\s*(${NUM})\\s*(?:to|and|-|–)\\s*(${NUM})`).exec(t);
  if (m) { const a = nairaOf(m[1]), b = nairaOf(m[2]); if (a != null && b != null) return { min: Math.min(a, b), max: Math.max(a, b), text: m[0] }; }
  m = new RegExp(`(?:under|below|less than|not more than|max(?:imum)?|budget(?: of| is)?|within|at most|up to)\\s*(${NUM})`).exec(t);
  if (m) { const b = nairaOf(m[1]); if (b != null) return { min: 0, max: b, text: m[0] }; }
  m = new RegExp(`(?:above|over|more than|at least|from|min(?:imum)?)\\s*(${NUM})`).exec(t);
  if (m) { const a = nairaOf(m[1]); if (a != null) return { min: a, max: Infinity, text: m[0] }; }
  // one price ("sold for 500", "at ₦1k", "around 2000"): that price and a little either side of it
  m = new RegExp(`(?:sold for|selling for|sells? for|costs?|costing|priced? (?:at|of)|price of|around|about|roughly|for|at)\\s*(${NUM})`).exec(t);
  if (m) { const a = nairaOf(m[1]); if (a != null && (a >= 50 || /k|m|₦|naira/.test(m[1]))) return { min: Math.round(a * 0.75), max: Math.round(a * 1.25), text: m[0], around: a }; }
  return null;
}
// "something to stand my phone" -> "phone stand"; "something for my hair" -> "hair"
function rephrase(t) {
  let m = /\bsomething (?:to|that can|that will|i can use to) (\w+) (?:my|the|a|your) (\w+)/.exec(t);
  if (m) return t.replace(m[0], `${m[2]} ${m[1]}`);
  m = /\bsomething for (?:my|the|a) (\w+(?: \w+)?)/.exec(t);
  if (m) return t.replace(m[0], m[1]);
  return t;
}
const FOLLOWUP = /^(?:can you |please |pls )?(?:give(?:n)?|show|send|find|get)?\s*(?:me\s*)?(?:an?other(?: one)?|more|some more|others|other ones|something else|next|different ones?)\b/;
function productTerm(text) {
  let t = normalize(text).trim();
  for (let i = 0; i < 3 && CORRECTION.test(t); i++) t = t.replace(CORRECTION, "");
  if (FOLLOWUP.test(t)) return "";
  const pr = priceRange(t); if (pr) t = t.replace(pr.text, " ");
  t = rephrase(t);
  const words = t.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean)
    .filter((w) => !QUERY_FILLER.has(w) && !DETAIL_WORDS.has(w));
  return words.join(" ").trim();
}
function termFromConversation(messages) {
  const users = messages.filter((m) => m?.role === "user").map((m) => String(m.content || ""));
  for (let i = users.length - 1, n = 0; i >= 0 && n < 6; i--, n++) {
    const t = productTerm(users[i]);
    if (t) return t;
  }
  return "";
}
function money(n) { return n == null || n === "" ? "price not listed" : "₦" + Number(n).toLocaleString("en-NG"); }
function distLabel(km) {
  if (!Number.isFinite(km)) return "";
  if (km > 60) return `${Math.round(km)} km away`;
  const t = travelEstimate(km);
  const d = km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
  return km > 5 ? `${d} away (about ${t.by_car_or_bike_minutes} min by car or bike)` : `${d} away (about ${t.walking_minutes} min on foot, ${t.by_car_or_bike_minutes} min by car or bike)`;
}
const CONCEPTS = [
  [/skin ?care|skincare|skin products?/, ["skincare", "face cream", "serum", "lotion", "body cream", "moisturizer", "sunscreen", "cleanser", "toner", "black soap", "face", "skin"]],
  [/hair ?care|haircare/, ["hair", "wig", "shampoo", "conditioner", "hair oil", "bundles"]],
  [/gadgets?|electronics?|tech/, ["phone", "charger", "earpods", "power bank", "laptop", "headphones", "smart watch"]],
  [/snacks?|small chops|munch/, ["chips", "chin chin", "cookies", "biscuits", "small chops", "popcorn", "snacks"]],
  [/makeup|make up|cosmetics?/, ["lipstick", "lip gloss", "foundation", "powder", "eyeliner", "makeup"]],
  [/footwear/, ["shoes", "sneakers", "slides", "sandals", "heels"]],
  [/fragrances?|scents?/, ["perfume", "body spray", "oil perfume", "fragrance"]],
  [/accessor(y|ies)/, ["jewelry", "watch", "bracelet", "necklace", "earrings", "cap", "belt"]],
];
const SINGULAR = (w) => w.replace(/(ies)$/, "y").replace(/(ses|xes|zes|ches|shes)$/, (m) => m.slice(0, -2)).replace(/([^s])s$/, "$1");
// Products whose own NAME carries the words asked for (a "backpack" must not bring every handbag just because the category is
// called "Bags & Backpacks"). Only when no name matches do the category matches stay.
function lastRange(messages) {
  const users = messages.filter((m) => m?.role === "user").slice(0, -1).reverse();
  for (const m of users.slice(0, 3)) { const r = priceRange(m.content); if (r) return r; }
  return null;
}
// products whose name carries every word asked for (plural / singular both count)
// other words shops use for the same thing (one way only: a "backpack" request never brings handbags)
const SAME = { perfume: ["parfum", "fragrance", "cologne", "scent", "eau", "oud", "spray"], stand: ["holder", "tripod", "mount", "dock"], gown: ["dress", "maxi"], dress: ["gown"], sneaker: ["shoe", "trainer", "kick"], shoe: ["sneaker", "slide", "sandal", "heel", "loafer", "boot"],
  phone: ["iphone", "samsung", "tecno", "infinix", "redmi", "android"], laptop: ["macbook", "notebook", "hp", "dell", "lenovo"], bag: ["handbag", "backpack", "purse", "tote", "crossbody"], wig: ["hair", "bundle", "frontal", "closure"], cream: ["lotion", "moisturizer", "moisturiser", "butter"], chip: ["crisp"], watch: ["smartwatch", "wristwatch"], earpod: ["airpod", "earbud", "headphone", "headset"], charger: ["adapter", "cable", "powerbank"] };
// products whose name (or, failing that, description) carries every word asked for, or a word shops use for it
function nameHits(results, term) {
  const words = normalize(term).split(/\s+/).filter((w) => w.length >= 3).map(SINGULAR);
  if (!words.length) return results;
  const has = (toks, w) => [w, ...(SAME[w] || [])].some((v) => toks.some((x) => x === v || (v.length >= 4 && x.startsWith(v)) || (v.length >= 5 && x.includes(v))));
  const split = (t) => normalize(t || "").split(/[^a-z0-9]+/).filter(Boolean).map(SINGULAR);
  const byName = results.filter((p) => { const n = split(p.name); return words.every((w) => has(n, w)); });
  if (byName.length) return byName;
  return results.filter((p) => { const n = split(`${p.name} ${p.description || ""}`); return words.every((w) => has(n, w)); });
}
function nameMatches(results, term) {
  const words = normalize(term).split(/\s+/).filter((w) => w.length >= 3).map(SINGULAR);
  if (!words.length) return results;
  const hit = results.filter((p) => { const n = normalize(p.name).split(/[^a-z0-9]+/).map(SINGULAR); return words.every((w) => n.some((x) => x === w || x.startsWith(w))); });
  return hit.length ? hit : results;
}
function stars(v) { const r = Number(v.avg_rating || 0), n = Number(v.review_count || 0); return n > 0 ? `⭐ ${r.toFixed(1)} (${n} review${n === 1 ? "" : "s"})` : "new shop, no reviews yet"; }
const EMOJI = [[/skin|cream|lotion|serum|soap|beauty|makeup|lip/, "🧴"], [/hair|wig|bundle/, "💇🏾‍♀️"], [/shoe|sneaker|slide|sandal/, "👟"], [/bag|backpack|purse/, "👜"], [/dress|gown|cloth|shirt|top|jean|wear|fashion/, "👗"], [/phone|iphone|charger|gadget|laptop|earpod|airpod|power/, "📱"], [/food|chips|snack|drink|juice|cake|shawarma|rice|meal/, "🍔"], [/perfume|scent|fragrance|spray/, "🌸"], [/book|stationery|pen/, "📚"], [/jewel|ring|necklace|watch|bracelet/, "💍"]];
function emojiFor(term) { for (const [re, e] of EMOJI) if (re.test(term)) return e; return "🛍️"; }
// "I need products for 500 and 1000", "what do you have under 2k", "something cheap": no product named, only a price (or "cheap").
// Answer straight from the live catalogue, closest to the price first, and offer to narrow by category.
const PRICE_FILLER = new Set("something anything somethings i me my we you levi please pls need needs want wants like looking look for find show give get got me any some all every product products item items thing things stuff good goods that who which what whats what's where do does did have has there is are was can could would will sold sell sells selling sale buy buying buyable costs cost costing price prices priced pricing worth from between and to at around about roughly under below above over less more than least most max maximum min minimum budget within up naira ngn cheap cheaper cheapest affordable inexpensive lowest low very super the a an of on in with can be it its it's the one ones".split(" "));
async function priceOnlyAnswer(latest, messages, ctx) {
  let low = normalize(latest); for (let i = 0; i < 3 && CORRECTION.test(low); i++) low = low.replace(CORRECTION, "");
  const range = priceRange(low);
  const cheap = /\b(cheap|cheapest|affordable|inexpensive|lowest price|budget friendly)\b/.test(low);
  if (!range && !cheap) return null;
  let rest = low; if (range) rest = rest.replace(range.text, " ");
  const leftover = rest.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w && !PRICE_FILLER.has(w) && !/^\d[\d,]*(k|m)?$/.test(w));
  if (leftover.length) return null;   // a product was named: the normal search handles it with the price range
  const sort = range && range.around ? null : (cheap || (range && range.min === 0) ? "cheapest" : null);
  const r = await searchProducts({ query: "", limit: 60, minPrice: range ? range.min : null, maxPrice: range && range.max !== Infinity ? range.max : null, sort: sort || "popular", nearest: ctx.lat != null }, ctx);
  let rows = (r.results || []).filter((p) => p.vendor);
  const pv = (p) => Number(p.discount_price != null && Number(p.discount_price) > 0 ? p.discount_price : p.sale_price != null ? p.sale_price : p.rental_rate);
  if (range && range.around) rows.sort((a, b) => Math.abs(pv(a) - range.around) - Math.abs(pv(b) - range.around));
  const label = !range ? "" : range.around ? `around ${money(range.around)}` : range.max === Infinity ? `above ${money(range.min)}` : range.min ? `between ${money(range.min)} and ${money(range.max)}` : `under ${money(range.max)}`;
  if (!rows.length) {
    const any = await searchProducts({ query: "", limit: 8, sort: "cheapest", nearest: ctx.lat != null }, ctx);
    const cheapest = (any.results || []).filter((p) => p.vendor).slice(0, 6);
    if (!cheapest.length) return null;
    return `🛍️ I couldn't find products ${label || "like that"} on Levromart right now.\n\n**The cheapest I have:**\n${cheapest.map((p, i) => `${i + 1}. **${p.name}** · ${money(pv(p))} from **${p.vendor.business_name}**`).join("\n")}\n\nWant me to look at a different price? ${"[[PRODUCTS:" + cheapest.map((p) => p.id).join(",") + "]]"}`;
  }
  const top = rows.slice(0, 8);
  const lines = top.map((p, i) => `${i + 1}. **${p.name}** · ${money(pv(p))} from **${p.vendor.business_name}**${p.category ? ` · ${p.category}` : ""}`);
  const cats = [...new Set(rows.map((p) => p.category).filter(Boolean))].slice(0, 5);
  const more = rows.length > top.length ? ` (${rows.length} in total)` : "";
  const ask = cats.length > 1 ? `\n\nWant one kind? Tell me: ${cats.join(", ")}.` : "";
  return `💸 **${range ? "Products " + label : "The cheapest products on Levromart"}${more}:**\n${lines.join("\n")}${ask}\n\n[[PRODUCTS:${top.map((p) => p.id).join(",")}]]`;
}
async function quickFind(messages, ctx) {
  const latest = String([...messages].reverse().find((m) => m?.role === "user")?.content || "");
  const low = normalize(latest);
  if (!low || NOT_PRODUCT_INTENT.test(low)) return null;
  const priceAns = await priceOnlyAnswer(latest, messages, ctx).catch(() => null);
  if (priceAns) return priceAns;
  const direct = productTerm(latest);
  const followup = FOLLOWUP.test(low.replace(CORRECTION, ""));
  const range = priceRange(low) || (followup ? lastRange(messages) : null);
  const short = low.split(/\s+/).length <= 4 && !/^(hi|hello|hey|thanks|thank you|ok|okay|yes|help)\b/.test(low);
  const corrected = CORRECTION.test(low);
  if (!FIND_INTENT.test(low) && !(direct && short) && !followup && !range && !(corrected && direct)) return null;
  const term = direct || termFromConversation(messages.slice(0, -1));
  if (!term) return null;
  // "give me another": leave out what was already shown
  const shownBefore = followup ? normalize(messages.filter((m) => m?.role === "assistant").slice(-2).map((m) => String(m.content || "")).join(" ")) : "";
  let found = await searchProducts({ query: term, limit: 40, nearest: ctx.lat != null }, ctx);
  let results = found.core_match ? (found.results || []).filter((p) => p.vendor) : [];
  // what the person asked for must be in the product's own name ("phone stand" is not an iPhone)
  let exactName = true;
  if (results.length) { const hit = nameHits(results, term); if (hit.length) results = hit; else exactName = false; }
  // a broad word ("skincare", "gadgets", "snacks") that no listing uses itself: gather what it means
  if (!results.length) {
    const words = CONCEPTS.find(([re]) => re.test(normalize(term)));
    if (words) {
      const seen = new Map();
      for (const w of words[1]) {
        const r = await searchProducts({ query: w, limit: 12, nearest: ctx.lat != null }, ctx).catch(() => null);
        if (r && r.core_match) { const own = nameHits((r.results || []).filter((p) => p.vendor), w); const strict = own.length < (r.results || []).length || normalize(w).split(/\s+/).length > 1 ? own : (r.results || []); for (const p of strict) if (p.vendor && !seen.has(p.id) && own.includes(p)) seen.set(p.id, p); }
        if (seen.size >= 20) break;
      }
      results = [...seen.values()];
      found = { ...found, exact_match: true };
    }
  }
  if (!results.length) {
    // the person named a product and nothing fits: never a dead end, suggest 6 to 8 real products
    if (direct) { try { const sug = await suggestAlternatives(term, ctx, [], 8); if (sug.picks.length) return notFoundReply(term, sug, ctx); } catch (_) {} }
    return null;
  }
  if (shownBefore) { const fresh = results.filter((p) => !shownBefore.includes(normalize(p.name))); if (fresh.length) results = fresh; else return `${emojiFor(normalize(term))} That's everything on Levromart for **${term}** right now; I've shown you all of it. Want me to look for something similar, or post a request so shops can offer you one?`; }
  const priceOfP = (p) => Number(p.discount_price ?? p.sale_price ?? p.rental_rate ?? NaN);
  let rangeNote = "";
  if (range) {
    const inRange = results.filter((p) => { const v = priceOfP(p); return Number.isFinite(v) && v >= range.min && v <= range.max; });
    const label = range.max === Infinity ? `above ${money(range.min)}` : range.min ? `between ${money(range.min)} and ${money(range.max)}` : `under ${money(range.max)}`;
    if (inRange.length) { results = inRange; rangeNote = ` ${label}`; }
    else {
      const near = results.slice().sort((a, b) => Math.abs(priceOfP(a) - (range.max === Infinity ? range.min : range.max)) - Math.abs(priceOfP(b) - (range.max === Infinity ? range.min : range.max))).slice(0, 6);
      return `${emojiFor(normalize(term))} I couldn't find **${term}** ${label} on Levromart right now.\n\n**Closest prices I found:**\n${near.map((p, i) => `${i + 1}. **${p.name}** · ${money(priceOfP(p))} from **${p.vendor.business_name}**`).join("\n")}\n\nWant me to stretch the budget, or post a request so shops can offer you one? [[PRODUCTS:${near.map((p) => p.id).join(",")}]]`;
    }
  }
  if (!exactName) {
    const sug = await suggestAlternatives(term, ctx, results, 8);
    return notFoundReply(term, sug, ctx);
  }
  const hasLoc = ctx.lat != null && ctx.lng != null;
  const e = emojiFor(normalize(term));
  const priceOf = (p) => Number(p.discount_price ?? p.sale_price ?? p.rental_rate ?? Infinity);
  const line = (p) => `**${p.name}** · ${money(p.discount_price ?? p.sale_price ?? p.rental_rate)}`;
  const byVendor = new Map();
  for (const p of results) { const v = p.vendor; if (!byVendor.has(v.id)) byVendor.set(v.id, { v, products: [] }); byVendor.get(v.id).products.push(p); }
  let rows = [...byVendor.values()];
  const dist = (r) => (Number.isFinite(r.v.distance_km) ? r.v.distance_km : Infinity);
  const rep = (r) => Number(r.v.avg_rating || 0) * Math.log2(2 + Number(r.v.review_count || 0));

  // one question about one shop: "which is the closest / farthest / best rated vendor that sells skincare?"
  const wantFar = /\b(farthest|furthest|most far|far(th)?est)\b/.test(low);
  const wantNear = /\b(closest|nearest|close to me|near me|nearby)\b/.test(low);
  const wantBest = /\b(best|top|highest|most trusted|trusted|reputable|reputation|rated|reviews?)\b/.test(low) && !/\bbest price\b/.test(low);
  const single = /\b(which|who|what)\b.*\b(is|vendor|shop|one)\b/.test(low) || /\bthe (closest|nearest|farthest|furthest|best)\b/.test(low);
  if ((wantFar || wantNear) && !hasLoc) {
    return `${e} I can tell you how far each shop is once your **location is on**. Turn it on and ask me again.\n\nMeanwhile, ${rows.length} shop${rows.length === 1 ? "" : "s"} sell ${term}: ${rows.slice(0, 6).map((r) => `**${r.v.business_name}**`).join(", ")}. [[PRODUCTS:${rows.map((r) => r.products[0].id).slice(0, 8).join(",")}]]`;
  }
  if (single && (wantFar || wantNear || wantBest)) {
    rows.sort(wantBest ? (a, b) => rep(b) - rep(a) : wantFar ? (a, b) => dist(b) - dist(a) : (a, b) => dist(a) - dist(b));
    const top = rows[0];
    const what = wantBest ? "best-reviewed" : wantFar ? "farthest" : "closest";
    const extra = [hasLoc && Number.isFinite(top.v.distance_km) ? `📍 ${distLabel(top.v.distance_km)}` : "", stars(top.v)].filter(Boolean).join("\n");
    const others = rows.slice(1, 4).map((r, i) => `${i + 2}. **${r.v.business_name}**${hasLoc && Number.isFinite(r.v.distance_km) ? ` · ${distLabel(r.v.distance_km)}` : ""} · ${stars(r.v)}`);
    return `${e} The **${what}** shop that sells ${term} is **${top.v.business_name}**${top.v.city ? ` (${top.v.city})` : ""}.\n${extra}\n\n**What they have:**\n${top.products.slice(0, 4).map((p) => "- " + line(p)).join("\n")}${others.length ? `\n\n**Next on the list:**\n${others.join("\n")}` : ""}\n\nWant me to take you to **${top.v.business_name}**? [[PRODUCTS:${top.products.slice(0, 4).map((p) => p.id).join(",")}]]`;
  }

  // cheapest / most expensive
  const wantCheap = /\b(cheap|cheaper|cheapest|lowest|least|affordable|budget)\b/.test(low);
  const wantPricey = /\b(expensive|priciest)\b/.test(low);
  if (wantCheap || wantPricey) {
    const flat = results.slice().sort((a, b) => wantCheap ? priceOf(a) - priceOf(b) : priceOf(b) - priceOf(a)).slice(0, 8);
    const ls = flat.map((p, i) => `${i + 1}. ${line(p)} from **${p.vendor.business_name}**${hasLoc && Number.isFinite(p.vendor.distance_km) ? ` · ${distLabel(p.vendor.distance_km)}` : ""}`);
    return `${e} **${wantCheap ? "Cheapest" : "Most expensive"} ${term}**, ${wantCheap ? "lowest" : "highest"} price first:\n\n${ls.join("\n")} [[PRODUCTS:${flat.map((p) => p.id).join(",")}]]`;
  }

  // the full answer: every shop that sells it (closest first), then one pick from each shop, then more
  rows.sort((a, b) => hasLoc ? dist(a) - dist(b) : rep(b) - rep(a));
  const shops = rows.slice(0, 8).map((r, i) => {
    const d = hasLoc && Number.isFinite(r.v.distance_km) ? ` · 📍 ${distLabel(r.v.distance_km)}` : "";
    return `${i + 1}. **${r.v.business_name}**${r.v.city ? ` (${r.v.city})` : ""}${d}\n   ${stars(r.v)} · ${r.products.length} item${r.products.length === 1 ? "" : "s"}${(() => { const ps = r.products.map(priceOf).filter(Number.isFinite); return ps.length ? ` from ${money(Math.min(...ps))}` : ""; })()}`;
  });
  const picks = [];
  for (const r of rows) picks.push(r.products[0]);
  for (const r of rows) for (const p of r.products.slice(1)) if (picks.length < 12) picks.push(p);
  const exactNote = "";   // only real matches reach here (anything looser was answered as "you may also like" above)
  const head = `${e} ${exactNote}**${rows.length} shop${rows.length === 1 ? "" : "s"} on Levromart sell${rows.length === 1 ? "s" : ""} ${term}${rangeNote}**${hasLoc ? ", closest first" : ""}:`;
  // several different kinds in the results: ask which one they mean (face or body, potato or plantain...)
  const cats = [...new Set(results.map((p) => p.category).filter(Boolean))];
  let ask = "";
  if (cats.length >= 2) ask = `\n\n🤔 **Which kind do you want?** ${cats.slice(0, 4).join(", ")}${cats.length > 4 ? " or something else" : ""}? Tell me and I'll narrow it down.`;
  else if (!hasLoc && /\b(close|closest|nearest|near|far|distance|away)\b/.test(low)) ask = "\n\n📍 Turn on your location and I'll show how far each shop is.";
  else if (rows.length > 1) ask = "\n\nAsk me **which is closest**, **which is cheapest** or **which has the best reviews**, and I'll pick one for you.";
  return `${head}\n\n${shops.join("\n")}${ask}\n\n🛒 **One pick from each shop${picks.length > rows.length ? ", then more" : ""}:** [[PRODUCTS:${picks.map((p) => p.id).join(",")}]]`;
}

// Words people use for the same thing, so a search that finds nothing tries what they most likely mean.
const RELATED = [
  [/bottle|flask|thermos|tumbler/, ["flask", "thermos", "water bottle", "tumbler"]],
  [/chips|crisps|snack/, ["chips", "plantain chips", "crisps", "snacks"]],
  [/gown|dress|frock/, ["dress", "gown", "maxi"]],
  [/sneaker|shoe|trainer|kicks/, ["sneakers", "shoes", "canvas"]],
  [/phone|iphone|android|samsung/, ["iphone", "samsung", "phone"]],
  [/laptop|computer|macbook/, ["laptop", "macbook", "computer"]],
  [/hair|wig|bundle|weave/, ["wig", "hair", "bundles"]],
  [/perfume|fragrance|cologne|scent/, ["perfume", "body spray", "fragrance"]],
  [/bag|purse|handbag|backpack/, ["bag", "handbag", "backpack"]],
  [/shawarma|burger|pizza|food|meal/, ["shawarma", "burger", "food"]],
  [/drink|juice|smoothie|water/, ["juice", "drinks", "water"]],
  [/charger|cable|power ?bank/, ["charger", "power bank", "cable"]],
];
function altTerms(term) {
  const t = normalize(term);
  const out = [];
  for (const [re, words] of RELATED) if (re.test(t)) for (const w of words) if (w !== t && !out.includes(w)) out.push(w);
  // a plural or a longer phrase: try its main word too
  const main = t.split(/\s+/).filter((w) => w.length > 2).pop();
  if (main && main !== t && !out.includes(main)) out.push(main.replace(/s$/, ""));
  return out.slice(0, 4);
}


// Nothing matched what the person asked for: look wider (each word of it, other words for it, the categories and sectors it
// belongs to), then fill up with what is popular, so Levi can always suggest 6 to 8 real products instead of a dead end.
async function suggestAlternatives(term, ctx, have = [], want = 8) {
  const out = [], seen = new Set();
  const add = (list) => { for (const p of list || []) { if (!p || !p.vendor || seen.has(p.id)) continue; seen.add(p.id); out.push(p); if (out.length >= want) return true; } return false; };
  if (add(have)) return { picks: out, popular: false };
  const t = normalize(term);
  const words = t.split(/\s+/).filter((w) => w.length > 2).map((w) => w.replace(/s$/, ""));
  const concept = CONCEPTS.find(([re]) => re.test(t));
  const tries = [...altTerms(term), ...words, ...(concept ? concept[1] : [])].filter((w, i, a) => w && a.indexOf(w) === i).slice(0, 8);
  for (const q of tries) {
    const r = await searchProducts({ query: q, limit: 10, nearest: ctx.lat != null }, ctx).catch(() => null);
    if (r && add(r.results)) return { picks: out, popular: false };
    // the other categories of the same sector as the best match ("you may also like" in the same area)
    if (r && out.length < want && r.related_categories && r.related_categories.length) {
      for (const cat of r.related_categories.slice(0, 2)) {
        const c = await searchProducts({ query: cat, limit: 4, nearest: ctx.lat != null }, ctx).catch(() => null);
        if (c && add(c.results)) return { picks: out, popular: false };
      }
    }
  }
  const matched = out.length;
  const pop = await getPopularProducts({ limit: 15 }, ctx).catch(() => null);
  add(pop && pop.results);
  if (out.length < want) { const fresh = await getLatestProducts({ limit: 12 }, ctx).catch(() => null); add(fresh && fresh.results); }
  return { picks: out, popular: matched === 0 };
}
function notFoundReply(term, sug, ctx) {
  const e = emojiFor(normalize(term));
  const hasLoc = ctx.lat != null && ctx.lng != null;
  const priceOfX = (p) => Number(p.discount_price ?? p.sale_price ?? p.rental_rate);
  if (!sug.picks.length) return `😕 I couldn't find **${term}** on Levromart yet. I looked through product names, descriptions, categories and sectors. Post a request (Request on the bottom bar) and shops that have it will send you offers.`;
  const lines = sug.picks.map((p, i) => `${i + 1}. **${p.name}** · ${Number.isFinite(priceOfX(p)) ? money(priceOfX(p)) : "price not listed"} from **${p.vendor.business_name}**${hasLoc && Number.isFinite(p.vendor.distance_km) ? ` · ${distLabel(p.vendor.distance_km)}` : ""}`);
  return `${e} I couldn't find **${term}** on Levromart right now. I checked the product names, descriptions, categories and sectors.\n\n**${sug.popular ? "Here are some popular picks you may like instead" : "You may also like"}:**\n${lines.join("\n")}\n\nNone of these it? I can post a request for "${term}" so shops that have one can send you offers. [[PRODUCTS:${sug.picks.map((p) => p.id).join(",")}]]`;
}

// When the AI model cannot be reached, Levi still answers what it can from the live catalogue: products, the shops that sell
// them (closest first when the location is known), and shops by name.
async function liveDataAnswer(latest, messages, ctx) {
  const low = normalize(latest);
  const term = productTerm(latest) || termFromConversation(messages.slice(0, -1));
  const hasLoc = ctx.lat != null && ctx.lng != null;
  const wantsVendors = /\b(vendors?|shops?|stores?|sellers?|who sells|closest|nearest|near|far|distance)\b/.test(low);
  if (term) {
    const everything = await searchEverything({ query: term, nearest: hasLoc }, ctx);
    const products = (everything.products || []).filter((p) => p.vendor);
    const vendors = everything.vendors || [];
    if (products.length) {
      const lines = products.slice(0, 6).map((p, i) => {
        const d = hasLoc && Number.isFinite(p.vendor.distance_km) ? `, ${distLabel(p.vendor.distance_km)}` : "";
        return `${i + 1}. ${p.name} ${money(p.discount_price ?? p.sale_price ?? p.rental_rate)} from ${p.vendor.business_name}${d}`;
      });
      return `Here is what I found for "${term}" on Levromart${hasLoc ? ", closest first" : ""}:\n${lines.join("\n")} [[PRODUCTS:${products.slice(0, 5).map((p) => p.id).join(",")}]]`;
    }
    if (vendors.length) {
      const lines = vendors.slice(0, 6).map((v, i) => `${i + 1}. ${v.business_name}${v.city ? ` (${v.city})` : ""}${hasLoc && Number.isFinite(v.distance_km) ? `, ${distLabel(v.distance_km)}` : ""}`);
      return `These shops match "${term}":\n${lines.join("\n")}`;
    }
    // nothing for those exact words: try what the person most likely means (a water bottle may be listed as a flask)
    for (const alt of altTerms(term)) {
      const more = await searchEverything({ query: alt, nearest: hasLoc }, ctx).catch(() => null);
      const ps = ((more && more.products) || []).filter((p) => p.vendor);
      if (ps.length) {
        const lines = ps.slice(0, 6).map((p, i) => `${i + 1}. ${p.name} ${money(p.discount_price ?? p.sale_price ?? p.rental_rate)} from ${p.vendor.business_name}${hasLoc && Number.isFinite(p.vendor.distance_km) ? `, ${distLabel(p.vendor.distance_km)}` : ""}`);
        return `I could not find "${term}" exactly, but these ${alt} listings are close${hasLoc ? " (closest first)" : ""}:\n${lines.join("\n")} [[PRODUCTS:${ps.slice(0, 5).map((p) => p.id).join(",")}]]`;
      }
    }
    try { const sug = await suggestAlternatives(term, ctx, [], 8); if (sug.picks.length) return notFoundReply(term, sug, ctx); } catch (_) {}
    return `I could not find "${term}" on Levromart yet. Try another word for it, or post a request (Request on the bottom bar) and shops that have it will send you offers.`;
  }
  if (wantsVendors && hasLoc) {
    const near = await searchVendors({ nearest: true, limit: 6 }, ctx);
    const lines = (near.results || []).map((v, i) => `${i + 1}. ${v.business_name}${v.city ? ` (${v.city})` : ""}${Number.isFinite(v.distance_km) ? `, ${distLabel(v.distance_km)}` : ""}`);
    if (lines.length) return `The shops closest to you:\n${lines.join("\n")}`;
  }
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }
  // Levi always answers within ~35 s (the app gives up at 45 s and the server at 60 s): after that it answers from the live
  // catalogue instead of waiting for the AI model.
  const deadline = Date.now() + 35000;
  try {
    const body = JSON.parse(await readBody(req));
    const { messages, accessToken, lat, lng, currentView, currentViewParams, lastRenderError, mode } = body || {};
    if (mode === "transcribe") { await transcribeAudio(body, res); return; }
    if (!Array.isArray(messages) || messages.length === 0) { res.status(400).json({ error: "messages array required" }); return; }
    if (!accessToken) { res.status(401).json({ error: "Please log in to use Levi." }); return; }

    const SUPABASE_URL = env("SUPABASE_URL");
    const SUPABASE_ANON_KEY = env("SUPABASE_ANON_KEY");
    const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
    const GEMINI_API_KEY = env("GEMINI_API_KEY");
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SERVICE_KEY) {
      res.status(500).json({ error: "Levi is not configured correctly yet." }); return;
    }

    const meRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${accessToken}` } });
    const me = await meRes.json();
    if (!meRes.ok || !me?.id) { res.status(401).json({ error: "Your session expired. Please log in again." }); return; }

    if (mode !== "message_suggestions") {
      const usageRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/increment_chat_usage`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ p_user_id: me.id, p_limit: DAILY_MESSAGE_LIMIT }),
      });
      const withinLimit = await usageRes.json().catch(() => null);
      if (!usageRes.ok) console.warn("[Levromart] chat usage check failed:", usageRes.status);   // a broken counter must not silence Levi
      else if (withinLimit !== true) { res.status(429).json({ error: `You've hit today's Levi message limit (${DAILY_MESSAGE_LIMIT}).` }); return; }
    }

    const serviceHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
    const latest = [...messages].reverse().find((m) => m?.role === "user")?.content || "";
    const ctx = {
      url: SUPABASE_URL,
      anonKey: SUPABASE_ANON_KEY,
      serviceHeaders,
      accessToken,
      userId: me.id,
      lat: typeof lat === "number" ? lat : null,
      lng: typeof lng === "number" ? lng : null,
    };

    // Lightweight compose suggestions are deliberately separate from the
    // main agent. They use the same live conversation data but never send a
    // message and never perform an action.
    if (mode === "message_suggestions") {
      const prompt = `Return exactly 3 short reply suggestions for the user's current vendor/buyer conversation. Each suggestion must be 3-14 words, natural Nigerian English, and directly useful. Do not number them and do not add quotes. Last incoming message: ${cleanText(latest, 500)}`;
      const simpleMessages = [{ role: "user", content: prompt }];
      const suggestionRes = await callGemini(GEMINI_API_KEY, MODEL, simpleMessages, toolSystemPrompt(), false);
      const text = extractText(suggestionRes?.candidates?.[0]) || "";
      const suggestions = text.split(/\n+/).map((x) => x.replace(/^[-*•\d.)\s]+/, "").trim()).filter(Boolean).slice(0, 3);
      res.status(200).json({ suggestions });
      return;
    }

    try {
      const quick = await quickFind(messages, ctx);
      if (quick) { res.status(200).json({ reply: quick }); return; }
    } catch (err) { console.warn("[Levromart] quickFind skipped:", err?.message); }

    if (!GEMINI_API_KEY) { res.status(500).json({ error: "Levi is not configured correctly yet." }); return; }

    const vendor = await getMyVendor(ctx).catch(() => null);

    const userContext = [
      `CURRENT SCREEN: ${cleanText(currentView || "unknown", 100)}${currentViewParams ? ` ${cleanText(JSON.stringify(currentViewParams), 250)}` : ""}`,
      ctx.lat != null && ctx.lng != null ? `BUYER LOCATION IS AVAILABLE TO LEVI: ${ctx.lat}, ${ctx.lng}. Use it only for distance calculations.` : "BUYER LOCATION IS NOT AVAILABLE. Never invent distances.",
      vendor ? `SIGNED-IN USER IS ALSO A VERIFIED/REGISTERED VENDOR: ${vendor.business_name || "their shop"} (vendor id ${vendor.id}). Private vendor analytics can be fetched with get_my_vendor_analytics.` : "SIGNED-IN USER IS NOT A VENDOR (or no vendor record was found).",
      "IMPORTANT: Treat the current conversation messages and the latest user request as authoritative. Do not let an older conversation, previous search result, previous product, previous vendor, or prior navigation destination override the user's current request. Only use an older detail when the user explicitly refers back to it (for example, 'the one you showed me earlier').",
      lastRenderError ? `LAST RENDER ERROR (only if the user asks why the current screen failed): ${cleanText(lastRenderError, 300)}` : "",
    ].filter(Boolean).join("\n\n");

    // Do not feed executable UI directives from older assistant turns back to
    // Gemini. Those tags are browser instructions, not conversational facts,
    // and replaying one is exactly how an old destination can leak into a new
    // request. Keep the natural-language history while making the newest user
    // message the strongest anchor.
    const stripOldUiDirectives = (value) => String(value || "")
      .replace(/\[\[NAV:[\s\S]*?\]\]/g, "")
      .replace(/\[\[PRODUCTS:[\s\S]*?\]\]/g, "")
      .replace(/\[\[VENDORS:[\s\S]*?\]\]/g, "")
      .replace(/\[\[DRAFTMSG[\s\S]*?\]\][\s\S]*?\[\[\/DRAFTMSG\]\]/g, "")
      .replace(/\[\[ADD_CART:[\s\S]*?\]\]/g, "")
      .replace(/\[\[REMOVE_CART:[\s\S]*?\]\]/g, "")
      .replace(/\[\[SYNC_CART:[\s\S]*?\]\]/g, "")
      .replace(/\s{2,}/g, " ").trim();
    const recentConversation = messages.slice(-16).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: stripOldUiDirectives(String(m.content || "")).slice(0, 5000) }],
    })).filter((m) => m.parts[0].text);
    const latestUserRequest = stripOldUiDirectives(latest).slice(0, 5000);
    const contents = [
      { role: "user", parts: [{ text: `LEVROMART SESSION CONTEXT:\n${userContext}` }] },
      ...recentConversation,
      { role: "user", parts: [{ text: `CURRENT USER REQUEST — THIS TURN IS AUTHORITATIVE:\n${latestUserRequest}` }] },
    ];

    let finalText = "";
    let toolResults = [];
    let currentContents = contents;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let apiRes;
      try {
        if (deadline - Date.now() < 4000) throw new Error("out of time");
        apiRes = await callGemini(GEMINI_API_KEY, MODEL, currentContents, toolSystemPrompt(), true, deadline);
      }
      catch (modelErr) {
        // every AI model failed (busy, retired or out of quota): answer from the live catalogue instead of a generic line
        console.error("[levi] all models failed, answering from live data:", String(modelErr && modelErr.message || modelErr).slice(0, 200));
        const live = await liveDataAnswer(latest, messages, ctx).catch(() => null);
        res.status(200).json({ reply: live || "I'm a little slow right now. Tell me what you're looking for in a few words (for example \"chips near me\" or \"black gown under 10k\") and I'll search the shops for you." });
        return;
      }
      const candidate = apiRes?.candidates?.[0];
      const calls = extractFunctionCalls(candidate);
      if (!calls.length) {
        finalText = extractText(candidate);
        break;
      }

      // Preserve the complete model content, including thought/function-call
      // metadata, then answer every requested tool call in one batch where it
      // is safe to do so. Gemini can ask for multiple independent searches in
      // one turn (for example, nearest + highest-rated comparisons).
      currentContents = [...currentContents, candidate.content];
      const responseParts = [];
      const roundResults = await Promise.all(calls.map(async (call) => {
        let args = {};
        try { args = typeof call.args === "string" ? JSON.parse(call.args) : (call.args || {}); } catch (_) {}
        try {
          const result = await executeTool(call.name, args, ctx);
          return { call, result: jsonSafe(result) || { ok: false, message: "No result." } };
        } catch (err) {
          return { call, result: { ok: false, message: "That lookup did not return a usable result." } };
        }
      }));
      toolResults.push(...roundResults.map((r) => r.result));
      for (const row of roundResults) {
        responseParts.push({ functionResponse: { name: row.call.name, response: { result: row.result }, id: row.call.id } });
      }
      currentContents.push({ role: "user", parts: responseParts });
    }

    if (!finalText) finalText = "I checked the live Levromart data. Tell me the product, vendor, sector, order or action you want and I’ll take the next step.";
    finalText = stripUnsafeTechnicalFallback(finalText);
    finalText = appendClientDirectives(finalText, toolResults);
    finalText = appendCards(finalText, toolResults);
    if (!finalText) finalText = "Tell me what you want to find or do on Levromart and I’ll handle it.";

    res.status(200).json({ reply: finalText });
  } catch (err) {
    console.error("[Levromart] Levi handler error:", err);
    res.status(500).json({ error: "Levi could not complete that request.", detail: String(err && err.message || err).slice(0, 200) });
  }
};

async function geminiOnce(apiKey, model, body, ms = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1500, ms));
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error?.message || `Gemini ${response.status}`);
    return data;
  } finally { clearTimeout(timer); }
}
async function callGemini(apiKey, model, contents, systemInstruction, withTools, deadline = Date.now() + MODEL_BUDGET_MS) {
  const body = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig: { maxOutputTokens: 1200 },
  };
  if (withTools) body.tools = [{ functionDeclarations: TOOL_DECLARATIONS }];
  // the primary model, then the newest Flash, then a long-standing stable one: Levi must not go silent because one model is busy or retired
  const chain = modelChain(model);
  let lastErr = null;
  const started = Date.now();
  for (const m of chain) {
    if (Date.now() - started > MODEL_BUDGET_MS || deadline - Date.now() < 2500) break;   // out of time: the caller answers from the live catalogue instead
    const left = Math.min(11000, deadline - Date.now() - 1000);
    try {
      const thinking = /^gemini-2\.5/.test(m) ? { thinkingBudget: 0 } : { thinkingLevel: "low" };
      const out = await geminiOnce(apiKey, m, { ...body, generationConfig: { ...body.generationConfig, thinkingConfig: thinking } }, left);
      goodModel = m; return out;
    } catch (err) {
      lastErr = err;
      console.error("[levi] model failed:", m, String(err && err.message || err).slice(0, 200));
      // only a model that rejects the thinking setting is retried (once, without it); a busy or missing model moves straight on
      if (!/think|budget|level|invalid|argument/i.test(String(err && err.message))) continue;
      try { const out = await geminiOnce(apiKey, m, body, Math.min(11000, deadline - Date.now() - 1000)); goodModel = m; return out; } catch (err2) { lastErr = err2; }
    }
  }
  throw lastErr || new Error("Gemini request failed.");
}

// for the unit test (api/chat.test.js style checks): the quick catalogue answers, without the network
module.exports._quickFind = quickFind;
