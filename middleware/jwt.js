const jwt = require("jsonwebtoken");
const User = require("../core/auth/authSchema");

const verifyToken = async (req, res, next) => {
  if (req.user) return next(); // already checked in app.js
  let decoded;
  try {
    const token = req.headers.authorization?.split(" ")[1];
    decoded = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ["HS256"],
    });
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }
  // Read the live account, so deactivation, role and password changes apply at once
  const user = await User.findById(decoded.userId).lean();
  if (
    user?.status !== "active" ||
    decoded.iat * 1000 < (user.passwordChangedAt ?? 0)
  )
    return res.status(401).json({ message: "Please log in again." });

  req.user = {
    userId: String(user._id),
    username: user.username,
    role: user.role,
    status: user.status,
  };
  next();
};

//function for generate JWT token
const generateToken = (userData) => {
  //generate new JWT token
  return jwt.sign(userData, process.env.JWT_SECRET, {
    expiresIn: "1d",
  });
};

module.exports = { verifyToken, generateToken };
