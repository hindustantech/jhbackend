/**
 * Recompute ServiceReminder.serviceKey with the current canonical normalization
 * (punctuation -> spaces, filler words removed, repeated spaces collapsed).
 *
 * If several reminder rows now map to the same canonical key, they are merged
 * into one:
 *   - keep the most recently updated row
 *   - keep its reminderDays / serviceName
 *   - active if any merged row was active
 *   - combine unique non-empty notes
 *
 * Safe to run multiple times. Supports --dry-run.
 *
 * Usage: node src/scripts/rekeyReminders.js [--dry-run]
 *        npm run reminders:rekey
 */
import mongoose from "mongoose";
import ServiceReminder from "../models/serviceReminderSchema.js";
import { connectDB } from "../config/db.js";
import { reminderServiceKey } from "../services/reminderService.js";

const timeOf = (value) => {
    const time = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(time) ? time : 0;
};

export async function rekeyReminders({ dryRun = false } = {}) {
    const reminders = await ServiceReminder.find().lean();
    const groups = new Map();

    for (const reminder of reminders) {
        const key = reminderServiceKey(reminder);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(reminder);
    }

    const plan = [];
    let rekeyed = 0;
    let duplicateRows = 0;
    let mergedGroups = 0;

    for (const [newKey, rows] of groups.entries()) {
        const sorted = [...rows].sort(
            (a, b) =>
                timeOf(b.updatedAt) - timeOf(a.updatedAt) ||
                timeOf(b.createdAt) - timeOf(a.createdAt) ||
                String(b._id).localeCompare(String(a._id))
        );
        const survivor = sorted[0];
        const duplicates = sorted.slice(1);
        const needsRekey = rows.some((row) => row.serviceKey !== newKey);
        const needsMerge = duplicates.length > 0;

        if (!needsRekey && !needsMerge) continue;

        const notes = [...new Set(rows.map((row) => String(row.notes || "").trim()).filter(Boolean))];
        const isActive = rows.some((row) => row.isActive !== false);
        const billCount = rows.reduce((sum, row) => sum + (Number(row.billCount) || 0), 0);
        const lastBillDate = rows.reduce((latest, row) => {
            if (!row.lastBillDate) return latest;
            if (!latest || new Date(row.lastBillDate) > new Date(latest)) return row.lastBillDate;
            return latest;
        }, null);

        plan.push({
            survivorId: survivor._id,
            duplicateIds: duplicates.map((row) => row._id),
            update: {
                serviceName: survivor.serviceName,
                serviceKey: newKey,
                reminderDays: survivor.reminderDays,
                isActive,
                autoInactive: false,
                notes: notes.join(" | "),
                billCount,
                lastBillDate
            }
        });

        if (needsRekey) rekeyed += rows.length;
        if (needsMerge) {
            mergedGroups += 1;
            duplicateRows += duplicates.length;
        }
    }

    const summary = {
        scanned: reminders.length,
        affectedGroups: plan.length,
        rekeyedRows: rekeyed,
        mergedGroups,
        removedDuplicates: duplicateRows
    };

    if (dryRun || plan.length === 0) return summary;

    // Two-phase rekey: move affected rows to unique temp keys first so changing
    // keys can never collide with the unique serviceKey index.
    const tempOps = [];
    for (const entry of plan) {
        const ids = [entry.survivorId, ...entry.duplicateIds];
        for (const id of ids) {
            tempOps.push({
                updateOne: {
                    filter: { _id: id },
                    update: { $set: { serviceKey: `__rekey__${id}` } }
                }
            });
        }
    }
    await ServiceReminder.bulkWrite(tempOps, { ordered: false });

    const duplicateIds = plan.flatMap((entry) => entry.duplicateIds);
    if (duplicateIds.length > 0) {
        await ServiceReminder.deleteMany({ _id: { $in: duplicateIds } });
    }

    const finalOps = plan.map((entry) => ({
        updateOne: {
            filter: { _id: entry.survivorId },
            update: { $set: entry.update }
        }
    }));
    if (finalOps.length > 0) {
        await ServiceReminder.bulkWrite(finalOps, { ordered: false });
    }

    return summary;
}

const isDirectRun = () => {
    const entry = process.argv[1] || "";
    return entry.replace(/\\/g, "/").endsWith("/rekeyReminders.js") ||
        entry.replace(/\\/g, "/").endsWith("rekeyReminders.js");
};

const run = async () => {
    try {
        await connectDB();
        const dryRun = process.argv.includes("--dry-run");
        const summary = await rekeyReminders({ dryRun });
        console.log(JSON.stringify({ dryRun, ...summary }, null, 2));
        await mongoose.disconnect();
        process.exit(0);
    } catch (error) {
        console.error("rekeyReminders failed:", error.message);
        await mongoose.disconnect().catch(() => undefined);
        process.exit(1);
    }
};

if (isDirectRun()) run();
