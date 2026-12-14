const mongoose = require("mongoose");

const PurchaseRequest = require("../models/PurchaseRequest");
const Product = require("../models/Product");
const User = require("../models/User");
const Order = require("../models/Order");
const PaymentSettings = require("../models/PaymentSettings");
const createNotification = require("../utils/createNotification");

function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

async function createOrderForRequest(purchaseRequest, session) {
  const expiryHours = Number(process.env.ORDER_PAYMENT_EXPIRY_HOURS || 24);
  if (!Number.isFinite(expiryHours) || expiryHours <= 0 || expiryHours > 168) {
    throw httpError("Invalid order expiration configuration", 500);
  }
  // Acceptance: load the product.
  const product = await Product.findById(purchaseRequest.product).session(
    session,
  );

  if (!product) {
    const error = new Error("Product not found");
    error.statusCode = 404;
    throw error;
  }

  const requestedQuantity = purchaseRequest.quantityRequested;

  if (
    product.moderation?.status === "removed" ||
    product.status !== "available" ||
    product.quantity < requestedQuantity
  ) {
    const error = new Error("Product is unavailable or has insufficient stock");
    error.statusCode = 400;
    throw error;
  }

  // Reduce stock only if enough quantity remains.
  const updatedProduct = await Product.findOneAndUpdate(
    {
      _id: product._id,
      status: "available",
      "moderation.status": { $ne: "removed" },
      quantity: { $gte: requestedQuantity },
    },
    {
      $inc: { quantity: -requestedQuantity },
    },
    {
      new: true,
      session,
    },
  );

  if (!updatedProduct) {
    const error = new Error(
      "Insufficient stock. Please check the available quantity.",
    );
    error.statusCode = 400;
    throw error;
  }

  // Mark the product out of stock when its quantity reaches zero.
  if (updatedProduct.quantity === 0) {
    await Product.updateOne(
      { _id: updatedProduct._id },
      { $set: { status: "out_of_stock" } },
      { session },
    );
  }

  // Retrieve the admin's saved payment settings.
  const settings = await PaymentSettings.findOne({
    key: "default",
  }).session(session);

  if (!settings) {
    const error = new Error(
      "Payment settings are not configured. Please contact the admin.",
    );
    error.statusCode = 503;
    throw error;
  }

  const commissionRate = Number(settings.commissionRate);
  const configuredDeliveryFee = Number(settings.deliveryFee);

  if (
    !Number.isFinite(commissionRate) ||
    commissionRate < 0 ||
    commissionRate > 100 ||
    !Number.isFinite(configuredDeliveryFee) ||
    configuredDeliveryFee < 0
  ) {
    const error = new Error("Invalid payment settings");
    error.statusCode = 500;
    throw error;
  }

  // Calculate money in bututs to avoid rounding errors.
  const unitPrice = product.price;
  const subtotalBututs = Math.round(requestedQuantity * unitPrice * 100);
  const deliveryFeeBututs = Math.round(configuredDeliveryFee * 100);
  const commissionBututs = Math.round((subtotalBututs * commissionRate) / 100);

  const subtotal = subtotalBututs / 100;
  const deliveryFee = deliveryFeeBututs / 100;
  const commissionAmount = commissionBututs / 100;
  const farmerEarnings = (subtotalBututs - commissionBututs) / 100;
  const deliveryEarnings = deliveryFee;
  const totalAmount = (subtotalBututs + deliveryFeeBututs) / 100;

  // Create exactly one order for this purchase request.
  const [order] = await Order.create(
    [
      {
        orderNumber: `ORD-${new mongoose.Types.ObjectId()
          .toString()
          .toUpperCase()}`,
        buyer: purchaseRequest.buyer,
        farmer: purchaseRequest.farmer,
        product: purchaseRequest.product,
        purchaseRequest: purchaseRequest._id,
        quantity: requestedQuantity,

        unitPrice,
        subtotal,
        deliveryFee,
        commissionRate,
        commissionAmount,
        farmerEarnings,
        deliveryEarnings,
        totalAmount,

        deliveryAddress: purchaseRequest.deliveryAddress,
        deliveryLocation: purchaseRequest.deliveryLocation,
        paymentExpiresAt: new Date(Date.now() + expiryHours * 3600000),
        currency: "GMD",
        status: "pending",
        paymentStatus: "unpaid",
        deliveryStatus: "not_assigned",
      },
    ],
    { session },
  );

  return order;
}

