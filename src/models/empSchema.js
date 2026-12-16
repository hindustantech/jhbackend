import mongoose from "mongoose";

const empSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  phone: { type: String, required: true, trim: true },
  role: { type: String, trim: true, default: "" },
  specialization: { type: String, trim: true, default: "" },
  // Sparse unique: employees without an ID no longer collide with each other.
  empId: { type: String, trim: true, unique: true, sparse: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  joinDate: { type: Date },
  createdAt: { type: Date, default: Date.now }
});

export default mongoose.model("Emp", empSchema);
