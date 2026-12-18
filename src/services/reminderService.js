import Bill from "../models/billSchema.js";
import ServiceReminder from "../models/serviceReminderSchema.js";

/** "  Hair  Cut " -> "hair cut" */
export const normalizeServiceKey = (name) =>
    String(name || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");

const CANCELLED = "cancelled";

/** Mongo expression: lower-case, trim and collapse repeated inner spaces. */
const collapseSpaceExpr = (input) => ({
    $replaceAll: {
        input: {
            $replaceAll: {
                input: { $replaceAll: { input, find: "  ", replacement: " " } },
                find: "  ",
                replacement: " "
            }
        },
        find: "  ",
        replacement: " "
    }
});

/** Normalized service key computed from a string field (e.g. "$serviceName"). */
export const serviceKeyExpr = (field = "$serviceName") => ({
    $toLower: { $trim: { input: collapseSpaceExpr(field) } }
});

/** Bill's stored serviceKey when present, otherwise derived from serviceName. */
export const billServiceKeyExpr = () => ({
    $let: {
        vars: { stored: { $ifNull: ["$serviceKey", ""] } },
        in: {
            $cond: [
                { $gt: [{ $strLenCP: "$$stored" }, 0] },
                "$$stored",
                serviceKeyExpr("$serviceName")
            ]
        }
    }
});

/**
 * Distinct service names from the bills collection, with bill counts and the
 * latest bill date. Rows that only differ by casing / extra spaces are merged.
 */
export async function getBillServiceStats() {
    const groups = await Bill.aggregate([
        { $match: { status: { $ne: CANCELLED } } },
        {
            $group: {
                _id: billServiceKeyExpr(),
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
 * Never creates a reminder.
 *
 * isActive is NOT driven by bills: every reminder stays active by default.
 * Legacy rows that were auto-deactivated by the old sync are switched back on;
 * a manual pause (autoInactive = false) is left untouched.
 */
export async function refreshReminderStats() {
    const services = await getBillServiceStats();
    const statsByKey = new Map(services.map((service) => [service.serviceKey, service]));

    const reminders = await ServiceReminder.find().select(
        "_id serviceKey isActive autoInactive"
    );
    const operations = [];
    let reactivated = 0;

    for (const reminder of reminders) {
        const stats = statsByKey.get(reminder.serviceKey);
        const update = {
            billCount: stats ? stats.billCount : 0,
            lastBillDate: stats ? stats.lastBillDate : null,
            autoInactive: false
        };

        if (reminder.autoInactive) {
            update.isActive = true;
            reactivated += 1;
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

    return { total, active, inactive, deactivated: 0, reactivated };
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
