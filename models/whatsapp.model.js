// src/modules/whatsapp/whatsapp.model.js
// History of WhatsApp documents sent from the CRM. The PDF itself is never stored.

const mongoose = require("mongoose");

// accepted = Meta took the request. sent / delivered / read / failed come from the webhook.
const STATUSES = ["accepted", "sent", "delivered", "read", "failed"];

const whatsappMessageSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    customerName: { type: String, trim: true, default: "" },
    to: { type: String, required: true, index: true }, // digits with country code, e.g. 919876543210

    documentRef: { type: String, trim: true, default: "" }, // invoice id / cart piece codes
    documentType: { type: String, default: "cart" },
    filename: { type: String, default: "" }, // empty for text-only alerts
    fileSize: { type: Number, default: 0 },

    // wamid... returned by Meta. No default: the unique index below must skip failed messages
    messageId: { type: String },
    mediaId: { type: String, default: null },
    sendMode: {
      type: String,
      enum: ["document", "template"],
      default: "document",
    },

    status: { type: String, enum: STATUSES, default: "accepted", index: true },
    statusUpdatedAt: { type: Date, default: Date.now },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },

    optIn: { type: Boolean, default: false }, // employee confirmed the customer agreed
    sentBy: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
  },
  { timestamps: true, collection: "whatsappmessages" },
);

// one history row per Meta message id
whatsappMessageSchema.index({ messageId: 1 }, { unique: true, sparse: true });
whatsappMessageSchema.index({ createdAt: -1 });

// Webhooks can arrive out of order, so a status only moves forward.
const CAN_MOVE_FROM = {
  sent: ["accepted"],
  delivered: ["accepted", "sent"],
  read: ["accepted", "sent", "delivered"],
  failed: ["accepted", "sent"],
};

whatsappMessageSchema.statics.applyStatus = function (
  messageId,
  status,
  atSeconds,
  error,
) {
  const from = CAN_MOVE_FROM[status];
  if (!from) return null; // unknown status: ignore
  return this.updateOne(
    { messageId, status: { $in: from } },
    {
      $set: {
        status,
        statusUpdatedAt: atSeconds
          ? new Date(Number(atSeconds) * 1000)
          : new Date(),
        ...(status === "failed"
          ? {
              errorCode: error?.code != null ? String(error.code) : null,
              errorMessage: error?.title || error?.message || null,
            }
          : {}),
      },
    },
  );
};

module.exports = mongoose.model("WhatsAppMessage", whatsappMessageSchema);
