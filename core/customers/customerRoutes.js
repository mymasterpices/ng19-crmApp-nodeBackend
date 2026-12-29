const express = require("express");
const router = express.Router();
const makeUpload = require("../../middleware/uploads");
const fs = require("fs");

const Customer = require("./customerSchema");
const Chat = require("../../core/chats/chatSchema");
const { verifyToken } = require("../../middleware/jwt");
const authorizeRoles = require("../../middleware/checkRoles");

const getTodayDateISO = require("../../utils/getTodayDate");

// Storage configuration for multer
const upload = makeUpload("uploads/");

//add new customer
router.post(
  "/save",
  upload.single("productImage"),
  verifyToken,
  async (req, res) => {
    try {
      const {
        name,
        mobile,
        productName,
        itemCategory,
        price,
        nextFollowUpDate,
        status,
        seriousness,
        conversation,
        swarnteras,
        salesperson,
        userId,
        newcustomer,
        visitedOn,
      } = req.body;
      const firstChatCo = req.body.conversation;

      if (!req.file) {
        return res.status(400).json({ message: "Please upload a image file" });
      }

      // Check if customer already exists by mobile
      const existingCustomer = await Customer.findOne({ mobile });
      if (existingCustomer) {
        return res
          .status(400)
          .json({ message: "Customer with this mobile number already exists" });
      }

      // Create and save new customer
      const newCustomer = new Customer({
        name,
        mobile,
        productName,
        itemCategory,
        price,
        nextFollowUpDate,
        status,
        seriousness,
        conversation,
        swarnteras,
        salesperson,
        userId,
        newcustomer,
        visitedOn,
        productImage: `uploads/${req.file.filename}`,
      });
      const savedCustomer = await newCustomer.save();
      if (savedCustomer) {
        const chat = new Chat({
          customerId: savedCustomer._id,
          messages: [
            {
              message: firstChatCo,
              timestamp: new Date(),
            },
          ],
        });

        await chat.save();
        console.log("Chat created:", chat);
      }

      res.status(201).json({
        message: "Customer added successfully",
        customer: newCustomer,
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Server error", error: error.message });
    }
  },
);

router.get("/get", verifyToken, async (req, res) => {
  try {
    const filters = req.query;
    let query = {};

    // List of keys that should NOT be treated as filters (pagination, etc.)
    const excludedFields = ["sort", "page", "limit"];

    Object.keys(filters).forEach((key) => {
      if (!excludedFields.includes(key) && filters[key]) {
        // 1. Date Range Handling (if keys are startDate/endDate)
        if (key === "startDate" || key === "endDate") {
          if (!query.createdAt) query.createdAt = {};
          if (key === "startDate")
            query.createdAt.$gte = new Date(
              new Date(filters[key]).setHours(0, 0, 0, 0),
            );
          if (key === "endDate")
            query.createdAt.$lte = new Date(
              new Date(filters[key]).setHours(23, 59, 59, 999),
            );
        }

        // 2. Boolean Handling (for newcustomer)
        else if (filters[key] === "true" || filters[key] === "false") {
          query[key] = filters[key] === "true";
        }

        // 3. String Regex Handling (for name, mobile, productName, etc.)
        else if (typeof filters[key] === "string" && filters[key].length > 0) {
          query[key] = { $regex: filters[key], $options: "i" };
        }

        // 4. Direct Match (for numbers or exact IDs)
        else {
          query[key] = filters[key];
        }
      }
    });

    const customers = await Customer.find(query).sort({ createdAt: -1 });
    res.status(200).json(customers);
  } catch (error) {
    console.error("Dynamic Filter Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

//delete a customer
router.delete(
  "/delete/:id",
  verifyToken,
  authorizeRoles("admin", "superadmin"),
  async (req, res) => {
    try {
      const { id } = req.params;

      // Check if customer exists
      const customer = await Customer.findById(id);
      if (!customer) {
        return res.status(404).json({ message: "Customer not found" });
      }

      // Delete customer
      const deletedCustomer = await Customer.findByIdAndDelete(id);
      if (deletedCustomer) {
        // Also delete associated chat
        await Chat.deleteOne({ customerId: id });
        //delete the image
        const imagePath = deletedCustomer.productImage;
        if (imagePath) {
          try {
            fs.unlinkSync(imagePath);
          } catch (err) {
            console.error(err);
          }
        }

        console.log("Chat deleted for customer:", id);
      }
      res.status(200).json({
        message: "Customer deleted successfully",
        customer,
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Server error" });
    }
  },
);

//update a customer
router.put(
  "/update/:id",
  upload.single("productImage"),
  verifyToken,
  async (req, res) => {
    try {
      const { id } = req.params;

      // Check if file is uploaded
      const { productImage, ...changes } = req.body; // never accept a file path from the browser
      if (req.file) changes.productImage = `uploads/${req.file.filename}`;

      // Check if customer exists
      const customer = await Customer.findById(id);
      if (!customer) {
        return res.status(404).json({ message: "Customer not found" });
      }

      // Update customer
      const updatedCustomer = await Customer.findByIdAndUpdate(
        id,
        { $set: changes },
        {
          new: true,
        },
      );
      if (!updatedCustomer) {
        return res.status(400).json({ message: "Failed to update customer" });
      }

      res.status(200).json({
        message: "Customer updated successfully",
        customer: updatedCustomer,
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Server error" });
    }
  },
);

//get customer by name
router.get("/search/:name", verifyToken, async (req, res) => {
  try {
    const { name } = req.params;

    // Find customer by name
    const customers = await Customer.find({ name: new RegExp(name, "i") });
    if (!customers || customers.length === 0) {
      return res
        .status(404)
        .json({ message: "No customers found with that name" });
    }

    res.status(200).json(customers);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// View a customers
router.get("/view/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    console.log(id);

    // return;

    const customer = await Customer.findById(id);
    if (!customer) {
      return res.status(404).json({ message: "Customer not found" });
    }

    res.status(200).json(customer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// GET route to fetch customers with today's follow-up date and cold status
router.get("/followup/today", async (req, res) => {
  try {
    // Calculate IST midnight
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000; // IST is UTC+5:30
    const utcMidnight = new Date(now.getTime() + istOffset);
    utcMidnight.setHours(0, 0, 0, 0);

    const startOfTodayIst = new Date(utcMidnight.getTime() - istOffset);
    const startOfTomorrowIst = new Date(
      startOfTodayIst.getTime() + 24 * 60 * 60 * 1000,
    );

    const { salesperson } = req.query;

    const filter = {
      status: { $in: ["Inquiry", "Conversation", "Negotiation"] },
      nextFollowUpDate: {
        $gte: startOfTodayIst,
        $lt: startOfTomorrowIst,
      },
    };

    if (salesperson) {
      filter.salesperson = salesperson;
    }

    const customers = await Customer.find(filter);

    res.status(200).json(customers);
  } catch (error) {
    console.error("Error fetching today follow-up customers:", error);
    res.status(500).json({ message: "Server error" });
  }
});

//
// GET route to fetch customers with missed follow-up dates
router.get("/followup/missed", async (req, res) => {
  try {
    // Calculate IST midnight for today
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000; // IST is UTC+5:30
    const utcMidnight = new Date(now.getTime() + istOffset);
    utcMidnight.setHours(0, 0, 0, 0);
    const startOfTodayIst = new Date(utcMidnight.getTime() - istOffset);

    const { salesperson } = req.query;

    const filter = {
      status: { $in: ["Inquiry", "Conversation", "Negotiation"] },
      nextFollowUpDate: { $lt: startOfTodayIst },
    };

    if (salesperson) {
      filter.salesperson = salesperson;
    }

    const customers = await Customer.find(filter);

    res.status(200).json(customers);
  } catch (error) {
    console.error("Error fetching missed follow-up customers:", error);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;
