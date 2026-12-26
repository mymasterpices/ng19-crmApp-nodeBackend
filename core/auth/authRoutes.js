const express = require("express");
const router = express.Router();

const User = require("./authSchema"); // Adjust the path as needed
const authorizeRoles = require("../../middleware/checkRoles"); // Adjust the path as needed
// 1. Import necessary modules
const bcrypt = require("bcryptjs");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const { verifyToken, generateToken } = require("../../middleware/jwt");

// Only a superadmin can create or change admin / superadmin accounts
const ADMINS = ["admin", "superadmin"];
const protectAdmins = async (req, res, next) => {
  if (req.user.role === "superadmin") return next();
  const ids = [req.params.id, req.body?.id, req.body?.userid].filter(Boolean);
  const blocked =
    ADMINS.includes(req.body?.role) ||
    (await User.exists({ _id: { $in: ids }, role: { $in: ADMINS } }));
  if (blocked) return res.status(403).json({ message: "Superadmin only" });
  next();
};

// 10 wrong passwords per username and address, then wait 15 minutes
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) =>
    `${ipKeyGenerator(req.ip)}|${String(req.body?.username).toLowerCase()}`,
  message: { message: "Too many attempts. Try again in 15 minutes." },
});

//get all users
router.get("/users", verifyToken, async (req, res) => {
  try {
    // Destructure role and status from query params
    const { username, role, status } = req.query;
    let query = {};

    // 1. Username filter (Search "contains")
    if (username) {
      query.username = { $regex: username, $options: "i" };
    }

    // 2. Role filter (Exact match)
    if (role) {
      query.role = role;
    }

    // 3. Status filter (Exact match)
    if (status) {
      query.status = status;
    }

    // Search with dynamic query object
    const users = await User.find(query)
      .sort({ createdAt: -1 })
      .select("-password");

    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Register a new user
router.post(
  "/register",
  verifyToken,
  authorizeRoles("admin", "superadmin"),
  protectAdmins,
  async (req, res) => {
    try {
      const { username, password, role } = req.body;
      // console.log(req.body);
      // Check if user already exists
      const existingUser = await User.findOne({ username });
      if (existingUser) {
        return res.status(400).json({ message: "User already exists" });
      }
      // Hash password
      const hashedPassword = await bcrypt.hash(password, 10);
      // Create new user
      const newUser = new User({
        username,
        password: hashedPassword,
        role,
      });
      await newUser.save();
      res.status(201).json({ message: "User registered successfully" });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Server error" });
    }
  },
);

router.post("/login", loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;

    if (typeof username !== "string" || typeof password !== "string")
      return res.status(400).json({ message: "Invalid credentials" });
    // Check if user exists
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    // Check if user is active
    if (user.status !== "active") {
      return res.status(403).json({ message: "User account is inactive" });
    }

    // Check password
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    // Token payload
    const payload = {
      userId: user._id,
      username: user.username,
      role: user.role,
      status: user.status,
    };

    // Generate token
    const token = generateToken(payload);

    res.status(200).json({
      message: "Login successful",
      token,
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

router.delete(
  "/delete/:id",
  verifyToken,
  authorizeRoles("admin", "superadmin"),
  protectAdmins,
  async (req, res) => {
    try {
      const userId = req.params.id;
      const user = await User.findByIdAndDelete(userId);
      if (!user) return res.status(404).json({ error: "User not found" });
      res.status(200).json({ message: "User deleted successfully" });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Server error" });
    }
  },
);

router.put(
  "/update/:id",
  verifyToken,
  authorizeRoles("admin", "superadmin"),
  protectAdmins,
  async (req, res) => {
    try {
      const userId = req.params.id;
      const { username, password } = req.body;

      // Check if user exists
      const user = await User.findById(userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      // Update user details
      user.username = username;
      user.password = await bcrypt.hash(password, 10);
      await user.save();
      res.status(200).json({ message: "User updated successfully" });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Server error" });
    }
  },
);

router.get("/profile", verifyToken, async (req, res) => {
  try {
    const userId = req.user.userId;

    const user = await User.findById(userId).select("-password");
    if (!user) return res.status(404).json({ error: "User not found" });

    res.status(200).json(user);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

//update /change password
router.patch("/update-password", verifyToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { confirmNewPassword } = req.body;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    user.password = await bcrypt.hash(confirmNewPassword, 10);
    await user.save();
    res.status(200).json({ message: "Password updated successsssfully" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

//change user status by super admin or admin
router.patch(
  "/status",
  verifyToken,
  authorizeRoles("admin", "superadmin"),
  protectAdmins,
  async (req, res) => {
    try {
      const { status, id } = req.body;
      const user = await User.findById(id);
      if (!user) return res.status(404).json({ error: "User not found" });

      user.status = status;
      await user.save();
      res.status(200).json({ message: "User status updated successfully" });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

//change user password by
router.patch(
  "/password",
  verifyToken,
  authorizeRoles("admin", "superadmin"),
  protectAdmins,
  async (req, res) => {
    try {
      const { password, userid } = req.body;

      const user = await User.findById(userid);
      if (!user) return res.status(404).json({ error: "User not found" });

      user.password = await bcrypt.hash(password, 10);
      await user.save();
      res.status(200).json({ message: "Password updated successsssfully" });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

module.exports = router;
