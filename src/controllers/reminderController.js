import ServiceReminder from "../models/serviceReminderSchema.js";
import { normalizeServiceKey, syncRemindersFromBills, getServiceBillStats } from "../services/reminderService.js";

const parseDays = (value) => {
    const days = Number(value);
    if (!Number.isFinite(days) || days < 1 || days > 3650) return null;
    return Math.round(days);
};

export const listReminders = async (req, res, next) => {
    try {
        if (req.query.sync !== "false") {
            await syncRemindersFromBills();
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

        res.json({ ok: true, data, total, summary: { total, active, inactive } });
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

/** Idempotent: creates a reminder row for every service that has bills. */
export const seedReminders = async (req, res, next) => {
    try {
        const result = await syncRemindersFromBills();
        res.json({
            ok: true,
            message: `Synced ${result.active} service(s) from bills. ${result.deactivated} inactive without data.`,
            data: result
        });
    } catch (error) {
        next(error);
    }
};
