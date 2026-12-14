require("dotenv").config();

const express = require("express");
const cors = require("cors");

const authRoutes = require("./routes/authRoutes");
const testRoutes = require("./routes/testRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const productRoutes = require("./routes/productRoutes");
const purchaseRequestRoutes = require("./routes/purchaseRequestRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const reviewRoutes = require("./routes/reviewRoutes");
const adminRoutes = require("./routes/adminRoutes");
const notificationRoutes = require("./routes/notificationRoutes");

const connectDB = require("./config/db");
const mongoose = require("mongoose");
const {
  startPaymentReconciliationService,
} = require("./services/paymentReconciliationService");

const app = express();

// Connect to MongoDB
async function startDatabaseWorkers() {
  await connectDB();
  await mongoose.connection.asPromise();
  startPaymentReconciliationService();
}

startDatabaseWorkers().catch((error) => {
  console.error("Database startup failed:", error.message);
  process.exit(1);
});

// Middleware
app.use(cors());
app.use("/api/payments/webhook", require("./routes/paymentWebhookRoutes"));
app.use(express.json());
app.use("/uploads", express.static("uploads"));
app.use("/api/auth", authRoutes);
app.use("/api/test", testRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/products", productRoutes);
app.use("/api/purchase-requests", purchaseRequestRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/delivery-agents", require("./routes/deliveryAgentRoutes"));
app.use("/api/payments", paymentRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/payout-details", require("./routes/payoutProfileRoutes"));
app.use("/api/earnings", require("./routes/earningsRoutes"));
app.use("/api/reports", require("./routes/reportRoutes"));
app.use("/api/notifications", notificationRoutes);

// Test route
app.get("/", (req, res) => {
  res.json({
    message: "Farmer-Buyer Marketplace API is running",
  });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
