const Payment = require("../models/Payment");
const Order = require("../models/Order");

const { syncPayment } = require("./paymentSyncService");
const { expireUnpaidOrders } = require("./orderExpirationService");

let running = false;
let timer;

const flaggedPayments = new Set();

async function reconcilePayments() {
  if (running) return;

  running = true;

  try {
    const payments = Payment.find({
      status: "pending",
      providerPaymentId: { $type: "string" },
    })
      .select("_id order")
      .cursor();

    for await (const payment of payments) {
      try {
        const paymentId = String(payment._id);

        const order = await Order.findById(payment.order)
          .select("status paymentStatus")
          .lean();

        // Flag inconsistent orders for manual review.
        if (
          !order ||
          order.status !== "pending" ||
          order.paymentStatus !== "pending"
        ) {
          if (!flaggedPayments.has(paymentId)) {
            console.warn("Payment requires manual review:", {
              paymentId,
              orderId: String(payment.order),
              orderStatus: order?.status || "not_found",
              paymentStatus: order?.paymentStatus || "unknown",
            });

            flaggedPayments.add(paymentId);
          }

          continue;
        }

        flaggedPayments.delete(paymentId);

        // Synchronize eligible payments normally.
        await syncPayment(payment._id);
      } catch (error) {
        console.error(
          "Payment reconciliation failed:",
          String(payment._id),
          error.message,
        );
      }
    }

    const unresolved = await Payment.countDocuments({
      status: "initializing",
      createdAt: {
        $lte: new Date(Date.now() - 15 * 60 * 1000),
      },
    });

    if (unresolved) {
      console.warn(
        `${unresolved} initializing payment(s) require investigation; stock remains reserved.`,
      );
    }
  } catch (error) {
    console.error("Payment reconciliation error:", error.message);
  } finally {
    try {
      await expireUnpaidOrders();
    } finally {
      running = false;
    }
  }
}

function startPaymentReconciliationService() {
  if (timer) return timer;

  console.log("Payment reconciliation service started");

  void reconcilePayments();

  timer = setInterval(reconcilePayments, 60 * 1000);

  timer.unref();

  return timer;
}

module.exports = {
  startPaymentReconciliationService,
  reconcilePayments,
};
