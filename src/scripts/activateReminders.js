/**
 * One-off repair: set every ServiceReminder row to active.
 *
 * Reminder active status no longer depends on bills, so rows that were
 * auto-deactivated earlier are switched back on and the legacy autoInactive
 * flag is cleared. billCount / lastBillDate are left as they are (refreshed
 * on the next reminders page load).
 *
 * Usage: node src/scripts/activateReminders.js
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import ServiceReminder from "../models/serviceReminderSchema.js";
import { connectDB } from "../config/db.js";

dotenv.config();

const run = async () => {
    try {
        await connectDB();

        const total = await ServiceReminder.countDocuments();
        const inactiveBefore = await ServiceReminder.countDocuments({ isActive: false });

        const result = await ServiceReminder.updateMany(
            {},
            { $set: { isActive: true, autoInactive: false } }
        );

        console.log(`Reminders total: ${total}`);
        console.log(`Inactive before: ${inactiveBefore}`);
        console.log(`Rows updated: ${result.modifiedCount}`);
        console.log(`Active after: ${await ServiceReminder.countDocuments({ isActive: true })}`);

        await mongoose.disconnect();
        process.exit(0);
    } catch (error) {
        console.error("activateReminders failed:", error.message);
        await mongoose.disconnect().catch(() => undefined);
        process.exit(1);
    }
};

run();
