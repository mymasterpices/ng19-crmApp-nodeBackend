const mongoose = require("mongoose");

// Field names are the same as in localStorage "savedItems".
// Anything not listed here (cost price, vendor, ...) is NOT saved.

const diamondSchema = new mongoose.Schema(
  {
    shape: { type: String, default: "" },
    size: { type: String, default: "" },
    colour: { type: String, default: "" },
    clarity: { type: String, default: "" },
    diamond_weight: { type: Number, default: 0 },
    diamond_pieces: { type: Number, default: 0 },
    diamond_rate: { type: Number, default: 0 },
    diamond_amount: { type: Number, default: 0 },
  },
  { _id: false },
);

const stoneSchema = new mongoose.Schema(
  {
    stone_type: { type: String, default: "" },
    stone_weight: { type: Number, default: 0 },
    stone_pieces: { type: Number, default: 0 },
    stone_rate: { type: Number, default: 0 },
    stone_amt: { type: Number, default: 0 },
  },
  { _id: false },
);

// One product of the selection
const itemSchema = new mongoose.Schema(
  {
    jewel_code: { type: String, required: true, trim: true },
    style_code: { type: String, default: "" },
    product_category: { type: String, default: "" },
    sub_category: { type: String, default: "" },
    product_image_url: { type: String, default: "" },
    hsn_no: { type: String, default: "" },
    certificate_no: { type: String, default: "" },
    item_status: { type: String, default: "" }, // "In store", ...

    // Metal
    metal: { type: String, default: "" },
    metal_colour: { type: String, default: "" },
    material: { type: String, default: "" }, // 18 = 18K
    quality_code: { type: String, default: "" },
    purity: { type: Number, default: null },
    gross_wt: { type: Number, default: null },
    net_wt: { type: Number, default: null },
    metal_rate: { type: Number, default: 0 },
    metal_amt: { type: Number, default: 0 },

    // Making
    making_charge: { type: Number, default: 0 }, // %
    making_amt: { type: Number, default: 0 }, // fixed amount

    diamonds: { type: [diamondSchema], default: [] },
    stones: { type: [stoneSchema], default: [] },

    // Prices (null = not calculated yet: product added from the search page)
    price_before_discount: { type: Number, default: null }, // inc. GST
    subtotal_before_discount: { type: Number, default: null }, // excl. GST
    total_diamond_cost: { type: Number, default: null }, // selling value after discount
    total_stone_cost: { type: Number, default: null },
    diamond_discount_amount: { type: Number, default: 0 },
    stone_discount_amount: { type: Number, default: 0 },
    making_discount_amount: { type: Number, default: 0 },
    discount_amount: { type: Number, default: 0 },
    subtotal: { type: Number, default: null }, // after discount, excl. GST
    gst_rate: { type: Number, default: 3 },
    gst_amount: { type: Number, default: null },
    final_price: { type: Number, required: true, min: 0 }, // payable, inc. GST
  },
  { _id: false },
);

const customerCartSchema = new mongoose.Schema(
  {
    // Login that made the selection
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    items: {
      type: [itemSchema],
      validate: {
        validator: (v) => Array.isArray(v) && v.length > 0,
        message: "At least one product is required.",
      },
    },

    total: { type: Number, default: 0 }, // sum of final_price

    // false = new selection, true = checked by the sales staff
    status: { type: Boolean, default: false },

    // Selection that was last sent to the admin on WhatsApp (stops double messages)
    notifiedKey: { type: String },

    // Time of the automatic WhatsApp message (removed when it is sent or read)
    nextAlertAt: { type: Date },
  },
  {
    timestamps: true, // createdAt / updatedAt
    collection: "customerCart",
  },
);

customerCartSchema.index({ status: 1, updatedAt: -1 });

module.exports = mongoose.model("CustomerCart", customerCartSchema);
