import ServiceReminder from "../models/serviceReminderSchema.js";
import {
    normalizeServiceKey,
    refreshReminderStats,
    getServiceBillStats,
    findBestServiceMatch,
    serviceSimilarity,
    getServiceMatchThreshold
} from "../services/reminderService.js";
import { parseReminderFile, processReminderImport } from "../services/reminderImportService.js";
import { uploadSpreadsheet } from "../middleware/spreadsheetUpload.js";
import { logger } from "../config/logger.js";

const parseDays = (value) => {
    const days = Number(value);
    if (!Number.isFinite(days) || days < 1 || days > 3650) return null;
    return Math.round(days);
};

export const listReminders = async (req, res, next) => {
    try {
        // Refresh bill counts on existing rows only — never creates reminders.
        if (req.query.sync !== "false") {
            await refreshReminderStats();
        }

        const filter = {};
        if (req.query.isActive === "true" || req.query.isActive === "false") {
            filter.isActive = req.query.isActive === "true";
        }

        const [all, active, inactive, totalReminders] = await Promise.all([
            ServiceReminder.find(filter).sort({ serviceName: 1 }).lean(),
            ServiceReminder.countDocuments({ isActive: true }),
            ServiceReminder.countDocuments({ isActive: false }),
            ServiceReminder.countDocuments()
        ]);

        const rawQuery = String(req.query.q || "").trim();
        const data = rawQuery
            ? all
                .map((reminder) => ({ reminder, score: searchScore(rawQuery, reminder) }))
                .filter((entry) => entry.score > 0)
                .sort(
                    (a, b) =>
                        b.score - a.score ||
                        a.reminder.serviceName.localeCompare(b.reminder.serviceName, "en", { sensitivity: "base" })
                )
                .map((entry) => entry.reminder)
            : all;

        res.json({ ok: true, data, total: data.length, summary: { total: totalReminders, active, inactive } });
    } catch (error) {
        next(error);
    }
};

const searchScore = (rawQuery, reminder) => {
    const query = normalizeServiceKey(rawQuery);
    if (!query) return 1;
    const queryCompact = query.replace(/\s+/g, "");
    const values = [reminder.serviceName, reminder.serviceKey]
        .map((value) => normalizeServiceKey(value))
        .filter(Boolean);

    if (values.some((value) => value === query || value.replace(/\s+/g, "") === queryCompact)) {
        return 1;
    }
    if (
        values.some(
            (value) =>
                value.includes(query) ||
                value.replace(/\s+/g, "").includes(queryCompact)
        )
    ) {
        return 0.95;
    }
    if (queryCompact.length < 6) return 0;

    const threshold = getServiceMatchThreshold();
    const best = Math.max(
        ...values.map((value) =>
            value[0] === query[0] ? serviceSimilarity(query, value) : 0
        )
    );
    return best >= threshold ? best : 0;
};

/** Lightweight list of active reminders for Bills / Due Customers filters. */
export const getActiveReminderOptions = async (req, res, next) => {
    try {
        const reminders = await ServiceReminder.find({ isActive: true })
            .select("serviceKey serviceName reminderDays")
            .sort({ serviceName: 1 })
            .lean();

        // Deduplicate by canonical key defensively (rekey script merges legacy duplicates).
        const byKey = new Map();
        for (const reminder of reminders) {
            const key = normalizeServiceKey(reminder.serviceName || reminder.serviceKey);
            if (!key || byKey.has(key)) continue;
            byKey.set(key, { ...reminder, serviceKey: key });
        }

        let data = [...byKey.values()];
        const rawQuery = String(req.query.q || "").trim();
        if (rawQuery) {
            data = data
                .map((reminder) => ({ reminder, score: searchScore(rawQuery, reminder) }))
                .filter((entry) => entry.score > 0)
                .sort((a, b) => b.score - a.score || a.reminder.serviceName.localeCompare(b.reminder.serviceName))
                .map((entry) => entry.reminder);
        }

        res.json({ ok: true, data });
    } catch (error) {
        next(error);
    }
};

