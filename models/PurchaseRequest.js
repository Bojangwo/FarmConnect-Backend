const mongoose = require("mongoose");

const purchaseRequestSchema = new mongoose.Schema(
  {
    buyer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    farmer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },

    quantityRequested: {
      type: Number,
      required: true,
      min: 0.01,
    },

    message: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    deliveryAddress: {
      type: String,
      trim: true,
      required: true,
      maxlength: 300,
    },

    deliveryLocation: {
      latitude: {
        type: Number,
        min: -90,
        max: 90,
        default: null,
      },
      longitude: {
        type: Number,
        min: -180,
        max: 180,
        default: null,
      },
      accuracy: {
        type: Number,
        min: 0,
        default: null,
      },
      capturedAt: {
        type: Date,
        default: null,
      },
    },

    status: {
      type: String,
      enum: ["pending", "accepted", "rejected", "cancelled", "expired"],
      default: "pending",
    },
  },
  {
    timestamps: true,
  },
);

purchaseRequestSchema.index({ buyer: 1 });
purchaseRequestSchema.index({ farmer: 1 });
purchaseRequestSchema.index({ product: 1 });
purchaseRequestSchema.index({ status: 1 });

const PurchaseRequest = mongoose.model(
  "PurchaseRequest",
  purchaseRequestSchema,
);

module.exports = PurchaseRequest;
