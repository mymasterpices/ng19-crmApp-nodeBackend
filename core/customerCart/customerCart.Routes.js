const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();

const CustomerCart = require("./customerCart.Schema");
const authorizeRoles = require("../../middleware/checkRoles");
const { sendSelectionAlert } = require("../../services/selectionAlert.service");

// verifyToken is applied in app.js
const customerOnly = authorizeRoles("customer");
const staffOnly = authorizeRoles("user", "admin", "superadmin");

const MAX_ITEMS = 50;

// Sum of final_price, rounded to 2 decimals
const totalOf = (items) =>
  Math.round(items.reduce((sum, i) => sum + (i.final_price || 0), 0) * 100) /
  100;

// Same products at the same prices = same selection
const keyOf = (items) =>
  items
    .map((i) => `${i.jewel_code}|${i.final_price}`)
    .sort()
    .join();

const sendError = (res, error, message) => {
  console.error("Customer cart error:", error);
  const badData =
    error.name === "ValidationError" || error.name === "CastError";
  return res.status(badData ? 400 : 500).json({
    success: false,
    message,
    ...(badData && { error: error.message }),
  });
};

// Text of the problem, or null when the list is fine
const itemsProblem = (items) => {
  if (!Array.isArray(items) || items.some((i) => !i || typeof i !== "object")) {
    return "Items must be a list of products.";
  }
  if (items.length > MAX_ITEMS) {
    return `A cart can have at most ${MAX_ITEMS} products.`;
  }
  return null;
};

// Update the open selection, or create a new one
const saveSelection = async (user, items) => {
  const last = await CustomerCart.findOne({ user }).sort({ createdAt: -1 });
  const cart = last && !last.status ? last : new CustomerCart({ user });
  cart.items = items;
  cart.total = totalOf(cart.items);

  // Already checked and nothing changed: no new notification
  if (last?.status && keyOf(last.items) === keyOf(cart.items)) return last;
  return cart.save();
};

// ---------------------- CUSTOMER ----------------------

// POST /api/customer-cart   { items: savedItems }   (or savedItems itself)
// Saves the localStorage "savedItems" to MongoDB (status starts as false).
//  - selection not checked yet -> the same record is updated (no duplicates)
//  - selection already checked -> a changed cart becomes a new record
//  - empty cart                -> the unchecked record is removed
router.post("/", async (req, res) => {
  try {
    // 1. Validate
    const items = Array.isArray(req.body) ? req.body : req.body?.items;
    const problem = itemsProblem(items);
    if (problem) {
      return res.status(400).json({ success: false, message: problem });
    }

    const user = req.user.userId;

    // 2. The customer removed everything
    if (items.length === 0) {
      await CustomerCart.deleteMany({ user, status: false });
      return res
        .status(200)
        .json({ success: true, message: "Cart is empty.", id: null, total: 0 });
    }

    // 3. Save
    const cart = await saveSelection(user, items);

    // 4. Response
    return res.status(200).json({
      success: true,
      message: "Selection saved successfully.",
      id: cart._id,
      totalSaved: cart.items.length,
      total: cart.total,
      status: cart.status,
    });
  } catch (error) {
    return sendError(res, error, "Failed to save the selection.");
  }
});

// POST /api/customer-cart/send   { items: savedItems }
// "Mark Selection" button: saves the selection and sends it to the admin on WhatsApp.
// Only a selection with status false is sent, and only once. A changed selection
// becomes a new one (status false) and is sent again.
router.post("/send", customerOnly, async (req, res) => {
  try {
    const items = req.body?.items;
    const problem = itemsProblem(items);
    if (problem || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: problem || "Your cart is empty.",
      });
    }

    const cart = await saveSelection(req.user.userId, items);
    const log = (text) =>
      console.log(`[Selection] ${req.user.username} (${cart._id}): ${text}`);
    log(
      `Mark Selection pressed, ${cart.items.length} products, total ${cart.total}`,
    );

    // WhatsApp goes out only for a new selection (status false), never for one the
    // staff already checked (status true). Only one request can claim it, so a
    // double click sends one message.
    const key = keyOf(cart.items);
    const claim = await CustomerCart.updateOne(
      { _id: cart._id, status: false, notifiedKey: { $ne: key } },
      { $set: { notifiedKey: key } },
      { timestamps: false },
    );

    let whatsapp; // what happened, also returned to the browser
    if (claim.modifiedCount === 1) {
      const sent = await sendSelectionAlert({
        customerName: req.user.username,
        items: cart.items,
        total: cart.total,
      });
      whatsapp = sent ? "sent" : "failed";
      log(
        sent
          ? `WhatsApp accepted ${sent} message(s)`
          : "WhatsApp NOT sent, see the error above",
      );

      // Nobody got it: allow another try
      if (!sent) {
        await CustomerCart.updateOne(
          { _id: cart._id, notifiedKey: key },
          { $set: { notifiedKey: "" } },
          { timestamps: false },
        );
      }
    } else if (cart.status) {
      whatsapp = "already-read";
      log("WhatsApp skipped: staff already read this selection (status true)");
    } else {
      whatsapp = "already-sent";
      log("WhatsApp skipped: this same selection was already sent");
    }

    // The selection is saved and on the CRM bell even if WhatsApp failed
    return res.status(200).json({
      success: true,
      message: "Selection sent successfully.",
      id: cart._id,
      total: cart.total,
      whatsapp,
    });
  } catch (error) {
    return sendError(res, error, "Failed to send the selection.");
  }
});

