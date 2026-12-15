const mongoose = require("mongoose");
const Order = require("../models/Order");
const Payment = require("../models/Payment");
const { prepare: preparePayoutRecords, entries: payoutEntries } = require("../services/payoutService");
const Review = require("../models/Review");
const Product = require("../models/Product");
const User = require("../models/User");
const createNotification = require("../utils/createNotification");

// Get orders belonging to the logged-in buyer or farmer

const getMyOrders = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = req.user.role;
    const type = req.query.type;

    let filter;

    if (role === "buyer") {
      filter = { buyer: userId };
    } else if (role === "farmer") {
      if (type === "purchases") {
        filter = { buyer: userId };
      } else if (type === "sales" || !type) {
        // Keep existing farmer order pages working.
        filter = { farmer: userId };
      } else {
        return res.status(400).json({
          message: "Invalid order type. Use purchases or sales.",
        });
      }
    } else {
      return res.status(403).json({
        message: "You are not allowed to view these orders",
      });
    }

    const orders = await Order.find(filter)
      .select(
        "-deliveryTracking.buyerLiveLocation -deliveryTracking.currentLocation",
      )
      .populate("product", "name images price unit")
      .populate("buyer", "name phone")
      .populate("farmer", "name phone")
      .sort({ createdAt: -1 });

    const orderIds = orders.map((order) => order._id);

    const reviews = await Review.find({
      order: { $in: orderIds },
    }).select("order");

    const reviewedOrderIds = new Set(
      reviews.map((review) => String(review.order)),
    );

    const ordersWithReviews = orders.map((order) => ({
      ...order.toObject(),
      hasReviewed: reviewedOrderIds.has(String(order._id)),
    }));

    return res.status(200).json({
      count: ordersWithReviews.length,
      orders: ordersWithReviews,
    });
  } catch (error) {
    console.error("Get my orders error:", error);

    return res.status(500).json({
      message: "Server error while fetching orders",
    });
  }
};

const getMyDeliveries = async (req, res) => {
  try {
    const orders = await Order.find({
      deliveryAgent: req.user.id,
    })
      .populate("product", "name description images price unit")
      .populate("buyer", "name phone")
      .populate("farmer", "name phone")
      .sort({ createdAt: -1 })
      .lean();

    const deliveries = orders.map((order) => ({
      _id: order._id,
      orderNumber: order.orderNumber,

      // Product information
      product: order.product,
      quantity: order.quantity,
      unitPrice: order.unitPrice,
      subtotal: order.subtotal,

      // Payment and order information
      deliveryFee: order.deliveryFee,
      totalAmount: order.totalAmount,
      currency: order.currency,
      paymentStatus: order.paymentStatus,
      status: order.status,

      // Delivery information
      deliveryAddress: order.deliveryAddress,
      deliveryStatus: order.deliveryStatus,

      // Buyer and farmer contact information
      buyer: order.buyer,
      farmer: order.farmer,

      // Dates
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    }));

    return res.status(200).json({
      count: deliveries.length,
      deliveries,
    });
  } catch (error) {
    console.error("Get my deliveries error:", error);

    return res.status(500).json({
      message: "Server error while fetching assigned deliveries",
    });
  }
};

// Get details of one order belonging to the logged-in buyer or farmer
const getOrderById = async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!require("mongoose").Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    let filter = { _id: orderId };

    if (req.user.role === "buyer") {
      filter.buyer = req.user.id;
    } else if (req.user.role === "farmer") {
      filter.farmer = req.user.id;
    } else {
      return res.status(403).json({
        message: "You are not allowed to view this order",
      });
    }

    const order = await Order.findOne(filter)
      .select(
        "-deliveryTracking.buyerLiveLocation -deliveryTracking.currentLocation",
      )
      .populate("product", "name description images price unit")
      .populate("buyer", "name phone")
      .populate("farmer", "name phone");

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    return res.status(200).json({ order });
  } catch (error) {
    console.error("Get order details error:", error);

    return res.status(500).json({
      message: "Server error while fetching order details",
    });
  }
};

