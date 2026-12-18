import Bill from "../models/billSchema.js";
import ServiceReminder from "../models/serviceReminderSchema.js";

/**
 * Service key normalization:
 *  - lower-case + strip diacritics
 *  - punctuation (-, –, —, _, ., ,, /, &, (, ), ') becomes spaces
 *  - filler words (and, or, the, a, an, of, for, to, with, by, in, on) removed
 *  - repeated spaces collapsed and trimmed
 *
 * "Hair Cut- Men" / "Hair Cut for Men" / "Hair cut Men" -> "hair cut men"
 */
const IGNORED_SERVICE_WORDS = new Set([
    "and", "or", "the", "a", "an", "of", "for", "to", "with", "by", "in", "on"
]);

// eslint-disable-next-line no-misleading-character-class
const SERVICE_PUNCTUATION = /[\u2010-\u2015\u2018\u2019\u201c\u201d_.,\/&()'\-]/g;

export const normalizeServiceKey = (name) => {
    const tokens = String(name || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(SERVICE_PUNCTUATION, " ")
        .split(/\s+/)
        .filter(Boolean);

    if (tokens.length === 0) return "";
    const meaningful = tokens.filter((token) => !IGNORED_SERVICE_WORDS.has(token));
    // A name made only of filler words keeps its tokens (never collapses to "").
    return (meaningful.length > 0 ? meaningful : tokens).join(" ");
};

/** Same canonical key with all spaces removed: "hair cut men" -> "haircutmen". */
export const compactServiceKey = (name) => normalizeServiceKey(name).replace(/\s+/g, "");

const levenshtein = (a, b) => {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;

    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i += 1) {
        const current = [i];
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            current[j] = Math.min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + cost
            );
        }
        previous = current;
    }
    return previous[b.length];
};

/** 1 - editDistance / maxLength on normalized keys (0..1). */
export const serviceSimilarity = (a, b) => {
    const left = normalizeServiceKey(a);
    const right = normalizeServiceKey(b);
    if (!left || !right) return 0;
    if (left === right) return 1;
    const leftCompact = left.replace(/\s+/g, "");
    const rightCompact = right.replace(/\s+/g, "");
    if (leftCompact === rightCompact) return 1;
    const maxLength = Math.max(left.length, right.length);
    return Math.max(0, 1 - levenshtein(left, right) / maxLength);
};

/**
 * Similarity threshold from SERVICE_MATCH_THRESHOLD (accepts 0.9 or 90),
 * default 90%, clamped to 90%–95%.
 */
export const getServiceMatchThreshold = () => {
    const raw = Number(process.env.SERVICE_MATCH_THRESHOLD);
    let percent = Number.isFinite(raw) && raw > 0 ? (raw <= 1 ? raw * 100 : raw) : 90;
    percent = Math.min(95, Math.max(90, percent));
    return percent / 100;
};

const MIN_FUZZY_LENGTH = 6;

/** Every canonical/alias spelling of a reminder row (serviceKey + serviceName). */
const reminderKeys = (reminder) => {
    const names = [reminder?.serviceKey, reminder?.serviceName].filter(
        (value) => typeof value === "string" && value.trim()
    );
    return [...new Set(names.map((value) => normalizeServiceKey(value)).filter(Boolean))];
};

/**
 * Finds the best matching ServiceReminder for a service name/key:
 * 1. normalized key exact match
 * 2. compact (no-space) exact match
 * 3. fuzzy similarity >= threshold (guarded: min length 6, same first letter)
 *
 * Returns { reminder, similarity, matchType } or null.
 */
export function findBestServiceMatch(name, reminders = [], threshold = getServiceMatchThreshold()) {
    const key = normalizeServiceKey(name);
    if (!key || !Array.isArray(reminders) || reminders.length === 0) return null;

    const compact = key.replace(/\s+/g, "");

    const exact = reminders.find((reminder) =>
        [reminder?.serviceKey, reminder?.serviceName].some(
            (value) =>
                typeof value === "string" &&
                value.trim() &&
                normalizeServiceKey(value) === key
        )
    );
    if (exact) return { reminder: exact, similarity: 1, matchType: "exact" };

    const compactMatch = reminders.find((reminder) => {
        const keys = reminderKeys(reminder);
        return keys.some((otherKey) => otherKey.replace(/\s+/g, "") === compact);
    });
    if (compactMatch) return { reminder: compactMatch, similarity: 1, matchType: "compact" };

    if (compact.length < MIN_FUZZY_LENGTH) return null;

    let best = null;
    let bestScore = 0;
    for (const reminder of reminders) {
        for (const otherKey of reminderKeys(reminder)) {
            const otherCompact = otherKey.replace(/\s+/g, "");
            if (otherCompact.length < MIN_FUZZY_LENGTH) continue;
            if (key[0] !== otherKey[0]) continue;

            const score = serviceSimilarity(key, otherKey);
            if (score >= threshold && score > bestScore) {
                best = reminder;
                bestScore = score;
            }
        }
    }

    return best ? { reminder: best, similarity: bestScore, matchType: "fuzzy" } : null;
}

const CANCELLED = "cancelled";

/** Canonical key for a ServiceReminder row (name is the source of truth). */
export const reminderServiceKey = (reminder) =>
    normalizeServiceKey(reminder?.serviceName || reminder?.serviceKey);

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
 * latest bill date. Rows that normalize to the same key are merged.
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

/** Bill count + latest bill date for a single service name (fuzzy-aware). */
export async function getServiceBillStats(serviceName) {
    const services = await getBillServiceStats();
    const target = { serviceKey: normalizeServiceKey(serviceName), serviceName };
    if (!target.serviceKey) return { billCount: 0, lastBillDate: null };

    let billCount = 0;
    let lastBillDate = null;
    for (const service of services) {
        if (!findBestServiceMatch(service.serviceKey || service.serviceName, [target])) continue;
        billCount += service.billCount;
        if (service.lastBillDate && (!lastBillDate || service.lastBillDate > lastBillDate)) {
            lastBillDate = service.lastBillDate;
        }
    }
    return { billCount, lastBillDate };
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

    const reminders = await ServiceReminder.find().select(
        "_id serviceName serviceKey isActive autoInactive"
    );
    const operations = [];
    let reactivated = 0;

    for (const reminder of reminders) {
        const key = reminderServiceKey(reminder);
        let billCount = 0;
        let lastBillDate = null;
        if (key) {
            const target = { serviceKey: key, serviceName: reminder.serviceName };
            for (const service of services) {
                if (!findBestServiceMatch(service.serviceKey || service.serviceName, [target])) continue;
                billCount += service.billCount;
                if (service.lastBillDate && (!lastBillDate || service.lastBillDate > lastBillDate)) {
                    lastBillDate = service.lastBillDate;
                }
            }
        }

        const update = {
            billCount,
            lastBillDate,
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
