import Bill from "../models/billSchema.js";
import ServiceReminder from "../models/serviceReminderSchema.js";
import { logger } from "../config/logger.js";

/** "  Hair  Cut " -> "hair cut" */
export const normalizeServiceKey = (name) =>
    String(name || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");

const CANCELLED = "cancelled";

/**
 * Distinct service names from the bills collection, with bill counts and the
 * latest bill date. Rows that only differ by casing / extra spaces are merged.
 */
export async function getBillServiceStats() {
    const groups = await Bill.aggregate([
        { $match: { status: { $ne: CANCELLED } } },
        {
            $group: {
                _id: { $toLower: { $trim: { input: "$serviceName" } } },
                serviceName: { $last: "$serviceName" },
                billCount: { $sum: 1 },
                lastBillDate: { $max: "$billDate" }
            }
        }
    ]);

    const merged = new Map();
    for (const group of groups) {
        const key = normalizeServiceKey(group.serviceName);
        if (!key) continue;
        const current = merged.get(key);
        if (current) {
            current.billCount += group.billCount;
            if (group.lastBillDate > current.lastBillDate) current.lastBillDate = group.lastBillDate;
            current.serviceName = group.serviceName;
        } else {
            merged.set(key, {
                serviceKey: key,
                serviceName: String(group.serviceName).trim(),
                billCount: group.billCount,
                lastBillDate: group.lastBillDate
            });
        }
    }

    return [...merged.values()].sort((a, b) =>
        a.serviceName.localeCompare(b.serviceName, "en", { sensitivity: "base" })
    );
}

/**
 * Pull the distinct service names out of the bills collection and make sure
 * every one of them has a reminder configuration row.
 *
 * - New service   -> created with the default 30 days and isActive: true
 * - Known service -> billCount / lastBillDate refreshed, isActive: true
 * - Service with no (non-cancelled) bills -> isActive: false. The row is kept
 *   so a configured reminderDays value is not lost if the service comes back.
 */
export async function syncRemindersFromBills() {
    const services = await getBillServiceStats();
    const keys = services.map((service) => service.serviceKey);

    // Reactivate only the rows that were deactivated automatically.
    if (keys.length > 0) {
        await ServiceReminder.updateMany(
            { serviceKey: { $in: keys }, autoInactive: true },
            { $set: { isActive: true, autoInactive: false } }
        );
    }

    if (services.length > 0) {
        const operations = services.map((service) => ({
            updateOne: {
                filter: { serviceKey: service.serviceKey },
                update: {
                    $set: {
                        serviceName: service.serviceName,
                        billCount: service.billCount,
                        lastBillDate: service.lastBillDate
                    },
                    $setOnInsert: { reminderDays: 30, isActive: true, autoInactive: false }
                },
                upsert: true
            }
        }));

        try {
            await ServiceReminder.bulkWrite(operations, { ordered: false });
        } catch (error) {
            // A concurrent import can race on the unique index; the next sync fixes it.
            if (error.code !== 11000) {
                logger.error("syncRemindersFromBills bulkWrite error:", error);
                throw error;
            }
        }
    }

    const deactivated = await ServiceReminder.updateMany(
        { serviceKey: { $nin: keys }, isActive: true },
        { $set: { isActive: false, autoInactive: true, billCount: 0 } }
    );

    const total = await ServiceReminder.countDocuments();
    return {
        total,
        active: keys.length,
        deactivated: deactivated.modifiedCount || 0
    };
}

/** Bill count + latest bill date for a single service name. */
export async function getServiceBillStats(serviceName) {
    const key = normalizeServiceKey(serviceName);
    const services = await getBillServiceStats();
    const match = services.find((service) => service.serviceKey === key);
    return {
        billCount: match?.billCount || 0,
        lastBillDate: match?.lastBillDate || null
    };
}
