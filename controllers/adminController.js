const bcrypt = require("bcryptjs");
const validPassword = require("../utils/passwordPolicy");
const User = require("../models/User");
const Order = require("../models/Order");
const createAuditLog = require("../utils/createAuditLog");

// Admin: Get all registered users
const getAllUsers = async (req, res) => {
  try {
    const users = await User.find().select("-password").sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: users.length,
      users,
    });
  } catch (error) {
    console.error("Error fetching users:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch users",
    });
  }
};

const updateUserStatus = async (req, res) => {
  try {
    const { status } = req.body;

    const allowedStatuses = ["active", "inactive", "suspended"];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account status",
      });
    }

    const user = await User.findById(req.params.userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Prevent administrators from disabling their own accounts
    if (user._id.toString() === req.user._id.toString()) {
      return res.status(403).json({
        success: false,
        message: "You cannot change your own account status",
      });
    }

    // Protect administrator accounts from this operation
    if (user.role === "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator accounts cannot be modified here",
      });
    }

    const previousStatus = user.status;

    if (previousStatus === status) {
      return res.status(200).json({
        success: true,
        message: "User account status is already up to date",
        user: {
          _id: user._id,
          name: user.name,
          role: user.role,
          status: user.status,
        },
      });
    }

    user.status = status;
    await user.save();

    await createAuditLog({
      admin: req.user.id,
      action: "USER_STATUS_CHANGED",
      targetType: "User",
      targetId: user._id,
      details: {
        userName: user.name,
        userRole: user.role,
        previousStatus,
        newStatus: status,
      },
      ipAddress: req.ip,
    });

    res.status(200).json({
      success: true,
      message: `User account updated to ${status}`,
      user: {
        _id: user._id,
        name: user.name,
        role: user.role,
        status: user.status,
      },
    });
  } catch (error) {
    console.error("Error updating user status:", error);

    res.status(500).json({
      success: false,
      message: "Failed to update user status",
    });
  }
};

const getAllOrders = async (req, res) => {
  try {
    const orders = await Order.find()
      .select(
        "-deliveryTracking.buyerLiveLocation -deliveryTracking.currentLocation",
      )
      .populate("buyer", "name phone")
      .populate("farmer", "name phone")
      .populate("product", "name images")
      .populate("deliveryAgent", "name phone")
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (error) {
    console.error("Admin get orders error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch orders",
    });
  }
};

const createDeliveryAgent = async (req, res) => {
  try {
    const { name, email, phone, temporaryPassword } = req.body;
    if (
      ![name, email, phone].every((v) => typeof v === "string" && v.trim()) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      !validPassword(temporaryPassword)
    ) {
      return res.status(400).json({
        message:
          "Provide valid name, email, phone and a temporary password of at least 12 characters (maximum 72 UTF-8 bytes).",
      });
    }
    const user = await User.create({
      name: name.trim(),
      email: email.trim().toLowerCase(),
      phone: phone.trim(),
      password: await bcrypt.hash(temporaryPassword, 12),
      role: "deliveryAgent",
      mustChangePassword: true,
    });
    await createAuditLog({
      admin: req.user.id,
      action: "DELIVERY_AGENT_CREATED",
      targetType: "User",
      targetId: user._id,
      details: { userName: user.name },
      ipAddress: req.ip,
    });
    return res.status(201).json({
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        status: user.status,
        isVerified: user.isVerified,
        mustChangePassword: true,
      },
    });
  } catch (error) {
    if (error.code === 11000)
      return res.status(409).json({ message: "Email already registered." });
    console.error("Agent creation failed:", error.name);
    return res.status(500).json({
      message:
        "Unable to complete account creation. Refresh the user list before retrying.",
    });
  }
};
const resetAgentPassword = async (req, res) => {
  try {
    const { temporaryPassword } = req.body;
    if (!validPassword(temporaryPassword))
      return res.status(400).json({
        message:
          "Temporary password must have at least 12 characters (maximum 72 UTF-8 bytes).",
      });
    const user = await User.findOneAndUpdate(
      { _id: req.params.userId, role: "deliveryAgent" },
      {
        $set: {
          password: await bcrypt.hash(temporaryPassword, 12),
          mustChangePassword: true,
        },
        $inc: { sessionVersion: 1 },
      },
    );
    if (!user)
      return res.status(404).json({ message: "Delivery agent not found." });
    await createAuditLog({
      admin: req.user.id,
      action: "DELIVERY_AGENT_PASSWORD_RESET",
      targetType: "User",
      targetId: user._id,
      details: { userName: user.name },
      ipAddress: req.ip,
    });
    return res.json({ message: "Temporary password reset." });
  } catch (error) {
    console.error("Agent reset failed:", error.name);
    return res
      .status(500)
      .json({ message: "Unable to confirm password reset." });
  }
};
module.exports = {
  createDeliveryAgent,
  resetAgentPassword,
  getAllUsers,
  updateUserStatus,
  getAllOrders,
};