export const createReminder = async (req, res, next) => {
    try {
        const serviceName = String(req.body.serviceName || "").trim();
        if (!serviceName) {
            return res.status(400).json({ ok: false, message: "Service name is required" });
        }

        const reminderDays = parseDays(req.body.reminderDays ?? 30);
        if (reminderDays === null) {
            return res.status(400).json({ ok: false, message: "Reminder days must be a number between 1 and 3650" });
        }

        const serviceKey = normalizeServiceKey(serviceName);
        const allReminders = await ServiceReminder.find()
            .select("_id serviceKey serviceName reminderDays")
            .lean();
        const match = findBestServiceMatch(serviceName, allReminders);
        if (match) {
            return res.status(409).json({
                ok: false,
                message: `A reminder for "${match.reminder.serviceName}" already exists`
            });
        }

        const reminder = await ServiceReminder.create({
            serviceName,
            serviceKey,
            reminderDays,
            // All reminders are active by default; bills are not checked.
            isActive: true,
            autoInactive: false,
            billCount: 0,
            lastBillDate: null,
            notes: String(req.body.notes || "").trim()
        });

        res.status(201).json({
            ok: true,
            message: "Reminder created",
            data: reminder
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ ok: false, message: "A reminder for this service already exists" });
        }
        next(error);
    }
};

export const updateReminder = async (req, res, next) => {
    try {
        const reminder = await ServiceReminder.findById(req.params.id);
        if (!reminder) {
            return res.status(404).json({ ok: false, message: "Reminder not found" });
        }

        if (req.body.serviceName !== undefined) {
            const serviceName = String(req.body.serviceName || "").trim();
            if (!serviceName) {
                return res.status(400).json({ ok: false, message: "Service name is required" });
            }
            const serviceKey = normalizeServiceKey(serviceName);
            const others = await ServiceReminder.find({ _id: { $ne: reminder._id } })
                .select("_id serviceKey serviceName reminderDays")
                .lean();
            const clash = findBestServiceMatch(serviceName, others);
            if (clash) {
                return res.status(409).json({
                    ok: false,
                    message: `A reminder for "${clash.reminder.serviceName}" already exists`
                });
            }

            // Bill stats are display-only; isActive is never derived from bills.
            const stats = await getServiceBillStats(serviceName);
            reminder.serviceName = serviceName;
            reminder.serviceKey = serviceKey;
            reminder.billCount = stats.billCount;
            reminder.lastBillDate = stats.lastBillDate;
            reminder.autoInactive = false;
        }

        if (req.body.reminderDays !== undefined) {
            const reminderDays = parseDays(req.body.reminderDays);
            if (reminderDays === null) {
                return res.status(400).json({ ok: false, message: "Reminder days must be a number between 1 and 3650" });
            }
            reminder.reminderDays = reminderDays;
        }

        if (req.body.isActive !== undefined) {
            reminder.isActive = Boolean(req.body.isActive);
            reminder.autoInactive = false;
        }

        if (req.body.notes !== undefined) {
            reminder.notes = String(req.body.notes || "").trim();
        }

        await reminder.save();
        res.json({ ok: true, message: "Reminder updated", data: reminder });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ ok: false, message: "A reminder for this service already exists" });
        }
        next(error);
    }
};

export const deleteReminder = async (req, res, next) => {
    try {
        const reminder = await ServiceReminder.findByIdAndDelete(req.params.id);
        if (!reminder) {
            return res.status(404).json({ ok: false, message: "Reminder not found" });
        }
        res.json({ ok: true, message: "Reminder deleted" });
    } catch (error) {
        next(error);
    }
};

/**
 * Bulk upload reminder settings: spreadsheet with "Name" and optional "Days".
 * Existing names are never duplicated: their days are updated when provided.
 */
export const importReminders = async (req, res, next) => {
    try {
        uploadSpreadsheet(req, res, async (err) => {
            if (err) {
                return res.status(400).json({ ok: false, message: err.message });
            }
            if (!req.file) {
                return res.status(400).json({ ok: false, message: "No file uploaded. Attach a CSV or Excel file with Name and Days columns." });
            }

            try {
                const ext = req.file.originalname.split(".").pop().toLowerCase();
                if (!["csv", "xlsx", "xls"].includes(ext)) {
                    return res.status(400).json({ ok: false, message: "Unsupported file format. Use CSV or Excel (.csv, .xlsx, .xls)." });
                }

                const records = parseReminderFile(req.file.buffer, ext);
                if (!records || records.length === 0) {
                    return res.status(400).json({ ok: false, message: "The file is empty or has no data rows" });
                }

                const result = await processReminderImport(records);
                res.json({ ok: true, data: result });
            } catch (serviceErr) {
                logger.error("Reminder import processing error:", serviceErr);
                res.status(500).json({ ok: false, message: serviceErr.message || "Reminder import failed" });
            }
        });
    } catch (error) {
        next(error);
    }
};
