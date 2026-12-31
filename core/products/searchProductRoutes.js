const express = require("express");
const router = express.Router();
const Product = require("./searchProductSchema");
const { google } = require("googleapis");

const authorizeRoles = require("../../middleware/checkRoles");
const staffOnly = authorizeRoles("user", "admin", "superadmin");

const SaveForLater = require("../saveforlater/saveforlater.model");

const multer = require("multer");
const csv = require("csv-parser");
const fs = require("fs");
const path = require("path");

const auth = new google.auth.GoogleAuth({
  credentials: {
    client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
  },
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

const sheets = google.sheets({
  version: "v4",
  auth,
});
// 3. Save to Google Sheets
const spreadsheetId = process.env.FEEDBBACK_GOOGLE_SHEET_ID;
const sheetName = "SaveforLater";

if (!spreadsheetId) {
  throw new Error("FEEDBBACK_GOOGLE_SHEET_ID is missing.");
}

// Ensure uploads folder exists
const uploadFolder = path.join(__dirname, "../uploads/csv");
if (!fs.existsSync(uploadFolder)) {
  fs.mkdirSync(uploadFolder, { recursive: true });
}

// Setup multer with file validation
const upload = multer({
  dest: uploadFolder,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "text/csv" || file.originalname.endsWith(".csv")) {
      cb(null, true);
    } else {
      cb(new Error("Only CSV files are allowed!"), false);
    }
  },
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
});

// ---------------------- HELPER: DETECT DELIMITER ----------------------
function detectDelimiter(filePath) {
  const sample = fs.readFileSync(filePath, { encoding: "utf8" }).slice(0, 1024);
  const delimiters = [",", ";", "\t", "|"];
  let maxCount = 0;
  let detectedDelimiter = ",";

  delimiters.forEach((delimiter) => {
    const count = (sample.match(new RegExp(`\\${delimiter}`, "g")) || [])
      .length;
    if (count > maxCount) {
      maxCount = count;
      detectedDelimiter = delimiter;
    }
  });

  console.log(`🔍 Detected delimiter: "${detectedDelimiter}"`);
  return detectedDelimiter;
}

// ---------------------- HELPERS: QUERY ----------------------
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactCI = (v) => new RegExp(`^${escapeRegex(v.trim())}$`, "i");

// ---------------------- CSV UPLOAD (unchanged) ----------------------
router.post(
  "/upload-csv",
  authorizeRoles("admin", "superadmin"),
  upload.single("file"),
  (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    const delimiter = detectDelimiter(req.file.path);
    const productsMap = {};
    let lastJewelCode = null;
    let rowCount = 0;

    const parseNumber = (val) => {
      if (val === null || val === undefined || val === "") return undefined;
      const cleaned = String(val).replace(/,/g, "");
      const num = parseFloat(cleaned);
      return isNaN(num) ? undefined : num;
    };

    fs.createReadStream(req.file.path, { encoding: "utf8" })
      .pipe(
        csv({
          separator: delimiter,
          skipEmptyLines: true,
          trim: true,
          mapHeaders: ({ header }) =>
            header.trim().toLowerCase().replace(/\s+/g, "_"),
        }),
      )
      .on("data", (data) => {
        rowCount++;

        let jewelCode = data.jewel_code
          ? data.jewel_code.trim()
          : lastJewelCode;
        if (!jewelCode) return;
        lastJewelCode = jewelCode;

        // Initialize Product if it doesn't exist
        if (!productsMap[jewelCode]) {
          productsMap[jewelCode] = {
            product_category: data.product_category,
            sub_category: data.sub_category,
            quality_code: data.quality_code,
            jewel_code: jewelCode,
            material: data.material,
            mrp: parseNumber(data.mrp),
            metal_amt: parseNumber(data.metal_amt),
            making_charge: parseNumber(data.making_charge),
            gross_wt: parseNumber(data.gross_wt),
            net_wt: parseNumber(data.net_wt),
            discount_amount: parseNumber(data.discount_amount),
            final_price: parseNumber(data.final_price),
            collectionName: data.collection,
            product_image_url: data.product_image_url,
            gender: data.gender,
            making_amt: parseNumber(data.making_amt),
            diamonds: [],
            stones: [],
          };
        }

        // Map Diamond Data (Matches diamondSchema)
        if (data.dia_wt || data.dia_amt) {
          productsMap[jewelCode].diamonds.push({
            diamond_colour: data.diamond_colour,
            diamond_clarity: data.diamond_clarity,
            dia_wt: parseNumber(data.dia_wt),
            dia_amt: parseNumber(data.dia_amt),
            dia_size: data.dia_size,
            diamond_shape: data.diamond_shape,
            dia_rate: parseNumber(data.dia_rate),
            diamond_pcs: parseNumber(data.diamond_pcs),
          });
        }

        // Map Stone Data (Matches color_stoneSchema)
        if (data.stone_wt || data.stone_amt) {
          productsMap[jewelCode].stones.push({
            stone_wt: parseNumber(data.stone_wt),
            stone_amt: parseNumber(data.stone_amt),
            stone_type: data.stone_type,
            stone_pcs: parseNumber(data.stone_pcs),
            stone_rate: parseNumber(data.stone_rate),
          });
        }
      })
      .on("end", async () => {
        try {
          const products = Object.values(productsMap);
          await Product.deleteMany({}); // Clears existing collection
          const inserted = await Product.insertMany(products);

          fs.unlink(req.file.path, () => {}); // Cleanup file
          res.json({ message: "Import successful", count: inserted.length });
        } catch (error) {
          res
            .status(500)
            .json({ message: "Database Error", error: error.message });
        }
      })
      .on("error", (err) => {
        res.status(500).json({ message: "Parse Error", error: err.message });
      });
  },
);

