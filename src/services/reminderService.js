import Bill from "../models/billSchema.js";
import ServiceReminder from "../models/serviceReminderSchema.js";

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
 * Refresh bill counts / dates on reminder rows that ALREADY EXIST.
 * Never creates a reminder: rows only come from the bulk upload or manual add.
 *
 * - Existing row with bills data   -> billCount / lastBillDate updated;
 *                                     auto-deactivated rows are re-activated
 * - Existing row with no bills data -> auto-deactivated (manual pauses are kept)
 */
export async function refreshReminderStats() {
    const services = await getBillServiceStats();
    const statsByKey = new Map(services.map((service) => [service.serviceKey, service]));

    const reminders = await ServiceReminder.find().select(
        "_id serviceKey lastBillDate isActive autoInactive"
    );
    const operations = [];
    let deactivated = 0;

    for (const reminder of reminders) {
        const stats = statsByKey.get(reminder.serviceKey);
        const update = { billCount: stats ? stats.billCount : 0 };

        if (stats) {
            update.lastBillDate = stats.lastBillDate;
            if (reminder.autoInactive) {
                update.isActive = true;
                update.autoInactive = false;
            }
        } else {
            update.lastBillDate = reminder.lastBillDate || null;
            if (reminder.isActive) {
                update.isActive = false;
                update.autoInactive = true;
                deactivated += 1;
            }
        }

        operations.push({
            updateOne: { filter: { _id: reminder._id }, update: { $set: update } }
        });
    }

    if (operations.length > 0) {
        await ServiceReminder.bulkWrite(operations, { ordered: false });
    }

    const [total, active, inactive] = await Promise.all([
        ServiceReminder.countDocuments(),
        ServiceReminder.countDocuments({ isActive: true }),
        ServiceReminder.countDocuments({ isActive: false })
    ]);

    return { total, active, inactive, deactivated };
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