// GET /api/customer-cart/mine -> my unchecked selection (refill "savedItems" after login)
router.get("/mine", async (req, res) => {
  try {
    const cart = await CustomerCart.findOne({
      user: req.user.userId,
      status: false,
    }).lean();
    return res.status(200).json({ success: true, items: cart?.items ?? [] });
  } catch (error) {
    return sendError(res, error, "Failed to load the cart.");
  }
});

// ---------------------- SALES STAFF / ADMIN ----------------------

// user -> customerName (login name); notifiedKey is internal, so it is left out
const withName = ({ user, notifiedKey, ...cart }) => ({
  ...cart,
  customerName: user?.username ?? "",
});

// GET /api/customer-cart               -> all selections, latest change first
// GET /api/customer-cart?status=false  -> only new ones (or true = checked)
router.get("/", async (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status === "true" || status === "false") {
      filter.status = status === "true";
    }

    const [carts, unread] = await Promise.all([
      CustomerCart.find(filter)
        .sort({ updatedAt: -1 })
        .populate("user", "username")
        .lean(),
      CustomerCart.countDocuments({ status: false }), // number for the bell
    ]);

    return res.status(200).json({
      success: true,
      count: carts.length,
      unread,
      data: carts.map(withName),
    });
  } catch (error) {
    return sendError(res, error, "Failed to load selections.");
  }
});

// A wrong id returns 400 on every /:id route
router.param("id", (req, res, next, id) =>
  mongoose.isValidObjectId(id)
    ? next()
    : res.status(400).json({ success: false, message: "Invalid cart id." }),
);

// GET /api/customer-cart/:id -> one selection
router.get("/:id", staffOnly, async (req, res) => {
  try {
    const cart = await CustomerCart.findById(req.params.id)
      .populate("user", "username")
      .lean();
    if (!cart) {
      return res
        .status(404)
        .json({ success: false, message: "Cart not found." });
    }
    return res.status(200).json({ success: true, data: withName(cart) });
  } catch (error) {
    return sendError(res, error, "Failed to load the selection.");
  }
});

// PATCH /api/customer-cart/:id/status   { "status": true | false }
router.patch("/:id/status", staffOnly, async (req, res) => {
  try {
    const status = req.body?.status;
    if (typeof status !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "Status must be true or false." });
    }
    const cart = await CustomerCart.findByIdAndUpdate(
      req.params.id,
      { $set: { status } },
      { returnDocument: "after", timestamps: false }, // keep the selection time
    ).lean();
    if (!cart) {
      return res
        .status(404)
        .json({ success: false, message: "Cart not found." });
    }
    return res.status(200).json({
      success: true,
      message: "Status updated successfully.",
      id: cart._id,
      status: cart.status,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update the status.");
  }
});

// DELETE /api/customer-cart/:id -> admin only
router.delete(
  "/:id",
  authorizeRoles("admin", "superadmin"),
  async (req, res) => {
    try {
      const cart = await CustomerCart.findByIdAndDelete(req.params.id);
      if (!cart) {
        return res
          .status(404)
          .json({ success: false, message: "Cart not found." });
      }
      return res
        .status(200)
        .json({ success: true, message: "Cart deleted successfully." });
    } catch (error) {
      return sendError(res, error, "Failed to delete the selection.");
    }
  },
);

module.exports = router;