// ---------------------- SEARCH (case-insensitive tag) ----------------------
router.post("/search", async (req, res) => {
  try {
    const { jewel_code } = req.body;

    if (!jewel_code) {
      return res.status(400).json({ message: "jewel_code is required" });
    }

    const products = await Product.find({ jewel_code: exactCI(jewel_code) });
    res.status(200).json(products);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Something went wrong!" });
  }
});

// ---------------------- FILTER OPTIONS (for the UI) ----------------------
// GET /products/filters
router.get("/filters", async (req, res) => {
  try {
    const clean = (arr) =>
      [
        ...new Set(arr.map((v) => String(v || "").trim()).filter(Boolean)),
      ].sort();

    const [
      categories,
      sub_categories,
      materials,
      genders,
      collections,
      stone_types,
      hasDiamond,
    ] = await Promise.all([
      Product.distinct("product_category"),
      Product.distinct("sub_category"),
      Product.distinct("material"),
      Product.distinct("gender"),
      Product.distinct("collectionName"),
      Product.distinct("stones.stone_type"),
      Product.exists({ "diamonds.0": { $exists: true } }),
    ]);

    // material looks like GW18 / PL950 -> metal "GW" + purity "18"
    const metals = new Set();
    const purities = new Set();
    materials.forEach((m) => {
      const x = /^([A-Za-z]+)(\d+)$/.exec(String(m || "").trim());
      if (x) {
        metals.add(x[1].toUpperCase());
        purities.add(x[2]);
      }
    });

    res.json({
      categories: clean(categories),
      sub_categories: clean(sub_categories),
      metals: [...metals].sort(),
      purities: [...purities].sort((a, b) => a - b),
      genders: clean(genders),
      collections: clean(collections),
      stone_types: clean([...(hasDiamond ? ["Diamond"] : []), ...stone_types]),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Something went wrong!" });
  }
});

// ---------------------- GET ALL PRODUCTS (paginated + filters) ----------------------
// GET /products?page=1&limit=12&sort=new&category=Rings&gender=Women&metal=GW&purity=18
router.get("/", async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 12, 1), 100);
    const {
      category,
      sub_category,
      gender,
      collection,
      metal,
      purity,
      stone_type,
      maxPrice,
      sort,
    } = req.query;

    const filter = {};
    if (category) filter.product_category = exactCI(category);
    if (sub_category) filter.sub_category = exactCI(sub_category);
    if (gender) filter.gender = exactCI(gender);
    if (collection) filter.collectionName = exactCI(collection);

    if (metal || purity) {
      const m = metal ? escapeRegex(metal) : "[A-Za-z]+";
      const p = purity ? escapeRegex(purity) : "\\d+";
      filter.material = new RegExp(`^${m}${p}$`, "i");
    }

    if (stone_type) {
      if (stone_type.toLowerCase() === "diamond") {
        filter["diamonds.0"] = { $exists: true };
      } else {
        filter["stones.stone_type"] = exactCI(stone_type);
      }
    }

    const max = parseFloat(maxPrice);
    if (!isNaN(max)) filter.final_price = { $lte: max };

    // _id is the tiebreaker so pages never repeat or skip items
    const sortMap = {
      new: { createdAt: -1, _id: -1 },
      price_asc: { final_price: 1, _id: 1 },
      price_desc: { final_price: -1, _id: -1 },
    };

    const [data, total] = await Promise.all([
      Product.find(filter)
        .sort(sortMap[sort] || sortMap.new)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);

    res
      .status(200)
      .json({ data, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Something went wrong!" });
  }
});

// ---------------------- GATI EXTERNAL API (ERP) ----------------------
const gati = require("../../services/gati.service");

// Customers must never receive cost prices or the vendor name
const PRIVATE_FIELD = /cost|vendor/i;
const hidePrivate = (value) =>
  Array.isArray(value)
    ? value.map(hidePrivate)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => !PRIVATE_FIELD.test(key))
            .map(([key, v]) => [key, hidePrivate(v)]),
        )
      : value;