const updateOrderStatus = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { orderId } = req.params;
    const { status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    const allowedStatuses = [
      "confirmed",
      "processing",
      "ready_for_delivery",
      "completed",
      "cancelled",
    ];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        message: "Invalid order status",
      });
    }

    const allowedTransitions = {
      pending: ["confirmed", "cancelled"],
      confirmed: ["processing", "cancelled"],
      processing: ["ready_for_delivery"],
      ready_for_delivery: [],
      completed: [],
      cancelled: [],
      expired: [],
    };

    let responseStatus = 200;
    let responseBody;

    await session.withTransaction(async () => {
      // Find an order belonging to this farmer.
      const order = await Order.findOne({
        _id: orderId,
        farmer: req.user.id,
      }).session(session);

      if (!order) {
        responseStatus = 404;
        responseBody = {
          message: "Order not found",
        };
        return;
      }

      // Prevent unpaid online orders from progressing.
      if (status !== "cancelled" && order.paymentStatus !== "paid") {
        responseStatus = 400;
        responseBody = {
          message:
            "Payment must be confirmed before this order can be processed",
        };
        return;
      }

      // Check whether this status change is allowed.
      if (!(allowedTransitions[order.status] || []).includes(status)) {
        responseStatus = 400;
        responseBody = {
          message: `Cannot change order status from ${order.status} to ${status}`,
        };
        return;
      }

      // Restore product stock when an order is cancelled.
      if (status === "cancelled") {
        const protectedPayment = await Payment.exists({
          order: order._id,
          status: { $in: ["initializing", "pending", "successful"] },
        }).session(session);
        if (
          protectedPayment ||
          !["unpaid", "failed"].includes(order.paymentStatus)
        ) {
          responseStatus = 409;
          responseBody = {
            message:
              "Cannot cancel an order with a paid or unresolved payment. Reconciliation or refund is required.",
          };
          return;
        }
        const product = await Product.findById(order.product).session(session);

        if (!product) {
          responseStatus = 404;
          responseBody = {
            message: "Product not found. Order was not cancelled.",
          };
          return;
        }

        const stockUpdate = {
          $inc: {
            quantity: order.quantity,
          },
        };

        // Make an out-of-stock product available again.
        // Do not reactivate inactive or sold products.
        if (product.status === "out_of_stock") {
          stockUpdate.$set = {
            status: "available",
          };
        }

        await Product.updateOne({ _id: product._id }, stockUpdate, { session });
      }

      // Update the order in the same transaction.
      order.status = status;
      await order.save({ session });

      responseStatus = 200;
      responseBody = {
        message: "Order status updated successfully",
        order,
      };
    });

    return res.status(responseStatus).json(responseBody);
  } catch (error) {
    console.error("Update order status error:", error);

    return res.status(500).json({
      message: "Server error while updating order status",
    });
  } finally {
    await session.endSession();
  }
};

