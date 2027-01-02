// Finds out why the WhatsApp selection alert is not arriving.
// Run on the server, in the backend folder:   node checkWhatsapp.js
// It sends one test message to every number in WHATSAPP_ADMIN_NUMBERS.
// It never prints the access token.

const fs = require("fs");
const path = require("path");
require("dotenv").config({
  path: path.resolve(__dirname, ".env"),
  quiet: true,
});
const axios = require("axios");
const mongoose = require("mongoose");
const { templateValues } = require("./services/selectionAlert.service");

const asText = (text) => ({ type: "text", text });

// The same values the app sends, with sample data
const sample = templateValues({
  selectionId: "000000000000000000000000", // sample: the link opens the page, not a selection
  customerName: "Test customer",
  items: [{ jewel_code: "DN00272", product_category: "Diamond Necklace" }],
  total: 100000,
});

const env = (name) => (process.env[name] || "").trim();
const ok = (text) => console.log("  OK     ", text);
const bad = (text) => console.log("  PROBLEM", text);

// Meta error code -> what to do
const FIX = {
  190: "The access token is wrong or expired. Create a permanent (system user) token and put it in WHATSAPP_ACCESS_TOKEN.",
  10: "The token has no WhatsApp permission. It needs whatsapp_business_messaging.",
  200: "The token has no WhatsApp permission. It needs whatsapp_business_messaging.",
  100: "WHATSAPP_PHONE_NUMBER_ID is wrong, or the template values are not accepted.",
  131030:
    "Your Meta app is in test mode. Add this admin number to the allowed list in Meta > WhatsApp > API Setup.",
  131026: "This number is not on WhatsApp or can not receive the message.",
  131042:
    "There is a payment problem in your WhatsApp Business account. Check the payment method.",
  132000:
    "The template must have 1 value in the header (customer) and 3 in the body (products, total, selection id).",
  132001:
    "The template is not approved yet, or its name or language is different from .env (en and en_US are not the same).",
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

// Lists the templates Meta really has for this business number
async function checkTemplates(lang) {
  const token = env("WHATSAPP_ACCESS_TOKEN");
  const phoneId = env("WHATSAPP_PHONE_NUMBER_ID");
  const graph = axios.create({
    baseURL: `https://graph.facebook.com/${env("WHATSAPP_API_VERSION") || "v21.0"}`,
    headers: { Authorization: `Bearer ${token}` },
    timeout: 30000,
  });

  // WhatsApp Business Accounts this token can open
  let accounts = [env("WHATSAPP_BUSINESS_ACCOUNT_ID")].filter(Boolean);
  if (!accounts.length) {
    try {
      const { data } = await graph.get("/debug_token", {
        params: { input_token: token },
      });
      accounts = [
        ...new Set(
          (data.data?.granular_scopes || [])
            .filter((s) => s.scope.startsWith("whatsapp_business"))
            .flatMap((s) => s.target_ids || []),
        ),
      ];
    } catch {
      /* explained below */
    }
  }
  if (!accounts.length) {
    bad(
      "Could not find the WhatsApp Business Account by itself. Add this line to .env and run again:",
    );
    console.log(
      "          WHATSAPP_BUSINESS_ACCOUNT_ID=...   (Meta > WhatsApp > API Setup)",
    );
    return;
  }

  const name = env("WHATSAPP_SELECTION_TEMPLATE");
  for (const id of accounts) {
    try {
      const phones =
        (await graph.get(`/${id}/phone_numbers`, { params: { limit: 100 } }))
          .data.data || [];
      const mine = phones.some((p) => p.id === phoneId);
      const list =
        (
          await graph.get(`/${id}/message_templates`, {
            params: {
              fields: "name,language,status,category,components",
              limit: 200,
            },
          })
        ).data.data || [];
      console.log(
        `  Account ${id}: ${mine ? "this is the account of your business number" : "NOT the account of your business number"}`,
      );
      if (!list.length) console.log("    (no templates)");
      for (const t of list) {
        const body = t.components?.find((c) => c.type === "BODY")?.text || "";
        const values = new Set(body.match(/{{\s*\w+\s*}}/g) || []).size;
        console.log(
          `    ${t.name} | language ${t.language} | ${t.status} | ${t.category} | ${values} values in body`,
        );
      }

      const same = list.filter((t) => t.name === name);
      const exact = same.find((t) => t.language === lang);
      if (!mine) {
        if (same.length)
          bad(
            `"${name}" is in this account, but your business number is in another one. Create the template in the number's own account.`,
          );
        continue;
      }
      if (!same.length) bad(`No template is named "${name}" in this account.`);
      else if (!exact)
        bad(
          `"${name}" exists in ${same.map((t) => t.language).join(", ")}, not in "${lang}". Set WHATSAPP_SELECTION_TEMPLATE_LANG=${same[0].language}`,
        );
      else if (exact.status !== "APPROVED")
        bad(`"${name}" is ${exact.status}. Meta must approve it first.`);
      else {
        const count = (type) => {
          const text =
            exact.components?.find((c) => c.type === type)?.text || "";
          return new Set(text.match(/{{\s*\w+\s*}}/g) || []).size;
        };
        if (count("HEADER") !== 1 || count("BODY") !== 3) {
          bad(
            `The template must have 1 value in the header (customer) and 3 in the body (products, total, selection id). It has ${count("HEADER")} and ${count("BODY")}.`,
          );
        } else ok(`"${name}" (${lang}) is approved and correct`);
      }
    } catch (err) {
      bad(`Account ${id}: ${metaError(err)}`);
    }
  }
}

(async () => {
  console.log("\n1. Settings in .env");
  let missing = false;
  for (const name of [
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_ADMIN_NUMBERS",
    "WHATSAPP_SELECTION_TEMPLATE",
  ]) {
    if (env(name))
      ok(name + (name.includes("TOKEN") ? " is set" : " = " + env(name)));
    else {
      bad(`${name} is missing`);
      missing = true;
    }
  }
  const lang =
    env("WHATSAPP_SELECTION_TEMPLATE_LANG") ||
    env("WHATSAPP_TEMPLATE_LANG") ||
    "en";
  ok(`template language = ${lang}`);
  ok(`header value sent: {{1}} = ${sample.headerParams[0]}`);
  ok(
    `body values sent: ${sample.bodyParams.map((v, i) => `{{${i + 1}}} = ${v}`).join(" | ")}`,
  );

  // The same setting written twice in .env: only the last one counts
  try {
    const seen = {};
    for (const line of fs
      .readFileSync(path.resolve(__dirname, ".env"), "utf8")
      .split(/\r?\n/)) {
      const name = /^\s*(?:export\s+)?(WHATSAPP_\w+)\s*=/.exec(line)?.[1];
      if (name) seen[name] = (seen[name] || 0) + 1;
    }
    for (const [name, count] of Object.entries(seen)) {
      if (count > 1)
        bad(`${name} is written ${count} times in .env. Keep only one.`);
    }
  } catch {
    bad("There is no .env file next to checkWhatsapp.js");
  }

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
      ok(
        `messages go from ${data.display_phone_number} (${data.verified_name})`,
      );
    } catch (err) {
      bad(metaError(err));
    }

    console.log("\n3. Templates on your WhatsApp account");
    await checkTemplates(lang);

    console.log("\n4. Test message");
    for (const to of numbers) {
      if (to === sender) {
        bad(
          `${to} is the business number itself. Use another number for the admin.`,
        );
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
              { type: "header", parameters: sample.headerParams.map(asText) },
              { type: "body", parameters: sample.bodyParams.map(asText) },
            ],
          },
        });
        ok(`${to}: accepted by WhatsApp (${data.messages?.[0]?.id})`);
        console.log(
          "          If it does not arrive in 1-2 minutes, Meta stopped it after accepting.",
        );
      } catch (err) {
        bad(`${to}: ${metaError(err)}`);
      }
    }
  }

  console.log("\n5. Last selection alerts sent by the app");
  try {
    await mongoose.connect(env("MONGO_URI"), {
      serverSelectionTimeoutMS: 10000,
    });
    const rows = await mongoose.connection.db
      .collection("whatsappmessages")
      .find({ documentType: "selection" })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    if (!rows.length) {
      bad(
        "none. The app has not tried to send yet: settings were missing, the server was not restarted, or the button did not reach this server.",
      );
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