const forUser = (req, products) =>
  req.user?.role === "customer" ? hidePrivate(products) : products;

function gatiError(res, error) {
  console.error("Gati API request failed:", {
    message: error.message,
    status: error.response?.status,
  });
  if (error.code === "GATI_CONFIG") {
    return res.status(500).json({ message: error.message });
  }
  // Internal logs only. Never expose the upstream response or the token.
  return res.status(502).json({
    message: "Unable to retrieve products from external provider",
  });
}

// Filter options (categories, collections, ...)
router.get("/gati/filters", async (req, res) => {
  try {
    await gati.ensureFresh();
    res.status(200).json(gati.getFilters());
  } catch (e) {
    gatiError(res, e);
  }
});

// Force a refresh from the ERP (protect this with your admin middleware)
router.post("/gati/refresh", async (req, res) => {
  try {
    await gati.ensureFresh({ force: true });
    res.status(200).json({ message: "Refreshed" });
  } catch (e) {
    gatiError(res, e);
  }
});

// One jewel by code
// Searches Gati only:
//  1. a failed cache refresh does not block the lookup (uses the cached list)
//  2. tries the code as typed, trimmed and upper-case
//  3. not in the cache → forces ONE fresh pull from Gati and tries again
//     (throttled, so wrong codes cannot flood the ERP)
//  4. Gati 404 → normal "not found" (empty list), not a 502
let lastForcedRefresh = 0;
const FORCED_REFRESH_GAP_MS = 60 * 1000;

router.get("/gati/:code", async (req, res) => {
  const raw = String(req.params.code ?? "");
  const code = raw.trim();
  if (!code) {
    return res.status(400).json({ message: "jewel_code is required" });
  }

  const variants = [...new Set([code, code.toUpperCase(), raw])];

  const lookup = async () => {
    for (const c of variants) {
      const p = await gati.getByCode(c);
      if (p) return p;
    }
    return null;
  };

  try {
    // 1. refresh the cache; if that fails, keep going with what is cached
    let refreshError = null;
    try {
      await gati.ensureFresh();
    } catch (e) {
      refreshError = e;
      console.error("Gati refresh failed, using cached data:", {
        code,
        message: e.message,
        status: e.response?.status,
      });
    }

    // 2. look it up
    let p = await lookup();

    // 3. not found → one forced refresh (new products), then try again
    if (!p && Date.now() - lastForcedRefresh > FORCED_REFRESH_GAP_MS) {
      lastForcedRefresh = Date.now();
      try {
        await gati.ensureFresh({ force: true });
        refreshError = null;
        p = await lookup();
      } catch (e) {
        refreshError = e;
      }
    }

    if (p) {
      return res.status(200).json({ status: true, data: forUser(req, [p]) });
    }

    // nothing cached and Gati could not be reached → real error
    if (refreshError && refreshError.response?.status !== 404) {
      return gatiError(res, refreshError);
    }

    return res.status(200).json({ status: true, data: [] });
  } catch (e) {
    console.error("Gati lookup failed:", {
      code,
      message: e.message,
      status: e.response?.status,
    });
    // 4. Gati says the item does not exist
    if (e.response?.status === 404) {
      return res.status(200).json({ status: true, data: [] });
    }
    return gatiError(res, e);
  }
});

// Paged + filtered list
// ?page=1&limit=20&category=&sub_category=&collection=&stone_type=&make=&avail=store|all
//  &karat=18,22&goldWt=5-10&diaWt=0.5-1&priceMin=&priceMax=&cNoMin=&cNoMax=&sort=best|price_asc|price_desc|new|wt
router.get("/gati", async (req, res) => {
  try {
    await gati.ensureFresh();
    const result = gati.query(req.query);
    res.status(200).json({ ...result, data: forUser(req, result.data) });
  } catch (e) {
    gatiError(res, e);
  }
});

