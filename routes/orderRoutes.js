const express = require("express");

const {
  getMyOrders,
  getMyDeliveries,
  getBuyerDeliveryLocation,
  getOrderById,
  updateOrderStatus,
  assignDeliveryAgent,
  updateDeliveryStatus,
  updateDeliveryLocation,
  getDeliveryHistory,
  confirmDelivery,
} = require("../controllers/orderController");

const {
  updateBuyerLocation,
  getBuyerLocation,
  stopBuyerLocation,
  startBuyerLocation,
} = require("../controllers/buyerLocationController");

const protect = require("../middleware/authMiddleware");
const authorizeRoles = require("../middleware/roleMiddleware");

const router = express.Router();

// View the logged-in user's orders
router.get("/", protect, getMyOrders);

router.get(
  "/my-deliveries",
  protect,
  require("../middleware/roleMiddleware")("deliveryAgent"),
  getMyDeliveries,
);

router.patch(
  "/:orderId/delivery-status",
  protect,
  require("../middleware/roleMiddleware")("deliveryAgent"),
  updateDeliveryStatus,
);

router.patch(
  "/:orderId/delivery-location",
  protect,
  require("../middleware/roleMiddleware")("deliveryAgent"),
  updateDeliveryLocation,
);

router.get(
  "/:orderId/delivery-location",
  protect,
  authorizeRoles("buyer", "farmer"),
  getBuyerDeliveryLocation,
);

router.patch(
  "/:orderId/status",
  protect,
  require("../middleware/roleMiddleware")("farmer"),
  updateOrderStatus,
);

router.patch(
  "/:orderId/assign-delivery",
  protect,
  require("../middleware/roleMiddleware")("admin"),
  assignDeliveryAgent,
);

// Admin views an order's delivery assignment history
router.get(
  "/:orderId/delivery-history",
  protect,
  require("../middleware/roleMiddleware")("admin"),
  getDeliveryHistory,
);

// View one order's details
router.get("/:orderId", protect, getOrderById);

router.patch(
  "/:orderId/confirm-delivery",
  protect,
  authorizeRoles("buyer", "farmer"),
  confirmDelivery,
);

// Buyer shares live GPS location.
router.patch(
  "/:orderId/buyer-location",
  protect,
  authorizeRoles("buyer", "farmer"),
  updateBuyerLocation,
);

// Assigned delivery agent locates the buyer.
router.get(
  "/:orderId/buyer-location",
  protect,
  authorizeRoles("deliveryAgent"),
  getBuyerLocation,
);

// Buyer stops live GPS sharing.
router.delete(
  "/:orderId/buyer-location",
  protect,
  authorizeRoles("buyer", "farmer"),
  stopBuyerLocation,
);

router.post(
  "/:orderId/buyer-location",
  protect,
  authorizeRoles("buyer", "farmer"),
  startBuyerLocation,
);

module.exports = router;
