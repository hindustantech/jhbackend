import ServiceReminder from "../models/serviceReminderSchema.js";
import { normalizeServiceKey, findBestServiceMatch } from "./reminderService.js";
import { parseCSV, parseExcel, normalizeHeader } from "./bulkImportService.js";
import { logger } from "../config/logger.js";

const DEFAULT_DAYS = 30;
const MAX_DAYS = 3650;

const HEADER_ALIASES = {
    name: ["name", "service name", "servicename", "service", "services", "service type", "servicetype"],
    days: [
        "days",
        "day",
        "reminder days",
        "reminderdays",
        "remind days",
        "remind after",
        "remind after days",
        "reminder after",
        "reminder after days",
        "reminder in days",
        "interval days",
        "interval"
    ]
};

const ALIAS_LOOKUP = (() => {
    const lookup = new Map();
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
        for (const alias of aliases) lookup.set(alias, field);
    }
    return lookup;
})();

/** Maps arbitrary spreadsheet headers onto { name, days }. */
export function normalizeReminderRecord(record) {
    const mapped = {};
    for (const [key, value] of Object.entries(record || {})) {
        const field = ALIAS_LOOKUP.get(normalizeHeader(key));
        if (!field) continue;
        if (mapped[field] === undefined || mapped[field] === "") mapped[field] = value;
    }
    return mapped;
}

/**
 * Days may be blank (optional), or values like 30 / "30" / "30 days".
 * Returns { days, error }: days is null when blank.
 */
export function parseReminderDays(value) {
    if (value === null || value === undefined) return { days: null, error: null };
    const text = String(value).trim();
    if (!text) return { days: null, error: null };

    const match = text.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
    if (!match) return { days: null, error: `Invalid days value "${text}"` };

    const number = Number(match[0]);
    if (!Number.isFinite(number) || number < 1 || number > MAX_DAYS) {
        return { days: null, error: `Days must be between 1 and ${MAX_DAYS}` };
    }
    return { days: Math.round(number), error: null };
}

export function parseReminderFile(buffer, extension) {
    const ext = String(extension || "").toLowerCase();
    if (ext === "csv") return parseCSV(buffer);
    if (ext === "xlsx" || ext === "xls") return parseExcel(buffer);
    return null;
}

function validateRow(rawRecord, index) {
    const record = normalizeReminderRecord(rawRecord);
    const errors = [];

    const name = String(record.name ?? "").trim();
    if (!name) errors.push("Missing service name");

    const { days, error: daysError } = parseReminderDays(record.days);
    if (daysError) errors.push(daysError);

    return {
        row: index + 1,
        raw: rawRecord,
        errors,
        serviceName: name,
        serviceKey: normalizeServiceKey(name),
        days
    };
}

/**
 * Bulk import reminder settings (Name, Days).
 *
 * - New name                 -> created (blank Days = 30)
 * - Existing name + Days     -> days updated (never a duplicate)
 * - Existing name + blank    -> left untouched, counted as skipped
 * - Duplicate names in file  -> first row wins, later rows skipped
 *   (case, punctuation, spacing, filler words and fuzzy 90%+ variants count)
 * - New rows are always active (isActive = true); bills are not checked for it.
 */
export async function processReminderImport(records) {
    if (!Array.isArray(records) || records.length === 0) {
        return { totalRecords: 0, imported: 0, updated: 0, failed: 0, skipped: 0, duplicates: [], errors: [] };
    }

    const evaluated = records.map((record, index) => validateRow(record, index));
    const errors = [];
    let failed = 0;

    const validRows = [];
    for (const row of evaluated) {
        if (row.errors.length > 0) {
            failed += 1;
            errors.push({ row: row.row, data: row.raw, errors: row.errors });
            continue;
        }
        validRows.push(row);
    }

    let updated = 0;
    const skippedNames = [];
    const newRows = [];
    const acceptedRows = [];
    const updateOps = [];

    if (validRows.length > 0) {
        const existingReminders = await ServiceReminder.find()
            .select("_id serviceKey serviceName reminderDays")
            .lean();

        // First occurrence in the file wins, including fuzzy equivalents
        // (e.g. "Haircut Men" vs "Hair Cut Men").
        const seenExistingIds = new Set();

        for (const row of validRows) {
            if (findBestServiceMatch(row.serviceName, acceptedRows)) {
                skippedNames.push(row.serviceName);
                continue;
            }

            const match = findBestServiceMatch(row.serviceName, existingReminders);
            if (match) {
                const current = match.reminder;
                const currentId = String(current._id);
                if (seenExistingIds.has(currentId)) {
                    skippedNames.push(row.serviceName);
                    continue;
                }
                seenExistingIds.add(currentId);

                if (row.days !== null && row.days !== current.reminderDays) {
                    updateOps.push({
                        updateOne: {
                            filter: { _id: current._id },
                            update: { $set: { reminderDays: row.days } }
                        }
                    });
                    updated += 1;
                } else {
                    skippedNames.push(row.serviceName);
                }
                continue;
            }

            acceptedRows.push({
                serviceKey: row.serviceKey,
                serviceName: row.serviceName
            });
            newRows.push({ ...row, days: row.days ?? DEFAULT_DAYS });
        }

        if (updateOps.length > 0) {
            await ServiceReminder.bulkWrite(updateOps, { ordered: false });
        }
    }

    let imported = 0;
    if (newRows.length > 0) {
        // All reminders are active by default — isActive is never derived from bills.
        const docs = newRows.map((row) => ({
            serviceName: row.serviceName,
            serviceKey: row.serviceKey,
            reminderDays: row.days,
            isActive: true,
            autoInactive: false,
            billCount: 0,
            lastBillDate: null
        }));

        try {
            const inserted = await ServiceReminder.insertMany(docs, { ordered: false });
            imported = inserted.length;
        } catch (error) {
            if (Array.isArray(error.insertedDocs)) {
                imported = error.insertedDocs.length;
            }
            const writeErrors = Array.isArray(error.writeErrors) ? error.writeErrors : [];
            for (const writeError of writeErrors) {
                const index = writeError.index ?? 0;
                failed += 1;
                errors.push({
                    row: newRows[index]?.row ?? index + 1,
                    data: newRows[index] ? { Name: newRows[index].serviceName, Days: newRows[index].days } : null,
                    errors: [writeError.errmsg || "Insert failed"]
                });
            }
            if (writeErrors.length === 0) {
                logger.error("Reminder bulk insert error:", error.message);
                throw error;
            }
        }
    }

    return {
        totalRecords: records.length,
        imported,
        updated,
        failed,
        skipped: skippedNames.length,
        duplicates: [...new Set(skippedNames)],
        errors
    };
}