// SAVE FOR LATER, SAVE DATA TO DATABASE + GOOGLE SHEET
// Requires at the top of the routes file:
//   const SaveForLater = require("../saveforlater/saveforlater.model");
//   const sheets = google.sheets({ version: "v4", auth });

router.post("/save-for-later", async (req, res) => {
  try {
    const draft = req.body.draft;

    // 1. Validate invoice draft
    if (!draft || typeof draft !== "object") {
      return res.status(400).json({
        success: false,
        message: "Invoice draft is required.",
      });
    }

    if (!Array.isArray(draft.items) || draft.items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Invoice draft must contain at least one product.",
      });
    }

    // Customer details (optional: empty when "Save for later" is used without the form)
    const customer =
      draft.customer && typeof draft.customer === "object"
        ? draft.customer
        : {};

    const customerName = String(customer.name ?? "").trim();
    const customerContact = String(customer.contact_number ?? "").trim();
    const customerAddress = String(customer.address ?? "").trim();
    const customerPan = String(customer.pan ?? "")
      .trim()
      .toUpperCase();

    // Empty / invalid dates are stored as null instead of "Invalid Date"
    const toDate = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const customerDob = toDate(customer.dob);
    const customerAnniversary = toDate(customer.anniversary);

    // 2. Save to the database (collection: saveforlater)
    let savedDoc;
    try {
      savedDoc = await SaveForLater.create({
        draftCreatedAt: draft.createdAt ? new Date(draft.createdAt) : null,
        customer: {
          name: customerName,
          mobile: customerContact, // schema field is "mobile"
          address: customerAddress,
          dob: customerDob,
          anniversary: customerAnniversary,
          pan: customerPan,
        },
        items: draft.items,
        cart_value_before_discount: draft.cart_value_before_discount,
        discount_amount: draft.discount_amount,
        discount_percent: draft.discount_percent,
        taxable_value: draft.taxable_value,
        gst_rate: draft.gst_rate,
        gst_amount: draft.gst_amount,
        total: draft.total,
      });
    } catch (dbError) {
      console.error("Save for Later DB Error:", dbError);

      return res.status(dbError.name === "ValidationError" ? 400 : 500).json({
        success: false,
        message: "Failed to save invoice draft to the database.",
        error: dbError.message,
      });
    }

    // 3. Save to Google Sheets
    const spreadsheetId = process.env.FEEDBBACK_GOOGLE_SHEET_ID;
    const sheetName = "SaveforLater";

    if (!spreadsheetId) {
      throw new Error("FEEDBBACK_GOOGLE_SHEET_ID is missing.");
    }

    // Define Google Sheet column headings (37 columns = A:AK)
    const headers = [
      "Saved At",
      "Draft Created At",
      "Cart Value Before Discount",
      "Discount Amount",
      "Discount Percent",
      "Taxable Value",
      "GST Rate",
      "GST Amount",
      "Grand Total",

      "Jewel Code",
      "Product Category",
      "Sub Category",
      "Net Weight",
      "Gross Weight",
      "Purity",
      "HSN Number",
      "List Price",
      "Value Before Discount",
      "Piece Discount",
      "Piece Discount Percent",
      "Making Percent",
      "Making Discount Percent",
      "Making Effective Percent",
      "Diamond Discount Percent",
      "Stone Discount Percent",
      "Taxable Product Value",
      "Product GST Rate",
      "Product GST Amount",
      "Total Diamond Cost",
      "Total Stone Cost",
      "Product Price",

      // Customer details
      "Customer Name",
      "Contact Number",
      "Address",
      "Date of Birth",
      "Anniversary",
      "PAN",
    ];

    // Older sheet layouts that can be upgraded in place
    const LEGACY_COUNT_31 = 31; // before customer columns
    const LEGACY_COUNT_34 = 34; // customer name / contact / address only
    const legacyHeaders31 = headers.slice(0, LEGACY_COUNT_31);
    const legacyHeaders34 = headers.slice(0, LEGACY_COUNT_34);

    // 37 columns = A:AK
    const range = `'${sheetName}'!A1:AK1`;

    // Verify that the SaveforLater tab exists
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties",
    });

    const sheetProps = spreadsheet.data.sheets?.find(
      (sheet) => sheet.properties?.title === sheetName,
    )?.properties;

    if (!sheetProps) {
      return res.status(400).json({
        success: false,
        message: `Google Sheet tab "${sheetName}" does not exist.`,
        savedToDatabase: true,
        id: savedDoc._id,
      });
    }

    // Make sure the tab has enough columns (a 34-column tab cannot hold 37)
    const currentColumns = sheetProps.gridProperties?.columnCount ?? 0;
    if (currentColumns < headers.length) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              appendDimension: {
                sheetId: sheetProps.sheetId,
                dimension: "COLUMNS",
                length: headers.length - currentColumns,
              },
            },
          ],
        },
      });
    }

    // Check whether headings already exist
    const headerResponse = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    });

    const existingHeaders = headerResponse.data.values?.[0] || [];

    const sameHeaders = (a, b) =>
      a.length === b.length && a.every((header, index) => header === b[index]);

    if (existingHeaders.length === 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: "RAW",
        requestBody: { values: [headers] },
      });
    } else if (sameHeaders(headers, existingHeaders)) {
      // Headings are already up to date
    } else if (
      sameHeaders(legacyHeaders31, existingHeaders) ||
      sameHeaders(legacyHeaders34, existingHeaders)
    ) {
      // Old layout: write the full 37 headings
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: "RAW",
        requestBody: { values: [headers] },
      });
    } else {
      return res.status(409).json({
        success: false,
        message:
          "Existing Google Sheet headers do not match the expected format. Please check the SaveforLater tab.",
        savedToDatabase: true,
        id: savedDoc._id,
      });
    }

    // Use the same timestamp as the database record
    const savedAt = savedDoc.createdAt.toISOString();

    // "YYYY-MM-DD" for the sheet (blank when not provided)
    const toSheetDate = (d) => (d ? d.toISOString().slice(0, 10) : "");

    // Convert each product into one spreadsheet row
    const rows = draft.items.map((item) => [
      // Invoice-level fields
      savedAt,
      draft.createdAt ?? "",
      draft.cart_value_before_discount ?? "",
      draft.discount_amount ?? "",
      draft.discount_percent ?? "",
      draft.taxable_value ?? "",
      draft.gst_rate ?? "",
      draft.gst_amount ?? "",
      draft.total ?? "",

      // Product-level fields
      item.jewel_code ?? "",
      item.product_category ?? "",
      item.sub_category ?? "",
      item.net_wt ?? "",
      item.gross_weight ?? "",
      item.purity ?? "",
      item.hsn_no ?? "",
      item.list_price ?? "",
      item.value_before_discount ?? "",
      item.piece_discount ?? "",
      item.piece_discount_percent ?? "",
      item.making_percent ?? "",
      item.making_discount_percent ?? "",
      item.making_effective_percent ?? "",
      item.diamond_discount_percent ?? "",
      item.stone_discount_percent ?? "",
      item.taxable_value ?? "",
      item.gst_rate ?? "",
      item.gst_amount ?? "",
      item.total_diamond_cost ?? "",
      item.total_stone_cost ?? "",
      item.price ?? "",

      // Customer fields (same on every row of this invoice)
      customerName,
      customerContact,
      customerAddress,
      toSheetDate(customerDob),
      toSheetDate(customerAnniversary),
      customerPan,
    ]);

    // Append product rows to Google Sheets
    const appendResponse = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${sheetName}'!A:AK`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: rows },
    });

    // Mark the database record as synced to Google Sheets
    await SaveForLater.updateOne(
      { _id: savedDoc._id },
      { $set: { sheetSynced: true } },
    );

    // 4. Send success response
    return res.status(200).json({
      success: true,
      message: "Invoice draft saved successfully.",
      id: savedDoc._id,
      totalSaved: rows.length,
      spreadsheetUpdatedRange:
        appendResponse.data.updates?.updatedRange || null,
    });
  } catch (error) {
    console.error("Save for Later Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to save invoice draft.",
      error: error.message,
    });
  }
});

// GET /api/products/save-for-later/customer/:mobile
// Latest saved customer details for this mobile number (used to auto-fill the cart form)
router.get("/save-for-later/customer/:mobile", staffOnly, async (req, res) => {
  try {
    const mobile = String(req.params.mobile || "").replace(/\D/g, "");
    if (mobile.length < 4 || mobile.length > 15) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid mobile number." });
    }

    const doc = await SaveForLater.findOne({
      "customer.mobile": mobile,
      "customer.name": { $nin: ["", null] },
    })
      .sort({ createdAt: -1 })
      .select("customer")
      .lean();

    if (!doc) return res.status(200).json({ success: true, customer: null });

    const c = doc.customer || {};
    const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

    return res.status(200).json({
      success: true,
      customer: {
        name: c.name || "",
        mobile: c.mobile || "",
        address: c.address || "",
        pan: c.pan || "",
        dob: day(c.dob),
        anniversary: day(c.anniversary),
      },
    });
  } catch (error) {
    console.error("Customer lookup error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Customer lookup failed." });
  }
});

module.exports = router;
