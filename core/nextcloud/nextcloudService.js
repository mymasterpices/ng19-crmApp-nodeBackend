const crypto = require("crypto");
const { XMLParser } = require("fast-xml-parser");

const VIDEO_MIME = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
};
const extOf = (name) => name.slice(name.lastIndexOf(".")).toLowerCase();

const CACHE_MS = 5 * 60 * 1000; // search result cache per tag
const TOKEN_MS = 6 * 3600 * 1000; // stream link lifetime

// Fails with a clear message if .env is incomplete (instead of "Cannot read properties of undefined")
function nc() {
  const { NC_URL, NC_USER, NC_APP_PASSWORD } = process.env;
  if (!NC_URL || !NC_USER || !NC_APP_PASSWORD) {
    throw new Error("NC_URL, NC_USER and NC_APP_PASSWORD must be set in .env");
  }
  return {
    base: NC_URL.replace(/\/+$/, ""),
    user: NC_USER,
    auth:
      "Basic " +
      Buffer.from(`${NC_USER}:${NC_APP_PASSWORD}`).toString("base64"),
  };
}

// ---------- Signed stream links (a <video> tag can't send the JWT header) ----------
function sign(body) {
  const secret = process.env.MEDIA_TOKEN_SECRET;
  if (!secret) throw new Error("MEDIA_TOKEN_SECRET must be set in .env");
  return crypto.createHmac("sha256", secret).update(body).digest("base64url");
}

function makeToken(filePath) {
  const body = Buffer.from(
    JSON.stringify({ p: filePath, e: Date.now() + TOKEN_MS }),
  ).toString("base64url");
  return `${body}.${sign(body)}`;
}

/** Returns the file path, or null if the link is forged, broken or expired */
function readToken(token) {
  try {
    const [body, sig] = String(token || "").split(".");
    if (!body || !sig) return null;
    const a = Buffer.from(sig);
    const b = Buffer.from(sign(body));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(body, "base64url").toString());
    return typeof data.p === "string" && data.e > Date.now() ? data.p : null;
  } catch {
    return null;
  }
}

// ---------- Nextcloud server-side SEARCH across all folders ----------
const parser = new XMLParser({
  removeNSPrefix: true,
  isArray: (n) => n === "response" || n === "propstat",
});
const cache = new Map(); // tag -> { at, videos }

async function searchVideos(tag) {
  const key = tag.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.videos;

  const { base, user, auth } = nc();
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<d:searchrequest xmlns:d="DAV:">
  <d:basicsearch>
    <d:select><d:prop><d:displayname/></d:prop></d:select>
    <d:from><d:scope><d:href>/files/${user}</d:href><d:depth>infinity</d:depth></d:scope></d:from>
    <d:where><d:like><d:prop><d:displayname/></d:prop><d:literal>%${tag}%</d:literal></d:like></d:where>
    <d:orderby/>
  </d:basicsearch>
</d:searchrequest>`;

  const res = await fetch(`${base}/remote.php/dav/`, {
    method: "SEARCH",
    headers: { Authorization: auth, "Content-Type": "text/xml" },
    body,
    signal: AbortSignal.timeout(15000), // don't hang if Nextcloud is slow or down
  });
  if (res.status !== 207)
    throw new Error(`Nextcloud SEARCH failed: HTTP ${res.status}`);

  const prefix = `/remote.php/dav/files/${user}`;
  // tag must be a whole word in the file name: DN00272_front.mp4 yes, DN002721.mp4 no
  const wholeWord = new RegExp(`(^|[^a-z0-9])${key}([^a-z0-9.]|\\.[^.]+$)`);

  const responses = parser.parse(await res.text()).multistatus?.response ?? [];
  const videos = responses
    .map((r) => decodeURIComponent(r.href))
    .filter((href) => href.includes(prefix) && !href.endsWith("/"))
    .map((href) => href.slice(href.indexOf(prefix) + prefix.length))
    .filter((p) => {
      const name = p.split("/").pop();
      return VIDEO_MIME[extOf(name)] && wholeWord.test(name.toLowerCase());
    });

  // keep the cache small: drop expired entries, cap at 1000 tags
  if (cache.size >= 1000) {
    for (const [k, v] of cache)
      if (Date.now() - v.at >= CACHE_MS) cache.delete(k);
    if (cache.size >= 1000) cache.delete(cache.keys().next().value);
  }
  cache.set(key, { at: Date.now(), videos });
  return videos;
}

/** Authenticated GET to Nextcloud, forwarding the browser's Range header */
function fetchFile(filePath, range, signal) {
  const { base, user, auth } = nc();
  const url = `${base}/remote.php/dav/files/${encodeURIComponent(user)}${filePath.split("/").map(encodeURIComponent).join("/")}`;
  return fetch(url, {
    headers: { Authorization: auth, ...(range && { Range: range }) },
    signal,
  });
}

module.exports = {
  VIDEO_MIME,
  extOf,
  makeToken,
  readToken,
  searchVideos,
  fetchFile,
};
