/**
 * Backfill bills.serviceKey = normalized serviceName (lower-case, collapsed
 * spaces) so bills match ServiceReminder rows even when casing / spacing
 * differs. Safe to run multiple times.
 *
 * Usage: node src/scripts/backfillBillServiceKeys.js
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import Bill from "../models/billSchema.js";
import { connectDB } from "../config/db.js";
import { normalizeServiceKey } from "../services/reminderService.js";

dotenv.config();

const BATCH_SIZE = 500;

const run = async () => {
    try {
        await connectDB();

        const total = await Bill.countDocuments();
        let scanned = 0;
        let updated = 0;
        let operations = [];

        const flush = async () => {
            if (operations.length === 0) return;
            const result = await Bill.bulkWrite(operations, { ordered: false });
            updated += result.modifiedCount || 0;
            operations = [];
        };

        const cursor = Bill.find().select("_id serviceName serviceKey").lean().cursor();
        for await (const bill of cursor) {
            scanned += 1;
            const serviceKey = normalizeServiceKey(bill.serviceName);
            if (bill.serviceKey !== serviceKey) {
                operations.push({
                    updateOne: {
                        filter: { _id: bill._id },
                        update: { $set: { serviceKey } }
                    }
                });
            }
            if (operations.length >= BATCH_SIZE) {
                await flush();
                console.log(`Processed ${scanned}/${total}...`);
            }
        }
        await flush();

        console.log(`Bills total: ${total}`);
        console.log(`Bills scanned: ${scanned}`);
        console.log(`serviceKey updated: ${updated}`);

        await mongoose.disconnect();
        process.exit(0);
    } catch (error) {
        console.error("backfillBillServiceKeys failed:", error.message);
        await mongoose.disconnect().catch(() => undefined);
        process.exit(1);
    }
};

run();
