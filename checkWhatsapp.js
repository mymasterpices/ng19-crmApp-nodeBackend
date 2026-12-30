// Finds out why the WhatsApp selection alert is not arriving.
// Run on the server, in the backend folder:   node checkWhatsapp.js
// It sends one test message to every number in WHATSAPP_ADMIN_NUMBERS.
// It never prints the access token.

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env"), quiet: true });
const axios = require("axios");
const mongoose = require("mongoose");

const env = (name) => (process.env[name] || "").trim();
const ok = (text) => console.log("  OK     ", text);
const bad = (text) => console.log("  PROBLEM", text);

// Meta error code -> what to do
const FIX = {
  190: "The access token is wrong or expired. Create a permanent (system user) token and put it in WHATSAPP_ACCESS_TOKEN.",
  10: "The token has no WhatsApp permission. It needs whatsapp_business_messaging.",
  200: "The token has no WhatsApp permission. It needs whatsapp_business_messaging.",
  100: "WHATSAPP_PHONE_NUMBER_ID is wrong, or the template values are not accepted.",
  131030: "Your Meta app is in test mode. Add this admin number to the allowed list in Meta > WhatsApp > API Setup.",
  131026: "This number is not on WhatsApp or can not receive the message.",
  131042: "There is a payment problem in your WhatsApp Business account. Check the payment method.",
  132000: "The template must have exactly 3 values: {{1}}, {{2}}, {{3}}.",
  132001: "The template is not approved yet, or its name or language is different from .env (en and en_US are not the same).",
  132012: "The template must use number values {{1}} {{2}} {{3}}, not names.",
  132015: "The template is paused by Meta.",
  133010: "The business phone number is not registered with the Cloud API.",
};

const metaError = (err) => {
  const e = err.response?.data?.error;
  if (!e) return `Could not reach Meta: ${err.code || err.message}`;
  const details = e.error_data?.details || e.message;
  return `Meta error ${e.code}: ${details}\n          -> ${FIX[e.code] || "Search this code in Meta's WhatsApp error code list."}`;
};

(async () => {
  console.log("\n1. Settings in .env");
  let missing = false;
  for (const name of [
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_ADMIN_NUMBERS",
    "WHATSAPP_SELECTION_TEMPLATE",
  ]) {
    if (env(name)) ok(name + (name.includes("TOKEN") ? " is set" : " = " + env(name)));
    else {
      bad(`${name} is missing`);
      missing = true;
    }
  }
  const lang =
    env("WHATSAPP_SELECTION_TEMPLATE_LANG") || env("WHATSAPP_TEMPLATE_LANG") || "en";
  ok(`template language = ${lang}`);

  const numbers = env("WHATSAPP_ADMIN_NUMBERS")
    .split(",")
    .map((n) => n.replace(/\D/g, ""))
    .filter(Boolean)
    .map((n) => (/^[6-9]\d{9}$/.test(n) ? "91" + n : n));

  if (!missing) {
    const http = axios.create({
      baseURL: `https://graph.facebook.com/${env("WHATSAPP_API_VERSION") || "v21.0"}/${env("WHATSAPP_PHONE_NUMBER_ID")}`,
      headers: { Authorization: `Bearer ${env("WHATSAPP_ACCESS_TOKEN")}` },
      timeout: 30000,
    });

    console.log("\n2. Token and business number");
    let sender = "";
    try {
      const { data } = await http.get("", {
        params: { fields: "display_phone_number,verified_name" },
      });
      sender = String(data.display_phone_number || "").replace(/\D/g, "");
      ok(`messages go from ${data.display_phone_number} (${data.verified_name})`);
    } catch (err) {
      bad(metaError(err));
    }

    console.log("\n3. Test message");
    for (const to of numbers) {
      if (to === sender) {
        bad(`${to} is the business number itself. Use another number for the admin.`);
        continue;
      }
      try {
        const { data } = await http.post("/messages", {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "template",
          template: {
            name: env("WHATSAPP_SELECTION_TEMPLATE"),
            language: { code: lang },
            components: [
              {
                type: "body",
                parameters: ["Test customer", "DN00272 Diamond Necklace", "1,00,000"].map(
                  (text) => ({ type: "text", text }),
                ),
              },
            ],
          },
        });
        ok(`${to}: accepted by WhatsApp (${data.messages?.[0]?.id})`);
        console.log("          If it does not arrive in 1-2 minutes, Meta stopped it after accepting.");
      } catch (err) {
        bad(`${to}: ${metaError(err)}`);
      }
    }
  }

  console.log("\n4. Last selection alerts sent by the app");
  try {
    await mongoose.connect(env("MONGO_URI"), { serverSelectionTimeoutMS: 10000 });
    const rows = await mongoose.connection.db
      .collection("whatsappmessages")
      .find({ documentType: "selection" })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    if (!rows.length) {
      bad("none. The app has not tried to send yet: settings were missing, the server was not restarted, or the button did not reach this server.");
    }
    for (const r of rows) {
      console.log(
        `  ${r.createdAt?.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}  to ${r.to}  ${r.status}` +
          (r.errorCode ? `  (${r.errorCode}: ${r.errorMessage})` : ""),
      );
    }
  } catch (err) {
    bad("Could not read the database: " + err.message);
  }
  await mongoose.disconnect();
  console.log("");
})();
