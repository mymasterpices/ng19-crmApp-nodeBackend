// src/services/whatsapp.service.js
// Reusable wrapper around the Meta WhatsApp Business Cloud API.
// Nothing here touches the disk: PDFs go from a Buffer straight to Meta.

const axios = require("axios");
const FormData = require("form-data"); // already installed as an axios dependency

const REQUEST_TIMEOUT_MS = 30_000;

// ─────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────
class WhatsAppError extends Error {
  constructor(
    message,
    {
      httpStatus = 502, // status WE return to Angular (never Meta's 401)
      code = null, // Meta error code, e.g. 131047
      subcode = null,
      details = null,
      traceId = null,
    } = {},
  ) {
    super(message);
    this.name = "WhatsAppError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.subcode = subcode;
    this.details = details;
    this.traceId = traceId;
  }
}

// Meta codes we explain in plain words
const FRIENDLY = {
  131047:
    "The customer has not messaged this number in the last 24 hours, so only an approved template can be sent.",
  131026: "This number is not on WhatsApp or cannot receive this message.",
  131030: "This number is not allowed to receive messages yet (test mode).",
  131051: "Unsupported message type.",
  131053: "WhatsApp could not process the PDF. Check the file and try again.",
  132000: "Template parameters do not match the approved template.",
  132001: "The message template does not exist or is not approved.",
  190: "WhatsApp credentials are invalid or expired. Contact the administrator.",
  100: "WhatsApp rejected the request. Check the number and file.",
};

/** Converts any axios / network failure into a WhatsAppError (no secrets inside). */
function toWhatsAppError(err) {
  if (err instanceof WhatsAppError) return err;

  const metaError = err?.response?.data?.error;
  if (metaError) {
    const code = metaError.code ?? null;
    // Recipient problems are the caller's fault (400); everything else is a gateway problem (502).
    const httpStatus = [131026, 131030].includes(code) ? 400 : 502;
    return new WhatsAppError(
      FRIENDLY[code] ||
        metaError.error_data?.details ||
        metaError.message ||
        "WhatsApp request failed.",
      {
        httpStatus,
        code,
        subcode: metaError.error_subcode ?? null,
        details: metaError.error_data?.details ?? null,
        traceId: metaError.fbtrace_id ?? null,
      },
    );
  }

  if (err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT") {
    return new WhatsAppError(
      "WhatsApp did not respond in time. Please try again.",
      {
        httpStatus: 504,
        code: "TIMEOUT",
      },
    );
  }
  return new WhatsAppError("Could not reach WhatsApp. Please try again.", {
    httpStatus: 502,
    code: err?.code || "NETWORK",
  });
}

// ─────────────────────────────────────────────
// Config + HTTP client
// ─────────────────────────────────────────────
function getConfig() {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const apiVersion = process.env.WHATSAPP_API_VERSION || "v21.0";

  if (!phoneNumberId || !accessToken) {
    throw new WhatsAppError("WhatsApp is not configured on the server.", {
      httpStatus: 500,
      code: "WHATSAPP_NOT_CONFIGURED",
    });
  }
  return { phoneNumberId, accessToken, apiVersion };
}

function client() {
  const { accessToken, apiVersion, phoneNumberId } = getConfig();
  return {
    phoneNumberId,
    http: axios.create({
      baseURL: `https://graph.facebook.com/${apiVersion}/${phoneNumberId}`,
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: REQUEST_TIMEOUT_MS,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    }),
  };
}

// ─────────────────────────────────────────────
// Meta calls
// ─────────────────────────────────────────────

/** Uploads a PDF Buffer to Meta and returns the media id. */
async function uploadMedia({ buffer, filename, mimeType = "application/pdf" }) {
  try {
    const { http } = client();
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mimeType);
    form.append("file", buffer, { filename, contentType: mimeType });

    const { data } = await http.post("/media", form, {
      headers: form.getHeaders(),
    });
    if (!data?.id) {
      throw new WhatsAppError("WhatsApp did not return a media id.", {
        code: "NO_MEDIA_ID",
      });
    }
    return data.id;
  } catch (err) {
    throw toWhatsAppError(err);
  }
}

