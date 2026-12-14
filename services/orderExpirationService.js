const mongoose = require("mongoose");

const Order = require("../models/Order");
const Product = require("../models/Product");
const Payment = require("../models/Payment");
const PurchaseRequest = require("../models/PurchaseRequest");

async function expireOrder(orderId) {
  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const order = await Order.findOne({
        _id: orderId,
        status: "pending",
        paymentStatus: { $in: ["unpaid", "failed"] },
        paymentExpiresAt: {
          $type: "date",
          $lte: new Date(),
        },
      }).session(session);

      if (!order) return;

      // Never expire an order with an unresolved
      // or successful payment.
      const protectedPayment = await Payment.exists({
        order: order._id,
        status: {
          $in: ["initializing", "pending", "successful"],
        },
      }).session(session);

      if (protectedPayment) return;

      const product = await Product.findById(order.product).session(session);

      if (!product) {
        throw new Error("Reserved product not found");
      }

      // Restore reserved stock.
      product.quantity += order.quantity;

      if (product.status === "out_of_stock") {
        product.status = "available";
      }

      await product.save({ session });

      // Preserve the expired order for history.
      order.status = "expired";
      order.expiredAt = new Date();

      await order.save({ session });

      await PurchaseRequest.updateOne(
        {
          _id: order.purchaseRequest,
          status: "accepted",
        },
        {
          $set: { status: "expired" },
        },
        { session },
      );
    });
  } finally {
    await session.endSession();
  }
}

let isRunning = false;

async function expireUnpaidOrders() {
  if (isRunning) return;

  isRunning = true;

  try {
    const orders = Order.find({
      status: "pending",
      paymentStatus: { $in: ["unpaid", "failed"] },
      paymentExpiresAt: {
        $type: "date",
        $lte: new Date(),
      },
    })
      .select("_id")
      .cursor();

    for await (const order of orders) {
      try {
        await expireOrder(order._id);
      } catch (error) {
        console.error("Order expiration failed:", order._id, error.message);
      }
    }
  } catch (error) {
    console.error("Expiration service error:", error.message);
  } finally {
    isRunning = false;
  }
}

function startOrderExpirationService() {
  console.log("Order expiration service started");

  // Process overdue orders immediately on startup.
  void expireUnpaidOrders();

  // Check for expired orders every minute.
  const timer = setInterval(expireUnpaidOrders, 60 * 1000);

  timer.unref();

  return timer;
}

module.exports = {
  expireOrder,
  expireUnpaidOrders,
  startOrderExpirationService,
};
