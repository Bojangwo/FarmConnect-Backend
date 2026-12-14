const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const validPassword = require("../utils/passwordPolicy");

const registerUser = async (req, res) => {
  try {
    const { name, email, phone, password, role, location } = req.body;

    // Check required fields
    if (
      !name ||
      !email ||
      !phone ||
      !password ||
      !location ||
      !location.city ||
      !location.region ||
      !location.coordinates
    ) {
      return res.status(400).json({
        message: "Please provide all required fields",
      });
    }

    // Only farmer and buyer can register themselves
    const allowedRoles = ["farmer", "buyer"];

    const userRole = role || "buyer";

    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        message:
          "You cannot register with this role. Admin and delivery agent accounts are created separately.",
      });
    }

    // Check if email already exists
    const existingUser = await User.findOne({
      email: email.toLowerCase(),
    });

    if (existingUser) {
      return res.status(400).json({
        message: "A user with this email already exists",
      });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await User.create({
      name,
      email: email.toLowerCase(),
      phone,
      password: hashedPassword,
      role: userRole,

      location: {
        type: "Point",
        coordinates: location.coordinates,
        address: location.address || "",
        city: location.city,
        region: location.region,
      },
    });

    res.status(201).json({
      message: "User registered successfully",
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        location: user.location,
        mustChangePassword: Boolean(user.mustChangePassword),
      },
    });
  } catch (error) {
    console.error("Registration error:", error.message);

    res.status(500).json({
      message: "Server error",
    });
  }
};

const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;

    // Check required fields
    if (!email || !password) {
      return res.status(400).json({
        message: "Please provide email and password",
      });
    }

    // Find user by email
    const user = await User.findOne({
      email: String(email).trim().toLowerCase(),
    });

    if (!user) {
      return res.status(401).json({
        message: "Invalid email or password",
      });
    }

    // Check whether the account is active
    if (user.status !== "active") {
      return res.status(403).json({
        message:
          "Your account is inactive or suspended. Please contact the administrator.",
      });
    }

    // Compare password with hashed password
    const isPasswordCorrect = await bcrypt.compare(password, user.password);

    if (!isPasswordCorrect) {
      return res.status(401).json({
        message: "Invalid email or password",
      });
    }

    // Create JWT token
    const token = jwt.sign(
      {
        id: user._id,
        role: user.role,
        sessionVersion: user.sessionVersion || 0,
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "1d",
      },
    );

    // Send response
    res.status(200).json({
      message: "Login successful",
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        location: user.location,
        mustChangePassword: Boolean(user.mustChangePassword),
      },
    });
  } catch (error) {
    console.error("Login error:", error.message);

    res.status(500).json({
      message: "Server error",
    });
  }
};

const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (typeof currentPassword !== "string" || !validPassword(newPassword)) {
      return res.status(400).json({
        message:
          "Enter your current password and a new password of at least 12 characters (maximum 72 UTF-8 bytes).",
      });
    }
    const user = await User.findById(req.user.id);
    if (!user || !(await bcrypt.compare(currentPassword, user.password))) {
      return res
        .status(400)
        .json({ message: "Current password is incorrect." });
    }
    if (await bcrypt.compare(newPassword, user.password)) {
      return res.status(400).json({ message: "Choose a different password." });
    }
    const password = await bcrypt.hash(newPassword, 12);
    const result = await User.updateOne(
      { _id: user._id, password: user.password, status: "active" },
      {
        $set: { password, mustChangePassword: false },
        $inc: { sessionVersion: 1 },
      },
    );
    if (!result.modifiedCount)
      return res
        .status(409)
        .json({ message: "Account changed. Please sign in again." });
    return res.json({ message: "Password changed. Please sign in again." });
  } catch (error) {
    console.error("Password change failed:", error.name);
    return res.status(500).json({ message: "Unable to change password." });
  }
};

module.exports = {
  changePassword,
  registerUser,
  loginUser,
};
