// core/whatsapp/whatsapp.routes.js
// Two routers:
//   sendRouter    -> POST /api/whatsapp/send-pdf   (verifyToken + viewerReadOnly are applied in app.js)
//   webhookRouter -> /api/whatsapp/webhook         (public, called by Meta, signature-checked)

const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const mongoose = require("mongoose");

const whatsapp = require("../services/whatsapp.service");
const WhatsAppMessage = require("../models/whatsapp.model");

const sendRouter = express.Router();
const webhookRouter = express.Router();

// ─────────────────────────────────────────────
// Upload (memory only, nothing is written to disk)
// ─────────────────────────────────────────────
// WhatsApp accepts documents up to 100 MB; a CRM PDF should never be near that.
const MAX_PDF_BYTES =
  (Number(process.env.WHATSAPP_MAX_PDF_MB) || 15) * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 12 },
});

const uploadPdf = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.code === "LIMIT_FILE_SIZE";
    return res.status(tooBig ? 413 : 400).json({
      success: false,
      message: tooBig
        ? `PDF is too large (max ${MAX_PDF_BYTES / 1024 / 1024} MB).`
        : "Invalid upload.",
    });
  });

// ─────────────────────────────────────────────
// Validation helpers
// ─────────────────────────────────────────────
/** "+91 98765-43210" -> "919876543210". Returns null when it is not a valid international number. */
function normalizePhone(input) {
  const digits = String(input ?? "").replace(/\D/g, "");
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null; // E.164: country code first, max 15 digits
}

/** Real PDFs start with "%PDF-" (the mimetype alone can be faked). */
const looksLikePdf = (buf) =>
  buf?.length > 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-";

function cleanFilename(name) {
  let n = String(name ?? "document.pdf")
    .replace(/[\\/]/g, "_") // no paths
    .replace(/[\u0000-\u001f"<>:|?*]/g, "") // control and reserved characters
    .trim()
    .slice(0, 100);
  if (!n) n = "document.pdf";
  if (!/\.pdf$/i.test(n)) n += ".pdf";
  return n;
}

const optional = (v, max) =>
  String(v ?? "")
    .trim()
    .slice(0, max);

// ─────────────────────────────────────────────
// POST /api/whatsapp/send-pdf
// multipart: file (PDF) + to + optIn [+ filename, caption, customerName, customerId, documentRef]
// ─────────────────────────────────────────────
sendRouter.post("/send-pdf", uploadPdf, async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({
        success: false,
        message: "PDF file is required (field name: file).",
      });
    }
    if (file.mimetype !== "application/pdf" || !looksLikePdf(file.buffer)) {
      return res
        .status(400)
        .json({ success: false, message: "Only valid PDF files are allowed." });
    }

    const to = normalizePhone(req.body.to);
    if (!to) {
      return res.status(400).json({
        success: false,
        message:
          "Enter a valid WhatsApp number with country code (e.g. 919876543210).",
      });
    }

    // Meta requires customer opt-in before business messages
    if (String(req.body.optIn) !== "true") {
      return res.status(400).json({
        success: false,
        message:
          "Customer consent (opt-in) to receive WhatsApp messages is required.",
      });
    }

    const filename = cleanFilename(req.body.filename);
    const caption = optional(req.body.caption, 1024);
    const customerName = optional(req.body.customerName, 100);
    const documentRef = optional(req.body.documentRef, 200);
    const customerId = mongoose.isValidObjectId(req.body.customerId)
      ? req.body.customerId
      : null;
    const sentBy = req.user?._id ?? req.user?.id ?? null; // ⚠ check what middleware/jwt.js sets on req

    const base = {
      customerId,
      customerName,
      to,
      documentRef,
      filename,
      fileSize: file.size,
      optIn: true,
      sentBy,
    };

    let result;
    try {
      result = await whatsapp.sendPdf({
        buffer: file.buffer,
        filename,
        to,
        caption,
        customerName,
      });
    } catch (err) {
      // keep a record of the failed attempt
      await WhatsAppMessage.create({
        ...base,
        mediaId: err.mediaId ?? null,
        status: "failed",
        errorCode: err.code != null ? String(err.code) : null,
        errorMessage: err.message,
      }).catch((e) =>
        console.error("WhatsApp history (failed) error:", e.message),
      );
      throw err;
    }

    const record = await WhatsAppMessage.create({
      ...base,
      messageId: result.messageId,
      mediaId: result.mediaId,
      sendMode: result.mode,
      status: "accepted",
    });

    return res.status(200).json({
      success: true,
      // "accepted" only means WhatsApp took the request. Delivery is confirmed later by the webhook.
      message:
        result.mode === "template"
          ? "Sent using the approved template. Delivery status will update shortly."
          : "Accepted by WhatsApp. Delivery status will update shortly.",
      data: {
        id: record._id,
        messageId: result.messageId,
        mediaId: result.mediaId,
        mode: result.mode,
        status: record.status,
      },
    });
  } catch (error) {
    if (error instanceof whatsapp.WhatsAppError) {
      console.error("WhatsApp send error:", {
        code: error.code,
        message: error.message,
        trace: error.traceId,
      });
      return res.status(error.httpStatus).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    console.error("WhatsApp send-pdf error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to send the PDF on WhatsApp." });
  }
});

// ─────────────────────────────────────────────
// Webhook (mounted with express.raw BEFORE express.json, see mounting notes)
// ─────────────────────────────────────────────

// Meta calls this once when you save the webhook in the developer dashboard
webhookRouter.get("/", (req, res) => {
  const {
    "hub.mode": mode,
    "hub.verify_token": token,
    "hub.challenge": challenge,
  } = req.query;
  if (
    mode === "subscribe" &&
    token &&
    token === process.env.WHATSAPP_VERIFY_TOKEN
  ) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

function validSignature(req) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  const header = req.get("x-hub-signature-256") || "";
  if (!secret || !Buffer.isBuffer(req.body)) return false;

  const expected =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(req.body).digest("hex");
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Status updates: sent / delivered / read / failed
webhookRouter.post("/", async (req, res) => {
  if (!validSignature(req)) {
    console.error(
      "WhatsApp webhook: signature not valid, check WHATSAPP_APP_SECRET in .env",
    );
    return res.sendStatus(401);
  }

  try {
    const payload = JSON.parse(req.body.toString("utf8"));

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const s of change.value?.statuses ?? []) {
          const problem = s.errors?.[0];
          console.log(
            `WhatsApp message ${s.id} to ${s.recipient_id}: ${s.status}` +
              (problem ? ` (${problem.code}: ${problem.title})` : ""),
          );
          await WhatsAppMessage.applyStatus(
            s.id,
            s.status,
            s.timestamp,
            s.errors?.[0],
          );
        }
      }
    }
    return res.sendStatus(200);
  } catch (err) {
    console.error("WhatsApp webhook error:", err);
    return res.sendStatus(500); // Meta retries on non-200
  }
});

module.exports = { sendRouter, webhookRouter };
