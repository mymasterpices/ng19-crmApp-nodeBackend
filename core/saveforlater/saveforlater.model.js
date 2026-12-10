const mongoose = require("mongoose");

// One product in the saved cart
const itemSchema = new mongoose.Schema(
  {
    jewel_code: { type: String, required: true, trim: true },
    product_category: { type: String, default: "" },
    sub_category: { type: String, default: "" },
    net_wt: { type: Number, default: null },
    gross_weight: { type: Number, default: null },
    purity: { type: String, default: null },
    hsn_no: { type: String, default: null },

    list_price: { type: Number, default: 0 }, // before discount, inc. GST
    value_before_discount: { type: Number, default: 0 }, // before discount, excl. GST
    piece_discount: { type: Number, default: 0 },
    piece_discount_percent: { type: Number, default: 0 },

    making_percent: { type: Number, default: 0 },
    making_discount_percent: { type: Number, default: 0 },
    making_effective_percent: { type: Number, default: 0 },
    diamond_discount_percent: { type: Number, default: 0 },
    stone_discount_percent: { type: Number, default: 0 },

    taxable_value: { type: Number, default: 0 },
    gst_rate: { type: Number, default: 0 },
    gst_amount: { type: Number, default: 0 },
    total_diamond_cost: { type: Number, default: 0 },
    total_stone_cost: { type: Number, default: 0 },
    price: { type: Number, default: 0 }, // payable, inc. GST
  },
  { _id: false },
);

// Customer details (all optional, "Save for later" can be used without the form)
const customerSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, default: "" },
    contact_number: { type: String, trim: true, default: "" },
    address: { type: String, trim: true, default: "" },
  },
  { _id: false },
);

const saveforlaterSchema = new mongoose.Schema(
  {
    // Date the draft was created in the browser
    draftCreatedAt: { type: Date, default: null },

    customer: { type: customerSchema, default: () => ({}) },

    items: {
      type: [itemSchema],
      validate: {
        validator: (v) => Array.isArray(v) && v.length > 0,
        message: "At least one product is required.",
      },
    },

    // Cart totals
    cart_value_before_discount: { type: Number, default: 0 },
    discount_amount: { type: Number, default: 0 },
    discount_percent: { type: Number, default: 0 },
    taxable_value: { type: Number, default: 0 },
    gst_rate: { type: Number, default: null }, // null = mixed rates
    gst_amount: { type: Number, default: 0 },
    total: { type: Number, default: 0 },

    // true once the rows were also appended to Google Sheets
    sheetSynced: { type: Boolean, default: false },
  },
  {
    timestamps: true, // createdAt / updatedAt = when it was saved
    collection: "saveforlater",
  },
);

saveforlaterSchema.index({ "customer.contact_number": 1 });
saveforlaterSchema.index({ createdAt: -1 });

module.exports = mongoose.model("SaveForLater", saveforlaterSchema);
