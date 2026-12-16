/**
 * One-off repair for the employee ID unique index.
 *
 * Older employee records were stored with empId: "" which made the unique
 * index reject every employee added after the first one. This script removes
 * the empty values and rebuilds the index as sparse so blank IDs are allowed.
 *
 * Usage: node src/scripts/fixEmpIds.js
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import Emp from "../models/empSchema.js";
import { connectDB } from "../config/db.js";

dotenv.config();

const run = async () => {
    try {
        await connectDB();

        const cleaned = await Emp.updateMany(
            { $or: [{ empId: "" }, { empId: null }] },
            { $unset: { empId: "" } }
        );
        console.log(`Cleared blank empId on ${cleaned.modifiedCount} employee record(s).`);

        const existing = await Emp.collection.indexes().catch(() => []);
        const empIdIndex = existing.find((idx) => idx.key && idx.key.empId === 1);
        if (empIdIndex && empIdIndex.name) {
            await Emp.collection.dropIndex(empIdIndex.name);
            console.log(`Dropped old index ${empIdIndex.name}.`);
        }

        await Emp.syncIndexes();
        console.log("Employee indexes rebuilt (empId is now sparse + unique).");
        await mongoose.disconnect();
        process.exit(0);
    } catch (error) {
        console.error("fixEmpIds failed:", error.message);
        await mongoose.disconnect().catch(() => undefined);
        process.exit(1);
    }
};

run();