const assignDeliveryAgent = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { deliveryAgentId } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(deliveryAgentId)) {
      return res.status(400).json({
        message: "Invalid delivery agent ID",
      });
    }

    const agent = await User.findOne({
      _id: deliveryAgentId,
      role: "deliveryAgent",
      status: "active",
    }).select("_id name phone role status");

    if (!agent) {
      return res.status(404).json({
        message: "Active delivery agent not found",
      });
    }

    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    // Prevent delivery assignment for unpaid online orders.
    if (order.paymentStatus !== "paid") {
      return res.status(400).json({
        message: "Payment must be confirmed before assigning a delivery agent",
      });
    }

    if (order.status !== "ready_for_delivery") {
      return res.status(400).json({
        message:
          "A delivery agent can only be assigned when the order is ready for delivery",
      });
    }

    if (
      !["not_assigned", "assigned", "failed"].includes(order.deliveryStatus)
    ) {
      return res.status(400).json({
        message:
          "This delivery cannot be assigned or reassigned in its current status",
      });
    }

    const previousAgentId = order.deliveryAgent;

    if (!Array.isArray(order.deliveryAssignmentHistory)) {
      order.deliveryAssignmentHistory = [];
    }

    // Record the previous assignment when an agent is being replaced.
    if (
      previousAgentId &&
      previousAgentId.toString() !== agent._id.toString()
    ) {
      const previousAssignment = order.deliveryAssignmentHistory
        .slice()
        .reverse()
        .find(
          (assignment) =>
            assignment.deliveryAgent.toString() ===
              previousAgentId.toString() && assignment.outcome === "assigned",
        );

      if (previousAssignment) {
        previousAssignment.outcome = "reassigned";
      }
    }

    // Record the new assignment.
    order.deliveryAssignmentHistory.push({
      deliveryAgent: agent._id,
      assignedBy: req.user.id,
      assignedAt: new Date(),
      outcome: "assigned",
    });

    order.deliveryAgent = agent._id;
    order.deliveryStatus = "assigned";

    order.set("deliveryTracking.buyerLiveLocation", undefined);
    order.markModified("deliveryTracking.buyerLiveLocation");

    order.set("deliveryTracking.currentLocation", undefined);
    order.markModified("deliveryTracking.currentLocation");

    await order.save();

    await createNotification({
      recipient: agent._id,
      type: "delivery_assigned",
      title: "New delivery assigned",
      message: `You have been assigned delivery for order ${order.orderNumber}.`,
      link: "/delivery/dashboard",
    });

    if (
      previousAgentId &&
      previousAgentId.toString() !== agent._id.toString()
    ) {
      await createNotification({
        recipient: previousAgentId,
        type: "delivery_reassigned",
        title: "Delivery reassigned",
        message: `Order ${order.orderNumber} has been reassigned to another delivery agent.`,
        link: "/delivery/dashboard",
      });
    }

    return res.status(200).json({
      message: "Delivery agent assigned successfully",
      order,
      deliveryAgent: agent,
    });
  } catch (error) {
    console.error("Assign delivery agent error:", error);

    return res.status(500).json({
      message: "Server error while assigning delivery agent",
    });
  }
};

const updateDeliveryStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { deliveryStatus } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    const allowedStatuses = ["picked_up", "in_transit", "delivered", "failed"];

    if (!allowedStatuses.includes(deliveryStatus)) {
      return res.status(400).json({
        message: "Invalid delivery status",
      });
    }

    const order = await Order.findOne({
      _id: orderId,
      deliveryAgent: req.user.id,
    });

    if (!order) {
      return res.status(404).json({
        message: "Order not found or not assigned to you",
      });
    }

    // The farmer must prepare the order before pickup.
    if (
      deliveryStatus === "picked_up" &&
      order.status !== "ready_for_delivery"
    ) {
      return res.status(400).json({
        message:
          "The order must be ready for delivery before it can be picked up",
      });
    }

    // Prevent updates to cancelled or completed orders.
    if (["cancelled", "completed"].includes(order.status)) {
      return res.status(400).json({
        message: "Cannot update delivery status for this order",
      });
    }

    const allowedTransitions = {
      not_assigned: [],
      assigned: ["picked_up", "failed"],
      picked_up: ["in_transit", "failed"],
      in_transit: ["delivered", "failed"],
      delivered: [],
      failed: [],
    };

    if (
      !allowedTransitions[order.deliveryStatus] ||
      !allowedTransitions[order.deliveryStatus].includes(deliveryStatus)
    ) {
      return res.status(400).json({
        message: `Cannot change delivery status from ${order.deliveryStatus} to ${deliveryStatus}`,
      });
    }

    order.deliveryStatus = deliveryStatus;

    // Update the current assignment's outcome when the delivery ends.
    if (deliveryStatus === "failed" || deliveryStatus === "delivered") {
      order.set("deliveryTracking.buyerLiveLocation", undefined);
      order.markModified("deliveryTracking.buyerLiveLocation");

      order.set("deliveryTracking.currentLocation", undefined);
      order.markModified("deliveryTracking.currentLocation");

      const history = Array.isArray(order.deliveryAssignmentHistory)
        ? order.deliveryAssignmentHistory
        : [];

      const currentAssignment = history
        .slice()
        .reverse()
        .find(
          (assignment) =>
            assignment.deliveryAgent.toString() === req.user.id.toString() &&
            assignment.outcome === "assigned",
        );

      if (currentAssignment) {
        currentAssignment.outcome = deliveryStatus;
      }
    }

    await order.save();

    const deliveryMessages = {
      picked_up: {
        title: "Your order has been picked up",
        message: `Order ${order.orderNumber} has been collected by the delivery agent.`,
      },
      in_transit: {
        title: "Your order is on the way",
        message: `Order ${order.orderNumber} is now in transit.`,
      },
      delivered: {
        title: "Your order has been delivered",
        message: `Order ${order.orderNumber} has been marked as delivered. Please confirm receipt.`,
      },
      failed: {
        title: "Delivery unsuccessful",
        message: `Delivery for order ${order.orderNumber} was unsuccessful.`,
      },
    };

    const notification = deliveryMessages[deliveryStatus];

    if (notification) {
      await createNotification({
        recipient: order.buyer,
        type: `delivery_${deliveryStatus}`,
        title: notification.title,
        message: notification.message,
        link: "/buyer/orders",
      });
    }

    return res.status(200).json({
      message: "Delivery status updated successfully",
      order,
    });
  } catch (error) {
    console.error("Update delivery status error:", error);

    return res.status(500).json({
      message: "Server error while updating delivery status",
    });
  }
};