const createPurchaseRequest = async (req, res) => {
  let session;
  try {
    const {
      product,
      quantityRequested,
      message = "",
      deliveryAddress = "",
      deliveryLocation,
    } = req.body;
    if (!mongoose.Types.ObjectId.isValid(product))
      throw httpError("Invalid product ID", 400);
    const quantity = Number(quantityRequested);
    if (!Number.isFinite(quantity) || quantity < 0.01)
      throw httpError("Requested quantity must be at least 0.01", 400);
    if (
      typeof message !== "string" ||
      message.trim().length > 500 ||
      typeof deliveryAddress !== "string" ||
      deliveryAddress.trim().length > 300
    ) {
      throw httpError("Invalid delivery address or message", 400);
    }
    let location;
    if (deliveryLocation != null) {
      const { latitude, longitude, accuracy } = deliveryLocation;
      if (
        !Number.isFinite(latitude) ||
        Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) ||
        Math.abs(longitude) > 180 ||
        (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0))
      ) {
        throw httpError("Invalid GPS coordinates", 400);
      }
      location = {
        latitude,
        longitude,
        accuracy: accuracy ?? null,
        capturedAt: new Date(),
      };
    }
    if (!location && !deliveryAddress.trim())
      throw httpError("Delivery location or address is required", 400);
    const purchaser = await User.findById(req.user.id);
    if (!purchaser || !["buyer", "farmer"].includes(purchaser.role))
      throw httpError("Only buyers and farmers can place orders", 403);
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      const item = await Product.findById(product).session(session);
      if (!item) throw httpError("Product not found", 404);
      if (String(item.farmer) === String(req.user.id))
        throw httpError("You cannot order your own product", 400);
      const [request] = await PurchaseRequest.create(
        [
          {
            buyer: req.user.id,
            farmer: item.farmer,
            product: item._id,
            quantityRequested: quantity,
            message: message.trim(),
            deliveryAddress: deliveryAddress.trim() || "GPS delivery location",
            deliveryLocation: location,
            status: "accepted",
          },
        ],
        { session },
      );
      const order = await createOrderForRequest(request, session);
      result = { purchaseRequest: request, order };
    });
    try {
      await createNotification({
        recipient: result.order.farmer,
        type: "purchase_request",
        title: "New order placed",
        message: `Order ${result.order.orderNumber} has been placed and is awaiting payment.`,
        link: "/farmer/orders",
      });
    } catch (error) {
      console.error("Order notification failed:", error.message);
    }
    return res.status(201).json({
      message:
        "Order created successfully. Complete payment within the payment deadline.",
      ...result,
    });
  } catch (error) {
    console.error("Create order error:", error.message);
    return res
      .status(error.statusCode || (error.code === 11000 ? 409 : 500))
      .json({
        message: error.statusCode
          ? error.message
          : error.code === 11000
            ? "Duplicate order reference"
            : "Server error while creating order",
      });
  } finally {
    if (session) await session.endSession();
  }
};

const getFarmerPurchaseRequests = async (req, res) => {
  try {
    const requests = await PurchaseRequest.find({
      farmer: req.user.id,
    })
      .populate("buyer", "name phone")
      .populate("product", "name price quantity unit images")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      count: requests.length,
      requests,
    });
  } catch (error) {
    console.error("Get farmer purchase requests error:", error);

    return res.status(500).json({
      message: "Server error while fetching purchase requests",
    });
  }
};

const respondToPurchaseRequest = async (req, res) => {
  const { status } = req.body;
  const { requestId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    return res.status(400).json({
      message: "Invalid purchase request ID",
    });
  }

  if (!["accepted", "rejected"].includes(status)) {
    return res.status(400).json({
      message: "Status must be accepted or rejected",
    });
  }

  const session = await mongoose.startSession();

  try {
    let result;

    await session.withTransaction(async () => {
      const purchaseRequest = await PurchaseRequest.findOne({
        _id: requestId,
        farmer: req.user.id,
        status: "pending",
      }).session(session);

      if (!purchaseRequest) {
        const error = new Error(
          "Pending purchase request not found or you do not have permission to respond to it",
        );
        error.statusCode = 404;
        throw error;
      }

      // Rejection does not create an order or change stock.
      if (status === "rejected") {
        const updatedRequest = await PurchaseRequest.findOneAndUpdate(
          {
            _id: requestId,
            farmer: req.user.id,
            status: "pending",
          },
          { $set: { status: "rejected" } },
          { new: true, session },
        );

        if (!updatedRequest) {
          const error = new Error("This request has already been handled");
          error.statusCode = 409;
          throw error;
        }

        result = {
          message: "Purchase request rejected successfully",
          request: updatedRequest,
        };

        return;
      }

      const order = await createOrderForRequest(purchaseRequest, session);

      // Change the request to accepted only within the transaction.
      const updatedRequest = await PurchaseRequest.findOneAndUpdate(
        {
          _id: requestId,
          farmer: req.user.id,
          status: "pending",
        },
        { $set: { status: "accepted" } },
        { new: true, session },
      );

      if (!updatedRequest) {
        const error = new Error("This request has already been handled");
        error.statusCode = 409;
        throw error;
      }

      result = {
        message: "Purchase request accepted and order created successfully",
        request: updatedRequest,
        order,
      };
    });

    const productDetails = await Product.findById(
      result.request.product,
    ).select("name");

    const productName = productDetails?.name || "your requested product";

    if (status === "accepted") {
      await createNotification({
        recipient: result.request.buyer,
        type: "request_accepted",
        title: "Purchase request accepted",
        message: `Your request for ${productName} has been accepted. You can now proceed with payment.`,
        link: "/buyer/orders",
      });
    } else {
      await createNotification({
        recipient: result.request.buyer,
        type: "request_rejected",
        title: "Purchase request rejected",
        message: `Your purchase request for ${productName} was rejected by the farmer.`,
        link: "/buyer/requests",
      });
    }

    return res.status(200).json(result);
  } catch (error) {
    console.error("Respond to purchase request error:", error);

    if (error.statusCode) {
      return res.status(error.statusCode).json({
        message: error.message,
      });
    }

    if (error.code === 11000) {
      return res.status(409).json({
        message: "An order already exists for this purchase request",
      });
    }

    return res.status(500).json({
      message: "Server error while responding to purchase request",
    });
  } finally {
    await session.endSession();
  }
};

module.exports = {
  createPurchaseRequest,
  getFarmerPurchaseRequests,
  respondToPurchaseRequest,
};
