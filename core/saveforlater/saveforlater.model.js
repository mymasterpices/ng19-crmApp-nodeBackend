const mongoose = require("mongoose");

const MOBILE_REGEX = /^[6-9]\d{9}$/;
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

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
    mobile: {
      type: String,
      required: [true, "Mobile number is required"],
      trim: true,
      match: [MOBILE_REGEX, "Enter a valid 10-digit mobile number"],
      index: true,
    },
    name: { type: String, trim: true, maxlength: 100 },
    address: { type: String, trim: true, maxlength: 500 },
    dob: { type: Date, default: null },
    anniversary: { type: Date, default: null },
    pan: {
      type: String,
      trim: true,
      uppercase: true,
      default: "",
      validate: {
        validator: (v) => !v || PAN_REGEX.test(v),
        message: "PAN must look like ABCDE1234F",
      },
    },
  },
  { timestamps: true },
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
