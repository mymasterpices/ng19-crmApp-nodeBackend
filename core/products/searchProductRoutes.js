const express = require("express");
const router = express.Router();
const Product = require("./searchProductSchema");
const { google } = require("googleapis");

const axios = require("axios");

const viewerReadOnly = require("../../middleware/viewerReadOnly");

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
const spreadsheetId = process.env.GOOGLE_SHEET_ID;
const SHEET_NAME = "SaveforLater";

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
  viewerReadOnly,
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
            collection: data.collection,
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
      Product.distinct("collection"),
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
    if (collection) filter.collection = exactCI(collection);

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
router.get("/gati/:code", async (req, res) => {
  try {
    await gati.ensureFresh();
    const p = await gati.getByCode(req.params.code);
    res.status(200).json({ status: true, data: p ? [p] : [] });
  } catch (e) {
    gatiError(res, e);
  }
});

// Paged + filtered list
// ?page=1&limit=20&category=&sub_category=&collection=&stone_type=&make=&avail=store|all
//  &goldWt=5-10&diaWt=0.5-1&priceMin=&priceMax=&cNoMin=&cNoMax=&sort=best|price_asc|price_desc|new|wt
router.get("/gati", async (req, res) => {
  try {
    await gati.ensureFresh();
    res.status(200).json(gati.query(req.query));
  } catch (e) {
    gatiError(res, e);
  }
});

// SAVE FOR LATER, SAVE DATA TO GOOGLE SHEET
// Save invoice draft to Google Sheets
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

    const spreadsheetId = process.env.GOOGLE_SHEET_ID;
    const sheetName = "SaveforLater";

    if (!spreadsheetId) {
      throw new Error("GOOGLE_SHEET_ID is missing.");
    }

    // 2. Define Google Sheet column headings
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
    ];

    const range = `'${sheetName}'!A1:AE1`;

    // 3. Verify that the SaveforLater tab exists
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties",
    });

    const sheetExists = spreadsheet.data.sheets?.some(
      (sheet) => sheet.properties?.title === sheetName,
    );

    if (!sheetExists) {
      return res.status(400).json({
        success: false,
        message: `Google Sheet tab "${sheetName}" does not exist.`,
      });
    }

    // 4. Check whether headings already exist
    const headerResponse = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    });

    const existingHeaders = headerResponse.data.values?.[0] || [];

    if (existingHeaders.length === 0) {
      // Add headings if the sheet is empty
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: "RAW",
        requestBody: {
          values: [headers],
        },
      });
    } else {
      // Prevent writing data under incorrect column headings
      const headersMatch =
        headers.length === existingHeaders.length &&
        headers.every((header, index) => header === existingHeaders[index]);

      if (!headersMatch) {
        return res.status(409).json({
          success: false,
          message:
            "Existing Google Sheet headers do not match the expected format. Please check the SaveforLater tab.",
        });
      }
    }

    // 5. Prepare invoice-level information
    const savedAt = new Date().toISOString();

    // 6. Convert each product into one spreadsheet row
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
    ]);

    // 7. Append product rows to Google Sheets
    const appendResponse = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${sheetName}'!A:AE`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: {
        values: rows,
      },
    });

    // 8. Send success response
    return res.status(200).json({
      success: true,
      message: "Invoice draft saved successfully.",
      totalSaved: rows.length,
      spreadsheetUpdatedRange:
        appendResponse.data.updates?.updatedRange || null,
    });
  } catch (error) {
    console.error("Save for Later Google Sheets Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to save invoice draft to Google Sheets.",
      error: error.message,
    });
  }
});

module.exports = router;
