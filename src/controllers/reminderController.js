import ServiceReminder from "../models/serviceReminderSchema.js";
import { normalizeServiceKey, refreshReminderStats, getServiceBillStats } from "../services/reminderService.js";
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
        if (req.query.q) {
            filter.serviceName = { $regex: String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
        }

        const [data, total, active, inactive] = await Promise.all([
            ServiceReminder.find(filter).sort({ serviceName: 1 }),
            ServiceReminder.countDocuments(filter),
            ServiceReminder.countDocuments({ isActive: true }),
            ServiceReminder.countDocuments({ isActive: false })
        ]);

        res.json({ ok: true, data, total, summary: { total: await ServiceReminder.countDocuments(), active, inactive } });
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
        const existing = await ServiceReminder.findOne({ serviceKey });
        if (existing) {
            return res.status(409).json({
                ok: false,
                message: `A reminder for "${existing.serviceName}" already exists`
            });
        }

        const stats = await getServiceBillStats(serviceName);

        const reminder = await ServiceReminder.create({
            serviceName,
            serviceKey,
            reminderDays,
            // A service with no bills data is created inactive until data arrives.
            isActive: stats.billCount > 0,
            autoInactive: stats.billCount === 0,
            billCount: stats.billCount,
            lastBillDate: stats.lastBillDate,
            notes: String(req.body.notes || "").trim()
        });

        res.status(201).json({
            ok: true,
            message: stats.billCount > 0
                ? "Reminder created"
                : "Reminder created as inactive because no bills exist for this service yet",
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
            const clash = await ServiceReminder.findOne({ serviceKey, _id: { $ne: reminder._id } }).select("_id");
            if (clash) {
                return res.status(409).json({ ok: false, message: "A reminder for this service already exists" });
            }

            const stats = await getServiceBillStats(serviceName);
            reminder.serviceName = serviceName;
            reminder.serviceKey = serviceKey;
            reminder.billCount = stats.billCount;
            reminder.lastBillDate = stats.lastBillDate;
            reminder.isActive = stats.billCount > 0;
            reminder.autoInactive = stats.billCount === 0;
        }

        if (req.body.reminderDays !== undefined) {
            const reminderDays = parseDays(req.body.reminderDays);
            if (reminderDays === null) {
                return res.status(400).json({ ok: false, message: "Reminder days must be a number between 1 and 3650" });
            }
            reminder.reminderDays = reminderDays;
        }

        if (req.body.isActive !== undefined) {
            if (reminder.billCount > 0) {
                reminder.isActive = Boolean(req.body.isActive);
                reminder.autoInactive = false;
            } else {
                // Never active without bill data.
                reminder.isActive = false;
                reminder.autoInactive = true;
            }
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