/** Free-form document message (only delivered inside the 24-hour customer window). */
async function sendDocumentMessage({ to, mediaId, filename, caption }) {
  try {
    const { http } = client();
    const { data } = await http.post("/messages", {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "document",
      document: {
        id: mediaId,
        filename,
        ...(caption ? { caption } : {}),
      },
    });
    return {
      messageId: data?.messages?.[0]?.id ?? null,
      waId: data?.contacts?.[0]?.wa_id ?? null,
    };
  } catch (err) {
    throw toWhatsAppError(err);
  }
}

/**
 * Approved template whose HEADER is a document.
 * Works outside the 24-hour window. The template itself must be created and approved in Meta Business Manager.
 */
async function sendTemplateDocument({
  to,
  mediaId,
  filename,
  templateName,
  languageCode,
  bodyParams = [],
}) {
  try {
    const { http } = client();
    const components = [
      {
        type: "header",
        parameters: [{ type: "document", document: { id: mediaId, filename } }],
      },
    ];
    if (bodyParams.length) {
      components.push({
        type: "body",
        parameters: bodyParams.map((text) => ({
          type: "text",
          text: String(text),
        })),
      });
    }

    const { data } = await http.post("/messages", {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "template",
      template: {
        name: templateName,
        language: { code: languageCode },
        components,
      },
    });
    return {
      messageId: data?.messages?.[0]?.id ?? null,
      waId: data?.contacts?.[0]?.wa_id ?? null,
    };
  } catch (err) {
    throw toWhatsAppError(err);
  }
}

const textParam = (text) => ({ type: "text", text: String(text) });

/** Approved template with text only (no document). Works outside the 24-hour window. */
async function sendTemplateText({
  to,
  templateName,
  languageCode,
  headerParams = [],
  bodyParams = [],
}) {
  try {
    const { http } = client();
    const { data } = await http.post("/messages", {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "template",
      template: {
        name: templateName,
        language: { code: languageCode },
        components: [
          ...(headerParams.length
            ? [{ type: "header", parameters: headerParams.map(textParam) }]
            : []),
          { type: "body", parameters: bodyParams.map(textParam) },
        ],
      },
    });
    return { messageId: data?.messages?.[0]?.id };
  } catch (err) {
    throw toWhatsAppError(err);
  }
}

/**
 * Upload the PDF, then send it.
 * 1) Tries a normal document message (free, but only inside the 24-hour window).
 * 2) If Meta says the window is closed (131047) and a template is configured, sends the template instead.
 * A successful return means "accepted by WhatsApp", NOT delivered. Delivery arrives through the webhook.
 */
async function sendPdf({ buffer, filename, to, caption, customerName }) {
  const mediaId = await uploadMedia({ buffer, filename });

  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;
  const languageCode = process.env.WHATSAPP_TEMPLATE_LANG || "en";
  const templateUsesName = process.env.WHATSAPP_TEMPLATE_USES_NAME === "true";

  // Business-initiated chats: the 24-hour window is never open, so go straight to the template.
  if (process.env.WHATSAPP_ALWAYS_TEMPLATE === "true") {
    if (!templateName) {
      throw new WhatsAppError(
        "WHATSAPP_TEMPLATE_NAME is not set on the server.",
        {
          httpStatus: 500,
          code: "WHATSAPP_NOT_CONFIGURED",
        },
      );
    }
    try {
      const sent = await sendTemplateDocument({
        to,
        mediaId,
        filename,
        templateName,
        languageCode,
        bodyParams: templateUsesName ? [customerName || "Customer"] : [],
      });
      return { ...sent, mediaId, mode: "template" };
    } catch (err) {
      err.mediaId = mediaId;
      throw err;
    }
  }

  try {
    const sent = await sendDocumentMessage({ to, mediaId, filename, caption });
    return { ...sent, mediaId, mode: "document" };
  } catch (err) {
    if (err.code === 131047 && templateName) {
      try {
        const sent = await sendTemplateDocument({
          to,
          mediaId,
          filename,
          templateName,
          languageCode,
          bodyParams: templateUsesName ? [customerName || "Customer"] : [],
        });
        return { ...sent, mediaId, mode: "template" };
      } catch (templateErr) {
        templateErr.mediaId = mediaId;
        throw templateErr;
      }
    }
    err.mediaId = mediaId; // lets the route keep it in the history record
    throw err;
  }
}

module.exports = {
  WhatsAppError,
  uploadMedia,
  sendDocumentMessage,
  sendTemplateDocument,
  sendTemplateText,
  sendPdf,
};
