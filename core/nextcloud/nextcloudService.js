const crypto = require("crypto");
const { XMLParser } = require("fast-xml-parser");

const VIDEO_MIME = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
};
const extOf = (name) => name.slice(name.lastIndexOf(".")).toLowerCase();

const nc = () => ({
  base: process.env.NC_URL.replace(/\/+$/, ""),
  user: process.env.NC_USER,
  auth:
    "Basic " +
    Buffer.from(
      `${process.env.NC_USER}:${process.env.NC_APP_PASSWORD}`,
    ).toString("base64"),
});

// ---------- Signed stream links (a <video> tag can't send the JWT header) ----------
const sign = (body) =>
  crypto
    .createHmac("sha256", process.env.MEDIA_TOKEN_SECRET)
    .update(body)
    .digest("base64url");

function makeToken(filePath) {
  const body = Buffer.from(
    JSON.stringify({ p: filePath, e: Date.now() + 6 * 3600 * 1000 }),
  ).toString("base64url");
  return `${body}.${sign(body)}`;
}

function readToken(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig || sig !== sign(body)) return null;
  const data = JSON.parse(Buffer.from(body, "base64url").toString());
  return data.e > Date.now() ? data.p : null;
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
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.videos;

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