const getDeliveryHistory = async (req, res) => {
  try {
    const { orderId } = req.params;

    // Validate the order ID.
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    // Find the order and retrieve its delivery history.
    const order = await Order.findById(orderId)
      .select("orderNumber status deliveryStatus deliveryAssignmentHistory")
      .populate(
        "deliveryAssignmentHistory.deliveryAgent",
        "name phone role status",
      )
      .populate("deliveryAssignmentHistory.assignedBy", "name role")
      .lean();

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    return res.status(200).json({
      message: "Delivery history retrieved successfully",
      orderNumber: order.orderNumber,
      orderStatus: order.status,
      deliveryStatus: order.deliveryStatus,
      count: order.deliveryAssignmentHistory
        ? order.deliveryAssignmentHistory.length
        : 0,
      history: order.deliveryAssignmentHistory || [],
    });
  } catch (error) {
    console.error("Get delivery history error:", error);

    return res.status(500).json({
      message: "Server error while fetching delivery history",
    });
  }
};

const confirmDelivery = async (req, res) => {
  let session;
  try {
    const { orderId } = req.params;

    // Validate the order ID.
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    session = await mongoose.startSession();
    let order;
    await session.withTransaction(async () => {
      order = await Order.findOne({ _id: orderId, buyer: req.user.id }).session(session);
      if (!order) throw Object.assign(new Error("Order not found"), {statusCode:404});
      if (order.buyerConfirmedDelivery || order.status !== "ready_for_delivery" || order.deliveryStatus !== "delivered" || order.paymentStatus !== "paid" || !order.deliveryAgent) throw Object.assign(new Error("Order is not eligible for delivery confirmation"), {statusCode:409});
      if (!payoutEntries(order)) throw Object.assign(new Error("Order financial breakdown requires review"), {statusCode:409});
      order.buyerConfirmedDelivery = true;
      order.buyerConfirmedAt = new Date();
      order.status = "completed";
      order.set("deliveryTracking.buyerLiveLocation", undefined);
      order.markModified("deliveryTracking.buyerLiveLocation");
      order.set("deliveryTracking.currentLocation", undefined);
      order.markModified("deliveryTracking.currentLocation");
      await order.save({session});
      await preparePayoutRecords(order, session);
    });
    try {
    await createNotification({
      recipient: order.farmer,
      type: "delivery_confirmed",
      title: "Buyer confirmed delivery",
      message: `The buyer has confirmed receipt of order ${order.orderNumber}.`,
      link: "/farmer/orders",
    });

    if (order.deliveryAgent) {
      await createNotification({
        recipient: order.deliveryAgent,
        type: "delivery_confirmed",
        title: "Delivery confirmed",
        message: `The buyer has confirmed receipt of order ${order.orderNumber}.`,
        link: "/delivery/dashboard",
      });
    }

    } catch (notificationError) { console.error("Delivery confirmation notification:", notificationError); }
    return res.status(200).json({
      message: "Delivery confirmed successfully",
      order,
    });
  } catch (error) {
    console.error("Confirm delivery error:", error);

    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : "Server error while confirming delivery",
    });
  } finally { if (session) await session.endSession(); }
};

