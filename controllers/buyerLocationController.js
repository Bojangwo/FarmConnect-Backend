const mongoose = require("mongoose");
const Order = require("../models/Order");
const { randomUUID } = require("crypto");

const activeStatuses = ["picked_up", "in_transit"];

function validCoordinates(latitude, longitude) {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

exports.startBuyerLocation = async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID.",
      });
    }

    const filter = {
      _id: orderId,
      buyer: req.user.id,
      status: "ready_for_delivery",
      paymentStatus: "paid",
      deliveryStatus: { $in: activeStatuses },
    };

    const order = await Order.findOne(filter).select(
      "deliveryAgent deliveryAssignmentHistory",
    );

    const assignment = order?.deliveryAssignmentHistory?.at(-1);

    if (
      !assignment ||
      !order.deliveryAgent ||
      String(assignment.deliveryAgent) !== String(order.deliveryAgent)
    ) {
      return res.status(409).json({
        message: "No active delivery assignment.",
      });
    }

    const sessionId = randomUUID();

    const result = await Order.updateOne(
      {
        ...filter,
        deliveryAgent: order.deliveryAgent,
        $expr: {
          $eq: [
            {
              $arrayElemAt: ["$deliveryAssignmentHistory._id", -1],
            },
            assignment._id,
          ],
        },
      },
      {
        $set: {
          "deliveryTracking.buyerLiveLocation": {
            sessionId,
            assignmentId: assignment._id,
            sharingEnabled: true,
            updatedAt: new Date(),
          },
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(409).json({
        message: "Delivery assignment has changed.",
      });
    }

    return res.json({
      message: "Location sharing started.",
      sessionId,
      assignmentId: assignment._id,
    });
  } catch (error) {
    console.error("Start buyer location:", error.message);

    return res.status(500).json({
      message: "Unable to start location sharing.",
    });
  }
};

// Buyer shares their live location.
exports.updateBuyerLocation = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { latitude, longitude, accuracy, assignmentId, sessionId } = req.body;

    if (typeof sessionId !== "string" || !sessionId) {
      return res.status(400).json({
        message: "A valid sharing session is required.",
      });
    }

    if (
      !mongoose.isValidObjectId(orderId) ||
      !mongoose.isValidObjectId(assignmentId) ||
      !validCoordinates(latitude, longitude)
    ) {
      return res.status(400).json({
        message: "Invalid location or assignment.",
      });
    }

    if (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0)) {
      return res.status(400).json({
        message: "Invalid GPS accuracy.",
      });
    }

    const filter = {
      _id: orderId,
      buyer: req.user.id,
      status: "ready_for_delivery",
      paymentStatus: "paid",
      deliveryStatus: { $in: activeStatuses },
    };

    const order = await Order.findOne(filter).select(
      "deliveryAgent deliveryAssignmentHistory",
    );

    const assignment = order?.deliveryAssignmentHistory?.at(-1);

    if (
      !assignment ||
      !order.deliveryAgent ||
      String(assignment._id) !== String(assignmentId) ||
      String(assignment.deliveryAgent) !== String(order.deliveryAgent)
    ) {
      return res.status(409).json({
        message: "No matching active delivery assignment.",
      });
    }

    const result = await Order.updateOne(
      {
        ...filter,
        "deliveryTracking.buyerLiveLocation.sessionId": sessionId,
        "deliveryTracking.buyerLiveLocation.sharingEnabled": true,
        deliveryAgent: order.deliveryAgent,
        $expr: {
          $eq: [
            { $arrayElemAt: ["$deliveryAssignmentHistory._id", -1] },
            assignment._id,
          ],
        },
      },
      {
        $set: {
          "deliveryTracking.buyerLiveLocation": {
            latitude,
            longitude,
            accuracy: accuracy ?? null,
            updatedAt: new Date(),
            sharingEnabled: true,
            assignmentId: assignment._id,
            sessionId,
          },
        },
      },
      { runValidators: true },
    );

    if (!result.matchedCount) {
      return res.status(409).json({
        message: "Delivery assignment has changed.",
      });
    }

    return res.json({
      message: "Buyer location updated successfully.",
    });
  } catch (error) {
    console.error("Buyer location update:", error.message);

    return res.status(500).json({
      message: "Unable to update buyer location.",
    });
  }
};

// Assigned delivery agent retrieves the buyer's location.
exports.getBuyerLocation = async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID.",
      });
    }

    const order = await Order.findOne({
      _id: orderId,
      deliveryAgent: req.user.id,
      status: "ready_for_delivery",
      paymentStatus: "paid",
      deliveryStatus: {
        $in: ["assigned", ...activeStatuses],
      },
    }).select(
      "deliveryAddress deliveryLocation deliveryStatus " +
        "deliveryAssignmentHistory +deliveryTracking.buyerLiveLocation",
    );

    if (!order) {
      return res.status(404).json({
        message: "Active delivery not found.",
      });
    }

    const saved = order.deliveryLocation;
    const live = order.deliveryTracking?.buyerLiveLocation;
    const assignment = order.deliveryAssignmentHistory?.at(-1);

    const age = Date.now() - new Date(live?.updatedAt).getTime();

    const liveAvailable =
      activeStatuses.includes(order.deliveryStatus) &&
      live?.sharingEnabled &&
      assignment &&
      String(live.assignmentId) === String(assignment._id) &&
      validCoordinates(live.latitude, live.longitude) &&
      age >= 0 &&
      age <= 60000;

    return res.json({
      deliveryAddress: order.deliveryAddress,
      destination: validCoordinates(saved?.latitude, saved?.longitude)
        ? {
            latitude: saved.latitude,
            longitude: saved.longitude,
            accuracy: saved.accuracy,
          }
        : null,
      liveLocation: liveAvailable
        ? {
            latitude: live.latitude,
            longitude: live.longitude,
            accuracy: live.accuracy,
            updatedAt: live.updatedAt,
          }
        : null,
      liveAvailable: Boolean(liveAvailable),
    });
  } catch (error) {
    console.error("Buyer location retrieval:", error.message);

    return res.status(500).json({
      message: "Unable to retrieve buyer location.",
    });
  }
};

// Buyer stops sharing their live location.
exports.stopBuyerLocation = async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        message: "Invalid order ID.",
      });
    }

    const { sessionId } = req.body;

    if (typeof sessionId !== "string" || !sessionId) {
      return res.status(400).json({
        message: "A valid sharing session is required.",
      });
    }

    const result = await Order.updateOne(
      {
        _id: orderId,
        buyer: req.user.id,
        "deliveryTracking.buyerLiveLocation.sessionId": sessionId,
      },
      {
        $unset: {
          "deliveryTracking.buyerLiveLocation": "",
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        message: "Order not found.",
      });
    }

    return res.json({
      message: "Live location sharing stopped.",
    });
  } catch (error) {
    console.error("Stop buyer location:", error.message);

    return res.status(500).json({
      message: "Unable to stop location sharing.",
    });
  }
};
