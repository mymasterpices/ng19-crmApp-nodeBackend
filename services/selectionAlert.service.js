// services/selectionAlert.service.js
// WhatsApp alert to the admin when a customer sends a selection from the cart.
//
// .env
//   WHATSAPP_ADMIN_NUMBERS=919876543210,919812345678   <- who gets the alert
//   WHATSAPP_SELECTION_TEMPLATE=new_selection_with_link <- approved template name
//   WHATSAPP_SELECTION_TEMPLATE_LANG=en_GB             <- language of that template
//
// The template must look like this:
//   Header:  New selection from {{1}}.        {{1}} = customer name
//   Body:    Products: {{1}}                  {{1}} = products
//            Total value: ₹{{2}}              {{2}} = total value
//            Open selection: https://crm.jools.in/products/customer-selections?id={{3}}
//                                             {{3}} = selection id
//            Please contact the customer.     (the body can not end with a value)
//
// Only the id is sent, not the full link: WhatsApp can refuse a link inside a value.

const whatsapp = require("./whatsapp.service");
const WhatsAppMessage = require("../models/whatsapp.model");

const MAX_PRODUCTS = 10; // the rest is shown as "+3 more"

/** "98765 43210" or "+91 98765-43210" -> "919876543210" (null = not a valid number) */
function normalizePhone(input) {
  let digits = String(input).replace(/\D/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) digits = "91" + digits; // Indian number without 91
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : null;
}

function adminNumbers() {
  const numbers = [];
  for (const raw of (process.env.WHATSAPP_ADMIN_NUMBERS || "").split(",")) {
    if (!raw.trim()) continue;
    const phone = normalizePhone(raw);
    if (!phone)
      console.error(`WHATSAPP_ADMIN_NUMBERS: "${raw.trim()}" is not valid.`);
    else if (!numbers.includes(phone)) numbers.push(phone);
  }
  return numbers;
}

/** WhatsApp does not allow line breaks inside a template value */
const oneLine = (text) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();

const titleCase = (text) =>
  oneLine(text)
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());

/** "DN00272 Diamond Necklace, DR00005 Diamond Ring +2 more" */
function productList(items) {
  const names = items
    .slice(0, MAX_PRODUCTS)
    .map((i) =>
      oneLine(`${i.jewel_code} ${titleCase(i.product_category)}`).slice(0, 60),
    );
  const more = items.length - names.length;
  return names.join(", ") + (more > 0 ? ` +${more} more` : "");
}

/** 5865763.04 -> "58,65,763" */
const inr = (value) => Math.round(value || 0).toLocaleString("en-IN");

/** The values of the template, in the order shown at the top of this file */
function templateValues({ selectionId, customerName, items, total }) {
  return {
    // WhatsApp allows 60 characters in the whole header
    headerParams: [(titleCase(customerName) || "Customer").slice(0, 40)],
    bodyParams: [productList(items), inr(total), String(selectionId)],
  };
}

/**
 * Sends the alert to every admin number.
 * Returns how many messages WhatsApp accepted. Never throws: a WhatsApp problem
 * must not stop the customer's selection from being saved.
 */
async function sendSelectionAlert({ selectionId, customerName, items, total }) {
  const numbers = adminNumbers();
  const templateName = (process.env.WHATSAPP_SELECTION_TEMPLATE || "").trim();
  if (!numbers.length || !templateName) {
    console.error(
      "Selection alert not sent: set WHATSAPP_ADMIN_NUMBERS and WHATSAPP_SELECTION_TEMPLATE in .env",
    );
    return 0;
  }

  const languageCode = (
    process.env.WHATSAPP_SELECTION_TEMPLATE_LANG ||
    process.env.WHATSAPP_TEMPLATE_LANG ||
    "en"
  ).trim();

  const values = templateValues({ selectionId, customerName, items, total });

  const results = await Promise.all(
    numbers.map(async (to) => {
      const history = {
        to,
        customerName,
        documentType: "selection",
        documentRef: items
          .map((i) => i.jewel_code)
          .join(", ")
          .slice(0, 200),
        sendMode: "template",
      };
      let accepted = false;
      try {
        const { messageId } = await whatsapp.sendTemplateText({
          to,
          templateName,
          languageCode,
          ...values,
        });
        accepted = true;
        console.log(
          `Selection alert to ${to}: accepted by WhatsApp, message ${messageId}`,
        );
        await WhatsAppMessage.create({ ...history, messageId });
      } catch (err) {
        console.error(
          `Selection alert to ${to} (template "${templateName}", language "${languageCode}"):`,
          err.code ?? "",
          err.message,
        );
        if (!accepted) {
          await WhatsAppMessage.create({
            ...history,
            status: "failed",
            errorCode: err.code != null ? String(err.code) : null,
            errorMessage: err.message,
          }).catch((e) => console.error("WhatsApp history error:", e.message));
        }
      }
      return accepted;
    }),
  );
  return results.filter(Boolean).length;
}

module.exports = { sendSelectionAlert, templateValues };
