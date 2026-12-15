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

const { getRoadDistance, calculateDeliveryFee } = require("../services/deliveryPricingService");
const { roundCheckout } = require("../services/checkoutRounding");
const { createHmac, timingSafeEqual } = require("crypto");

function quoteSignature(payload) {
  if (!process.env.ORS_API_KEY) throw httpError("Routing not configured", 503);
  return createHmac("sha256", process.env.ORS_API_KEY).update(payload).digest("hex");
}
function quoteContext(product, quantity, location, settings, buyer) {
  return JSON.stringify([String(buyer), String(product._id), quantity, product.price,
    product.location?.coordinates, location?.longitude, location?.latitude,
    settings.deliveryPricingMode, settings.deliveryFee, settings.deliveryBaseFee, settings.deliveryIncludedKm,
    settings.deliveryPerKm, settings.deliveryMaxKm]);
}
function readQuote(token, context) {
  if (typeof token !== "string" || token.length > 4096) throw httpError("Calculate a fresh delivery quote", 409);
  const [payload, signature, extra] = token.split(".");
  if (!payload || !/^[a-f0-9]{64}$/.test(signature || "") || extra !== undefined ||
      !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(quoteSignature(payload), "hex")))
    throw httpError("Invalid delivery quote", 409);
  let quote;
  try { quote = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { throw httpError("Invalid delivery quote", 409); }
  if (quote.context !== context || !Number.isFinite(quote.expiresAt) || quote.expiresAt <= Date.now())
    throw httpError("Delivery quote changed or expired. Calculate it again.", 409);
  return quote.distanceMeters;
}
const getDeliveryQuote = async (req, res) => {
  try {
    const { product, quantityRequested, deliveryLocation } = req.body || {};
    const quantity = Number(quantityRequested);
    if (!mongoose.Types.ObjectId.isValid(product) || !Number.isFinite(quantity) || quantity < 0.01)
      throw httpError("Invalid product or quantity", 400);
    const item = await Product.findById(product);
    if (!item || item.status !== "available" || item.moderation?.status === "removed" || item.quantity < quantity)
      throw httpError("Product unavailable or insufficient stock", 409);
    if (String(item.farmer) === String(req.user.id)) throw httpError("You cannot order your own product", 400);
    const settings = await PaymentSettings.findOne({key: "default"});
    if (!settings) throw httpError("Payment settings not configured", 503);
    let deliveryFee = settings.deliveryFee, deliveryPricing = {mode: "fixed"}, quoteToken = null, expiresAt = null;
    if (settings.deliveryPricingMode === "distance") {
      const distanceMeters = await getRoadDistance(item.location?.coordinates, [deliveryLocation?.longitude, deliveryLocation?.latitude]);
      ({deliveryFee, deliveryPricing} = calculateDeliveryFee(distanceMeters, settings));
      expiresAt = Date.now() + 5 * 60 * 1000;
      const payload = Buffer.from(JSON.stringify({context: quoteContext(item, quantity, deliveryLocation, settings, req.user.id), distanceMeters, expiresAt})).toString("base64url");
      quoteToken = `${payload}.${quoteSignature(payload)}`;
    }
    const subtotal = Math.round(item.price * quantity * 100) / 100;
    const rounded = roundCheckout(Math.round(subtotal * 100), Math.round(deliveryFee * 100));
    return res.json({subtotal, deliveryFee: rounded.deliveryFeeBututs / 100, totalAmount: rounded.totalBututs / 100, deliveryPricing, quoteToken, expiresAt, currency: "GMD"});
  } catch (error) {
    return res.status(error.statusCode || 500).json({message: error.statusCode ? error.message : "Could not calculate delivery quote"});
  }
};

async function createOrderForRequest(purchaseRequest, session, quoteToken, legacy = false) {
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
  let deliveryFeeBututs = Math.round(configuredDeliveryFee * 100);
  let deliveryPricing = { mode: "fixed" };
  if (settings.deliveryPricingMode === "distance" && !legacy) {
    const distance = readQuote(quoteToken, quoteContext(product, requestedQuantity, purchaseRequest.deliveryLocation, settings, purchaseRequest.buyer));
    const priced = calculateDeliveryFee(distance, settings);
    deliveryFeeBututs = Math.round(priced.deliveryFee * 100);
    deliveryPricing = priced.deliveryPricing;
  }
  const rounded = roundCheckout(subtotalBututs, deliveryFeeBututs);
  deliveryFeeBututs = rounded.deliveryFeeBututs;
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
        deliveryPricing,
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
      quoteToken,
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
      const order = await createOrderForRequest(request, session, quoteToken);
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

      const order = await createOrderForRequest(purchaseRequest, session, null, true);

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
  getDeliveryQuote,
  createPurchaseRequest,
  getFarmerPurchaseRequests,
  respondToPurchaseRequest,
};
