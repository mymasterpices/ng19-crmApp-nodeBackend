const moongoose = require("mongoose");

const userSchema = new moongoose.Schema(
  {
    username: {
      type: String,
      required: true,
      unique: true,
    },
    password: {
      type: String,
      required: true,
    },
    passwordChangedAt: Date,
    status: {
      type: String,
      enum: ["active", "inactive"],
      default: "active",
    },
    role: {
      type: String,
      enum: ["superadmin", "admin", "user", "karigar", "viewer", "customer"],
      default: "user",
    },
  },
  { timestamps: true },
);

// Log out old sessions whenever a password changes
userSchema.pre("save", function () {
  if (this.isModified("password") && !this.isNew)
    this.passwordChangedAt = Math.floor(Date.now() / 1000) * 1000;
});

module.exports = moongoose.model("User", userSchema);