const updateDeliveryLocation = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { latitude, longitude, accuracy } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      typeof longitude !== "number" ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180 ||
      (accuracy !== undefined &&
        (typeof accuracy !== "number" ||
          !Number.isFinite(accuracy) ||
          accuracy < 0))
    ) {
      return res.status(400).json({
        message: "Invalid GPS coordinates or accuracy",
      });
    }

    const order = await Order.findOneAndUpdate(
      {
        _id: orderId,
        deliveryAgent: req.user.id,
        status: "ready_for_delivery",
        deliveryStatus: { $in: ["picked_up", "in_transit"] },
      },
      {
        $set: {
          "deliveryTracking.currentLocation.latitude": latitude,
          "deliveryTracking.currentLocation.longitude": longitude,
          "deliveryTracking.currentLocation.accuracy": accuracy ?? null,
          "deliveryTracking.currentLocation.updatedAt": new Date(),
        },
      },
      {
        returnDocument: "after",
        runValidators: true,
      },
    );

    if (!order) {
      return res.status(404).json({
        message: "Active delivery not found or not assigned to you",
      });
    }

    return res.status(200).json({
      message: "Delivery location updated successfully",
      location: order.deliveryTracking.currentLocation,
    });
  } catch (error) {
    console.error("Update delivery location error:", error);

    return res.status(500).json({
      message: "Server error while updating delivery location",
    });
  }
};

// Get the latest delivery location for the buyer's own order
const getBuyerDeliveryLocation = async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID",
      });
    }

    // Only retrieve an order belonging to the logged-in buyer.
    const order = await Order.findOne({
      _id: orderId,
      buyer: req.user.id,
    }).select(
      "orderNumber status deliveryStatus deliveryAgent deliveryTracking.currentLocation",
    );

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    // Do not expose the agent's location after delivery ends.
    if (
      order.status !== "ready_for_delivery" ||
      !["picked_up", "in_transit"].includes(order.deliveryStatus) ||
      !order.deliveryAgent
    ) {
      return res.status(200).json({
        trackingAvailable: false,
        message: "Live tracking is not available for this delivery",
      });
    }

    const location = order.deliveryTracking?.currentLocation;

    if (
      typeof location?.latitude !== "number" ||
      typeof location?.longitude !== "number" ||
      !location?.updatedAt
    ) {
      return res.status(200).json({
        trackingAvailable: false,
        message: "Waiting for the delivery agent's location",
      });
    }

    return res.status(200).json({
      trackingAvailable: true,
      orderNumber: order.orderNumber,
      deliveryStatus: order.deliveryStatus,
      location: {
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
        updatedAt: location.updatedAt,
      },
    });
  } catch (error) {
    console.error("Get buyer delivery location error:", error);

    return res.status(500).json({
      message: "Server error while fetching delivery location",
    });
  }
};

module.exports = {
  getMyOrders,
  getBuyerDeliveryLocation,
  getMyDeliveries,
  getOrderById,
  updateOrderStatus,
  assignDeliveryAgent,
  updateDeliveryStatus,
  updateDeliveryLocation,
  getDeliveryHistory,
  confirmDelivery,
};
