const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true, immutable: true },
    commissionRate: {
      type: Number,
      default: 1,
      min: 0,
      max: 100,
      required: true,
    },
    deliveryFee: { type: Number, default: 0, min: 0, required: true },
    deliveryPricingMode: {
      type: String,
      enum: ["fixed", "distance"],
      default: "fixed",
    },
    deliveryBaseFee: { type: Number, default: 50, min: 0 },
    deliveryIncludedKm: { type: Number, default: 3, min: 0 },
    deliveryPerKm: { type: Number, default: 10, min: 0 },
    deliveryMaxKm: { type: Number, default: 100, min: 1 },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true },
);
module.exports = mongoose.model("PaymentSettings", schema);
