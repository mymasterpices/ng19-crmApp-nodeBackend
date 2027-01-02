// core/customerCart/customerCart.alert.js
// Decides when the admin gets the WhatsApp message for a customer's selection:
//   1. at once, when the customer presses "Mark Selection"
//   2. automatically, 1 hour after the customer's last change, if it was not sent yet
//
// .env (optional)
//   WHATSAPP_AUTO_ALERT_MINUTES=60   <- waiting time; 0 = automatic message off

const CustomerCart = require("./customerCart.Schema");
require("../auth/authSchema"); // the login name comes from here
const { sendSelectionAlert } = require("../../services/selectionAlert.service");

const MINUTE = 60 * 1000;
const RETRY_AFTER = 10 * MINUTE; // WhatsApp failed: try again after this time
const GIVE_UP_AFTER = 24 * 60 * MINUTE; // stop trying one day after the last change

const setting = Number(process.env.WHATSAPP_AUTO_ALERT_MINUTES?.trim() || 60);
const WAIT = (setting >= 0 ? setting : 60) * MINUTE;

/** Same products at the same prices = same selection */
const keyOf = (items) =>
  items
    .map((i) => `${i.jewel_code}|${i.final_price}`)
    .sort()
    .join();

/** Time of the automatic message for a selection changed just now */
const autoAlertTime = () => (WAIT ? new Date(Date.now() + WAIT) : undefined);

/**
 * Sends one selection to the admin. Only status false is sent, and the same
 * selection only once, whoever asks first (button or timer).
 * Returns "sent" | "failed" | "already-read" | "already-sent"
 */
async function alertAdmin(cart, customerName) {
  const log = (text) =>
    console.log(`[Selection] ${customerName} (${cart._id}): ${text}`);

  const key = keyOf(cart.items);
  const claim = await CustomerCart.updateOne(
    { _id: cart._id, status: false, notifiedKey: { $ne: key } },
    { $set: { notifiedKey: key } },
    { timestamps: false },
  );
  if (claim.modifiedCount !== 1) {
    log(
      cart.status
        ? "WhatsApp skipped: staff already read this selection (status true)"
        : "WhatsApp skipped: this same selection was already sent",
    );
    return cart.status ? "already-read" : "already-sent";
  }

  const sent = await sendSelectionAlert({
    selectionId: cart._id,
    customerName,
    items: cart.items,
    total: cart.total,
  });
  if (sent) {
    log(`WhatsApp accepted ${sent} message(s)`);
    return "sent";
  }

  // Nobody got it: allow another try
  log("WhatsApp NOT sent, see the error above");
  await CustomerCart.updateOne(
    { _id: cart._id, notifiedKey: key },
    { $set: { notifiedKey: "" } },
    { timestamps: false },
  );
  return "failed";
}

/** Sends every selection whose waiting time is over */
async function sendDueAlerts() {
  const due = await CustomerCart.find({
    status: false,
    nextAlertAt: { $lte: new Date() },
  })
    .populate("user", "username role")
    .lean();

  for (const cart of due) {
    try {
      // Take this selection, so a second server process does not send it too.
      // If the customer changed the cart meanwhile, the new time wins.
      const retryAt = new Date(Date.now() + RETRY_AFTER);
      const taken = await CustomerCart.updateOne(
        { _id: cart._id, status: false, nextAlertAt: cart.nextAlertAt },
        { $set: { nextAlertAt: retryAt } },
        { timestamps: false },
      );
      if (taken.modifiedCount !== 1) continue;

      let result = "skipped";
      if (
        cart.user?.role === "customer" &&
        cart.notifiedKey !== keyOf(cart.items)
      ) {
        console.log(
          `[Selection] ${cart.user.username} (${cart._id}): automatic message, ${cart.items.length} products, total ${cart.total}`,
        );
        result = await alertAdmin(cart, cart.user.username);
      }

      // Done (or too old): no more automatic tries for this selection
      const tooOld = Date.now() - new Date(cart.updatedAt) > GIVE_UP_AFTER;
      if (result !== "failed" || tooOld) {
        await CustomerCart.updateOne(
          { _id: cart._id, nextAlertAt: retryAt },
          { $unset: { nextAlertAt: 1 } },
          { timestamps: false },
        );
      }
    } catch (error) {
      console.error(`Automatic alert for ${cart._id}:`, error.message);
    }
  }
}

/** Checks once a minute. The times are in MongoDB, so a restart loses nothing. */
function startAutoAlerts() {
  if (!WAIT)
    return console.log("[Selection] automatic WhatsApp message is off");
  console.log(
    `[Selection] automatic WhatsApp message ${WAIT / MINUTE} minutes after the last cart change`,
  );
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await sendDueAlerts();
    } catch (error) {
      console.error("Automatic selection alerts:", error.message);
    } finally {
      busy = false;
    }
  }, MINUTE).unref();
}

module.exports = { keyOf, autoAlertTime, alertAdmin, startAutoAlerts };
