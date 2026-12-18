import mongoose from "mongoose";
import { uploadSpreadsheet } from "../middleware/spreadsheetUpload.js";
import { parseCSV, parseExcel, processImport } from "../services/bulkImportService.js";
import {
    getBillServiceStats,
    refreshReminderStats,
    normalizeServiceKey,
    reminderServiceKey,
    findBestServiceMatch
} from "../services/reminderService.js";
import Bill from "../models/billSchema.js";
import ServiceReminder from "../models/serviceReminderSchema.js";
import { logger } from "../config/logger.js";

const VALID_STATUSES = ["pending", "paid", "overdue", "cancelled"];
const MAX_PAGE_SIZE = 200;
const MAX_EXPORT_ROWS = 50000;
const DAY_MS = 24 * 60 * 60 * 1000;

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toDate = (value, endOfDay = false) => {
    if (!value) return null;
    const date = new Date(value);
    if (isNaN(date.getTime())) return null;
    if (endOfDay) date.setHours(23, 59, 59, 999);
    else date.setHours(0, 0, 0, 0);
    return date;
};

/** Active reminders only, deduplicated by canonical service key. */
const getActiveReminders = async () => {
    const reminders = await ServiceReminder.find({ isActive: true })
        .select("serviceKey serviceName reminderDays")
        .sort({ serviceName: 1 })
        .lean();

    const byKey = new Map();
    for (const reminder of reminders) {
        const key = reminderServiceKey(reminder);
        if (!key || byKey.has(key)) continue;
        byKey.set(key, { ...reminder, serviceKey: key });
    }
    return [...byKey.values()];
};

/** Finds the active reminder for a requested serviceKey / serviceName. */
const findReminderForRequest = (activeReminders, rawValue) => {
    const raw = String(rawValue || "").trim();
    const normalized = normalizeServiceKey(raw);
    if (!normalized) return null;
    const exact = activeReminders.find(
        (reminder) =>
            normalizeServiceKey(reminder.serviceKey) === normalized ||
            normalizeServiceKey(reminder.serviceName) === normalized
    );
    return exact || findBestServiceMatch(raw, activeReminders)?.reminder || null;
};

const requestedReminder = (query, activeReminders) => {
    const raw = query.serviceKey || query.serviceName;
    if (!raw || !String(raw).trim()) return { requested: false, reminder: null };
    return { requested: true, reminder: findReminderForRequest(activeReminders, raw) };
};

const emptyServiceIndex = () => ({
    byRawKey: new Map(),
    byServiceName: new Map(),
    rawKeysByReminder: new Map(),
    serviceNamesByReminder: new Map()
});

const addToSet = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
};

/**
 * Maps raw bill serviceKeys and serviceNames to active reminders using
 * canonical exact, compact (space-less) and fuzzy similarity (90–95%) matching.
 * This keeps legacy/stale bill keys and spelling or punctuation variants working.
 */
const buildServiceMatchIndex = async (activeReminders = []) => {
    const index = emptyServiceIndex();
    if (!Array.isArray(activeReminders) || activeReminders.length === 0) return index;

    const [rawKeys, serviceNames] = await Promise.all([
        Bill.distinct("serviceKey"),
        Bill.distinct("serviceName")
    ]);

    const resolveKey = (value) => {
        if (typeof value !== "string" || !value.trim()) return null;
        const match = findBestServiceMatch(value, activeReminders);
        return match ? reminderServiceKey(match.reminder) : null;
    };

    for (const rawKey of rawKeys) {
        const resolved = resolveKey(rawKey);
        if (!resolved) continue;
        index.byRawKey.set(rawKey, resolved);
        addToSet(index.rawKeysByReminder, resolved, rawKey);
    }

    for (const serviceName of serviceNames) {
        const resolved = resolveKey(serviceName);
        if (!resolved) continue;
        index.byServiceName.set(serviceName, resolved);
        addToSet(index.serviceNamesByReminder, resolved, serviceName);
    }

    return index;
};

/** Mongo filter condition for all bills belonging to a reminder (incl. legacy). */
const serviceConditionForReminder = (reminderKey, index) => {
    const rawKeys = [...(index.rawKeysByReminder.get(reminderKey) || [])];
    const serviceNames = [...(index.serviceNamesByReminder.get(reminderKey) || [])];
    const branches = [];

    if (rawKeys.length > 0) {
        branches.push({ serviceKey: { $in: rawKeys } });
    }
    if (serviceNames.length > 0) {
        branches.push({ serviceName: { $in: serviceNames } });
    }

    if (branches.length === 0) return { _id: { $in: [] } };
    if (branches.length === 1) return branches[0];
    return { $or: branches };
};

const hasBillsForReminder = (reminderKey, index) =>
    (index.rawKeysByReminder.get(reminderKey)?.size || 0) > 0 ||
    (index.serviceNamesByReminder.get(reminderKey)?.size || 0) > 0;

const loadActiveReminderContext = async () => {
    const activeReminders = await getActiveReminders();
    const index = await buildServiceMatchIndex(activeReminders);
    return { activeReminders, index };
};

const dueCutoff = (reminderDays, now = Date.now()) =>
    new Date(now - Number(reminderDays || 0) * DAY_MS);

/** Adds reminderDays / daysSince / isDue from ACTIVE ServiceReminder rows. */
const decorateBills = (bills, activeReminders, index) => {
    const reminderByKey = new Map(activeReminders.map((reminder) => [reminderServiceKey(reminder), reminder]));
    const now = Date.now();
    return bills.map((bill) => {
        let reminder = null;
        if (bill.serviceKey) {
            const resolved = index?.byRawKey?.get(bill.serviceKey);
            if (resolved) reminder = reminderByKey.get(resolved) || null;
        }
        if (!reminder && bill.serviceName) {
            const resolved = index?.byServiceName?.get(bill.serviceName);
            if (resolved) reminder = reminderByKey.get(resolved) || null;
        }
        if (!reminder) {
            reminder = findBestServiceMatch(bill.serviceName || bill.serviceKey, activeReminders)?.reminder || null;
        }

        const billTime = bill.billDate ? new Date(bill.billDate).getTime() : NaN;
        const daysSince = Number.isFinite(billTime)
            ? Math.max(0, Math.floor((now - billTime) / DAY_MS))
            : null;
        return {
            ...bill,
            serviceKey: normalizeServiceKey(bill.serviceName) || bill.serviceKey || "",
            reminderDays: reminder ? reminder.reminderDays : null,
            daysSince,
            isDue: Boolean(reminder) && daysSince !== null && daysSince >= Number(reminder.reminderDays)
        };
    });
};

const formatBillExportRow = (bill) => ({
    billId: bill.billId,
    customerName: bill.customerName,
    phoneNo: bill.phoneNo,
    serviceName: bill.serviceName,
    amount: bill.amount,
    billDate: bill.billDate,
    status: bill.status,
    serviceKey: bill.serviceKey,
    reminderDays: bill.reminderDays ?? null,
    daysSince: bill.daysSince ?? null,
    isDue: Boolean(bill.isDue)
});

/**
 * Shared filter builder so the table and the export always agree.
 * `due=true`: bills older than their active reminder's days.
 * - with a service filter: that service's reminder days (must be active)
 * - without a service filter: each bill against its own active reminder
 */
const buildBillFilter = (
    query = {},
    activeReminders = [],
    index = emptyServiceIndex()
) => {
    const filter = {};
    const conditions = [];

    if (query.status && VALID_STATUSES.includes(query.status)) {
        filter.status = query.status;
    }

    const { requested, reminder: targetReminder } = requestedReminder(query, activeReminders);
    const dueOnly = query.due === "true" || query.due === "1";

    if (requested) {
        if (!targetReminder) {
            conditions.push({ _id: { $in: [] } });
        } else {
            const reminderKey = reminderServiceKey(targetReminder);
            conditions.push(serviceConditionForReminder(reminderKey, index));
            if (dueOnly) {
                conditions.push({ billDate: { $lte: dueCutoff(targetReminder.reminderDays) } });
            }
        }
    }

    if (dueOnly) {
        if (query.status !== "cancelled") {
            conditions.push({ status: { $ne: "cancelled" } });
        }
        if (!requested) {
            const dueBranches = [];
            for (const reminder of activeReminders) {
                const reminderKey = reminderServiceKey(reminder);
                if (!hasBillsForReminder(reminderKey, index)) continue;
                dueBranches.push({
                    $and: [
                        serviceConditionForReminder(reminderKey, index),
                        { billDate: { $lte: dueCutoff(reminder.reminderDays) } }
                    ]
                });
            }
            conditions.push(dueBranches.length > 0 ? { $or: dueBranches } : { _id: { $in: [] } });
        }
    }

    if (query.search && String(query.search).trim()) {
        const term = escapeRegex(String(query.search).trim());
        conditions.push({
            $or: [
                { customerName: { $regex: term, $options: "i" } },
                { phoneNo: { $regex: term, $options: "i" } },
                { billId: { $regex: term, $options: "i" } },
                { serviceName: { $regex: term, $options: "i" } }
            ]
        });
    }

    if (query.startDate || query.endDate) {
        const range = {};
        const start = toDate(query.startDate);
        const end = toDate(query.endDate, true);
        if (start) range.$gte = start;
        if (end) range.$lte = end;
        if (Object.keys(range).length) conditions.push({ billDate: range });
    }

    if (conditions.length === 0) return filter;
    return { ...filter, $and: conditions };
};

export const importBills = async (req, res, next) => {
    try {
        uploadSpreadsheet(req, res, async (err) => {
            if (err) {
                return res.status(400).json({ ok: false, message: err.message });
            }
            if (!req.file) {
                return res.status(400).json({ ok: false, message: "No file uploaded" });
            }

            try {
                const ext = req.file.originalname.split(".").pop().toLowerCase();
                let records;

                if (ext === "csv") {
                    records = parseCSV(req.file.buffer);
                } else if (["xlsx", "xls"].includes(ext)) {
                    records = parseExcel(req.file.buffer);
                } else {
                    return res.status(400).json({ ok: false, message: "Unsupported file format. Use CSV or Excel." });
                }

                if (!records.length) {
                    return res.status(400).json({ ok: false, message: "The file is empty or has no data rows" });
                }

                const result = await processImport(records);
                res.json({ ok: true, data: result });
            } catch (serviceErr) {
                logger.error("Import processing error:", serviceErr);
                res.status(500).json({ ok: false, message: serviceErr.message || "Import failed" });
            }
        });
    } catch (error) {
        next(error);
    }
};

export const getAllBills = async (req, res, next) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit) || 20));
        const skip = (page - 1) * limit;
        const { activeReminders, index } = await loadActiveReminderContext();
        const filter = buildBillFilter(req.query, activeReminders, index);

        const [bills, total] = await Promise.all([
            Bill.find(filter).sort({ billDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
            Bill.countDocuments(filter)
        ]);

        res.json({
            ok: true,
            data: decorateBills(bills, activeReminders, index),
            pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 }
        });
    } catch (error) {
        next(error);
    }
};

/** IDs of every bill matching the current filters (for Select all filtered). */
export const getBillIds = async (req, res, next) => {
    try {
        const { activeReminders, index } = await loadActiveReminderContext();
        const filter = buildBillFilter(req.query, activeReminders, index);
        const bills = await Bill.find(filter)
            .sort({ billDate: -1, createdAt: -1 })
            .select("_id")
            .limit(MAX_EXPORT_ROWS)
            .lean();
        res.json({ ok: true, data: bills.map((bill) => String(bill._id)) });
    } catch (error) {
        next(error);
    }
};

/** Distinct service names from the bills collection (for filter dropdowns). */
export const getBillServices = async (req, res, next) => {
    try {
        const data = await getBillServiceStats();
        res.json({ ok: true, data });
    } catch (error) {
        next(error);
    }
};

/** Every bill matching the current filters, for Excel export. */
export const exportBills = async (req, res, next) => {
    try {
        const { activeReminders, index } = await loadActiveReminderContext();
        const filter = buildBillFilter(req.query, activeReminders, index);
        const total = await Bill.countDocuments(filter);
        const bills = await Bill.find(filter)
            .sort({ billDate: -1, createdAt: -1 })
            .limit(MAX_EXPORT_ROWS)
            .lean();

        res.json({
            ok: true,
            data: decorateBills(bills, activeReminders, index).map(formatBillExportRow),
            total
        });
    } catch (error) {
        next(error);
    }
};

/** Export an explicit list of bill IDs (cross-page / Select all filtered). */
export const exportSelectedBills = async (req, res, next) => {
    try {
        const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const ids = [...new Set(rawIds.map((id) => String(id)))]
            .filter((id) => mongoose.isValidObjectId(id))
            .slice(0, MAX_EXPORT_ROWS);

        if (ids.length === 0) {
            return res.json({ ok: true, data: [], total: 0 });
        }

        const { activeReminders, index } = await loadActiveReminderContext();
        const bills = await Bill.find({ _id: { $in: ids } })
            .sort({ billDate: -1, createdAt: -1 })
            .lean();
        const data = decorateBills(bills, activeReminders, index).map(formatBillExportRow);

        res.json({ ok: true, data, total: data.length });
    } catch (error) {
        next(error);
    }
};

export const getImportStats = async (req, res, next) => {
    try {
        const [stats] = await Bill.aggregate([
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    totalAmount: { $sum: { $cond: [{ $ne: ["$status", "cancelled"] }, "$amount", 0] } },
                    avgAmount: { $avg: "$amount" },
                    pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
                    paid: { $sum: { $cond: [{ $eq: ["$status", "paid"] }, 1, 0] } },
                    overdue: { $sum: { $cond: [{ $eq: ["$status", "overdue"] }, 1, 0] } },
                    cancelled: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } }
                }
            }
        ]);

        const topServices = await Bill.aggregate([
            { $match: { status: { $ne: "cancelled" } } },
            { $group: { _id: "$serviceName", count: { $sum: 1 }, totalAmount: { $sum: "$amount" } } },
            { $sort: { count: -1 } },
            { $limit: 5 }
        ]);

        res.json({
            ok: true,
            data: {
                summary: stats || { total: 0, totalAmount: 0, avgAmount: 0, pending: 0, paid: 0, overdue: 0, cancelled: 0 },
                topServices
            }
        });
    } catch (error) {
        next(error);
    }
};

export const deleteBill = async (req, res, next) => {
    try {
        const bill = await Bill.findByIdAndDelete(req.params.id);
        if (!bill) return res.status(404).json({ ok: false, message: "Bill not found" });
        await refreshReminderStats().catch((error) => logger.error("Reminder stats refresh after delete failed:", error.message));
        res.json({ ok: true, message: "Bill deleted" });
    } catch (error) {
        next(error);
    }
};

export const updateBillStatus = async (req, res, next) => {
    try {
        const { status } = req.body;
        if (!VALID_STATUSES.includes(status)) {
            return res.status(400).json({ ok: false, message: "Invalid status" });
        }
        const bill = await Bill.findByIdAndUpdate(req.params.id, { status }, { new: true });
        if (!bill) return res.status(404).json({ ok: false, message: "Bill not found" });
        await refreshReminderStats().catch((error) => logger.error("Reminder stats refresh after status change failed:", error.message));
        res.json({ ok: true, data: bill });
    } catch (error) {
        next(error);
    }
};

/** Builds `{ $let: { vars: { idx }, in: value or null } }` for an in-memory map. */
const arrayLookupExpr = (map, valueExpr) => {
    if (!map || map.size === 0) return null;
    const entries = [...map.entries()];
    const keys = entries.map(([key]) => key);
    const values = entries.map(([, value]) => value);
    return {
        $let: {
            vars: { idx: { $indexOfArray: [keys, valueExpr] } },
            in: {
                $cond: [
                    { $gte: ["$$idx", 0] },
                    { $arrayElemAt: [values, "$$idx"] },
                    null
                ]
            }
        }
    };
};

const arrayLookupByKeyExpr = (keys, values, keyExpr) => ({
    $let: {
        vars: { idx: { $indexOfArray: [keys, keyExpr] } },
        in: {
            $cond: [
                { $gte: ["$$idx", 0] },
                { $arrayElemAt: [values, "$$idx"] },
                null
            ]
        }
    }
});

/** Stored bill serviceKey when non-empty, otherwise null (falls back to name). */
const storedBillServiceKeyExpr = () => ({
    $let: {
        vars: { stored: { $ifNull: ["$serviceKey", ""] } },
        in: {
            $cond: [
                { $gt: [{ $strLenCP: "$$stored" }, 0] },
                "$$stored",
                null
            ]
        }
    }
});

/**
 * Resolves a bill to the canonical key of its matched active reminder using
 * the index maps (no Mongo-side fuzzy logic needed).
 */
const resolvedBillServiceKeyExpr = (index) => {
    const keyLookup = arrayLookupExpr(index?.byRawKey, storedBillServiceKeyExpr());
    const nameLookup = arrayLookupExpr(index?.byServiceName, "$serviceName");
    if (keyLookup && nameLookup) return { $ifNull: [keyLookup, nameLookup] };
    return keyLookup || nameLookup || null;
};

/**
 * Per customer + per service reminder pipeline.
 * A customer is due when the last bill for that service is at least
 * `reminderDays` old. Only ACTIVE reminders are included, matched by
 * canonical/compact/fuzzy service name so variants group into one row.
 */
const buildReminderPipeline = (
    query = {},
    activeReminders = [],
    index = emptyServiceIndex()
) => {
    const match = { status: { $ne: "cancelled" } };

    if (query.search && String(query.search).trim()) {
        const term = escapeRegex(String(query.search).trim());
        match.$or = [
            { customerName: { $regex: term, $options: "i" } },
            { phoneNo: { $regex: term, $options: "i" } }
        ];
    }

    if (query.startDate || query.endDate) {
        const range = {};
        const start = toDate(query.startDate);
        const end = toDate(query.endDate, true);
        if (start) range.$gte = start;
        if (end) range.$lte = end;
        if (Object.keys(range).length) match.billDate = range;
    }

    const { requested, reminder: targetReminder } = requestedReminder(query, activeReminders);
    const resolvedExpr = resolvedBillServiceKeyExpr(index);

    if (!resolvedExpr || activeReminders.length === 0) {
        return [{ $match: { _id: { $in: [] } } }];
    }

    const pipeline = [
        { $match: match },
        { $addFields: { _resolvedServiceKey: resolvedExpr } }
    ];

    if (requested) {
        if (!targetReminder) {
            return [{ $match: { _id: { $in: [] } } }];
        }
        pipeline.push({
            $match: { _resolvedServiceKey: reminderServiceKey(targetReminder) }
        });
    } else {
        pipeline.push({ $match: { _resolvedServiceKey: { $ne: null } } });
    }

    // Active reminder values keyed by canonical serviceKey.
    const reminderByKey = new Map();
    for (const reminder of activeReminders) {
        const key = reminderServiceKey(reminder);
        if (!key || reminderByKey.has(key)) continue;
        reminderByKey.set(key, reminder);
    }
    const entries = [...reminderByKey.entries()];
    const reminderKeys = entries.map(([key]) => key);
    const reminderDaysValues = entries.map(([, reminder]) => Number(reminder.reminderDays));
    const reminderNameValues = entries.map(([, reminder]) => reminder.serviceName);

    pipeline.push(
        { $sort: { billDate: 1 } },
        {
            $group: {
                _id: {
                    serviceKey: "$_resolvedServiceKey",
                    phoneNo: "$phoneNo"
                },
                customerName: { $last: "$customerName" },
                phoneNo: { $first: "$phoneNo" },
                lastBillDate: { $max: "$billDate" },
                visitCount: { $sum: 1 },
                totalSpent: { $sum: "$amount" }
            }
        },
        {
            $addFields: {
                daysSince: {
                    $floor: { $divide: [{ $subtract: ["$$NOW", "$lastBillDate"] }, 86400000] }
                }
            }
        },
        {
            $addFields: {
                reminderDays: arrayLookupByKeyExpr(reminderKeys, reminderDaysValues, "$_id.serviceKey"),
                serviceName: arrayLookupByKeyExpr(reminderKeys, reminderNameValues, "$_id.serviceKey")
            }
        },
        { $match: { reminderDays: { $ne: null } } },
        { $addFields: { isDue: { $gte: ["$daysSince", "$reminderDays"] } } }
    );

    const daysMin = parseInt(query.daysMin);
    const daysMax = parseInt(query.daysMax);
    const daysMatch = {};
    if (!isNaN(daysMin)) daysMatch.$gte = daysMin;
    if (!isNaN(daysMax)) daysMatch.$lte = daysMax;

    const postMatch = {};
    if (Object.keys(daysMatch).length) postMatch.daysSince = daysMatch;
    if (query.dueOnly === "true" || query.dueOnly === "1") postMatch.isDue = true;
    if (Object.keys(postMatch).length) pipeline.push({ $match: postMatch });

    pipeline.push({ $sort: { daysSince: -1, customerName: 1 } });

    return pipeline;
};

const REMINDER_PROJECTION = {
    _id: 0,
    customerName: 1,
    phoneNo: 1,
    serviceName: 1,
    serviceKey: "$_id.serviceKey",
    lastBillDate: 1,
    daysSince: 1,
    reminderDays: 1,
    visitCount: 1,
    totalSpent: 1,
    isDue: 1
};

export const getBillReminders = async (req, res, next) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit) || 20));
        const skip = (page - 1) * limit;

        const { activeReminders, index } = await loadActiveReminderContext();
        const pipeline = buildReminderPipeline(req.query, activeReminders, index);
        pipeline.push({
            $facet: {
                data: [{ $skip: skip }, { $limit: limit }, { $project: REMINDER_PROJECTION }],
                totalCount: [{ $count: "count" }]
            }
        });

        const [result = { data: [], totalCount: [] }] = await Bill.aggregate(pipeline);
        const total = result.totalCount?.[0]?.count || 0;

        res.json({
            ok: true,
            data: result.data || [],
            pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 }
        });
    } catch (error) {
        next(error);
    }
};

export const exportBillReminders = async (req, res, next) => {
    try {
        const { activeReminders, index } = await loadActiveReminderContext();
        const pipeline = buildReminderPipeline(req.query, activeReminders, index);
        pipeline.push({ $limit: MAX_EXPORT_ROWS }, { $project: REMINDER_PROJECTION });

        const data = await Bill.aggregate(pipeline);
        res.json({ ok: true, data, total: data.length });
    } catch (error) {
        next(error);
    }
};

/** Keys (phone + serviceKey) of every due row matching the filters. */
export const getBillReminderKeys = async (req, res, next) => {
    try {
        const { activeReminders, index } = await loadActiveReminderContext();
        const pipeline = buildReminderPipeline(req.query, activeReminders, index);
        pipeline.push(
            { $limit: MAX_EXPORT_ROWS },
            { $project: { _id: 0, phoneNo: 1, serviceKey: "$_id.serviceKey" } }
        );
        const rows = await Bill.aggregate(pipeline);
        res.json({
            ok: true,
            data: rows.map((row) => ({
                phoneNo: row.phoneNo,
                serviceKey: row.serviceKey,
                key: `${row.phoneNo}|${row.serviceKey}`
            }))
        });
    } catch (error) {
        next(error);
    }
};

/** Export an explicit list of customer+service keys (cross-page selection). */
export const exportSelectedBillReminders = async (req, res, next) => {
    try {
        const rawKeys = Array.isArray(req.body?.keys) ? req.body.keys : [];
        const pairs = rawKeys
            .map((key) => {
                const text = String(key);
                const separator = text.indexOf("|");
                if (separator <= 0) return null;
                return {
                    phoneNo: text.slice(0, separator),
                    serviceKey: text.slice(separator + 1)
                };
            })
            .filter((pair) => pair && pair.serviceKey)
            .slice(0, MAX_EXPORT_ROWS);

        if (pairs.length === 0) {
            return res.json({ ok: true, data: [], total: 0 });
        }

        const { activeReminders, index } = await loadActiveReminderContext();
        const pipeline = buildReminderPipeline({}, activeReminders, index);
        pipeline.push(
            {
                $match: {
                    $or: pairs.map(({ phoneNo, serviceKey }) => ({
                        "_id.phoneNo": phoneNo,
                        "_id.serviceKey": serviceKey
                    }))
                }
            },
            { $limit: MAX_EXPORT_ROWS },
            { $project: REMINDER_PROJECTION }
        );

        const data = await Bill.aggregate(pipeline);
        res.json({ ok: true, data, total: data.length });
    } catch (error) {
        next(error);
    }
};

export const exportAllRanking = async (req, res, next) => {
    try {
        const { type } = req.params;

        const twelveMonthsAgo = new Date();
        twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

        const matchStage = { billDate: { $gte: twelveMonthsAgo }, status: { $ne: "cancelled" } };

        let sortField = "visitCount";
        if (type === "avg-spent") sortField = "avgSpent";
        else if (type === "total-spent") sortField = "totalSpent";
        else if (type !== "visits") {
            return res.status(400).json({ ok: false, message: "Invalid type. Use: visits, avg-spent, total-spent" });
        }

        const pipeline = [
            { $match: matchStage },
            {
                $group: {
                    _id: "$phoneNo",
                    customerName: { $first: "$customerName" },
                    phoneNo: { $first: "$phoneNo" },
                    visitCount: { $sum: 1 },
                    totalSpent: { $sum: "$amount" },
                    avgSpent: { $avg: "$amount" },
                    lastVisit: { $max: "$billDate" },
                    firstVisit: { $min: "$billDate" },
                    services: { $push: "$serviceName" }
                }
            },
            { $sort: { [sortField]: -1 } },
            { $limit: MAX_EXPORT_ROWS },
            {
                $project: {
                    _id: 0,
                    phoneNo: 1,
                    customerName: 1,
                    visitCount: 1,
                    totalSpent: { $round: ["$totalSpent", 2] },
                    avgSpent: { $round: ["$avgSpent", 2] },
                    lastVisit: 1,
                    firstVisit: 1,
                    uniqueServices: { $size: { $setUnion: "$services" } }
                }
            }
        ];

        const data = await Bill.aggregate(pipeline);

        res.json({ ok: true, data, total: data.length });
    } catch (error) {
        next(error);
    }
};

export const getCustomerRanking = async (req, res, next) => {
    try {
        const { type } = req.params;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit) || 10));
        const skip = (page - 1) * limit;

        const twelveMonthsAgo = new Date();
        twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

        const matchStage = { billDate: { $gte: twelveMonthsAgo }, status: { $ne: "cancelled" } };

        let sortField = "visitCount";
        if (type === "avg-spent") sortField = "avgSpent";
        else if (type === "total-spent") sortField = "totalSpent";
        else if (type !== "visits") {
            return res.status(400).json({ ok: false, message: "Invalid type. Use: visits, avg-spent, total-spent" });
        }

        const aggregationPipeline = [
            { $match: matchStage },
            {
                $group: {
                    _id: "$phoneNo",
                    customerName: { $first: "$customerName" },
                    phoneNo: { $first: "$phoneNo" },
                    visitCount: { $sum: 1 },
                    totalSpent: { $sum: "$amount" },
                    avgSpent: { $avg: "$amount" },
                    lastVisit: { $max: "$billDate" },
                    firstVisit: { $min: "$billDate" },
                    services: { $push: "$serviceName" }
                }
            },
            { $sort: { [sortField]: -1 } },
            {
                $facet: {
                    data: [
                        { $skip: skip },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 0,
                                phoneNo: 1,
                                customerName: 1,
                                visitCount: 1,
                                totalSpent: { $round: ["$totalSpent", 2] },
                                avgSpent: { $round: ["$avgSpent", 2] },
                                lastVisit: 1,
                                firstVisit: 1,
                                uniqueServices: { $size: { $setUnion: "$services" } }
                            }
                        }
                    ],
                    totalCount: [
                        { $count: "count" }
                    ]
                }
            }
        ];

        const [result] = await Bill.aggregate(aggregationPipeline);
        const data = result?.data || [];
        const total = result?.totalCount?.[0]?.count || 0;

        res.json({
            ok: true,
            data,
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit) || 0
            }
        });
    } catch (error) {
        next(error);
    }
};

export const getCustomerInsights = async (req, res, next) => {
    try {
        const { phone } = req.params;
        if (!phone) return res.status(400).json({ ok: false, message: "Phone number is required" });

        const cleaned = phone.replace(/[\s\-()]/g, "").replace(/^\+/, "");
        const phonePattern = cleaned.length === 10 ? `91${cleaned}` : cleaned;

        const bills = await Bill.find({
            phoneNo: { $regex: escapeRegex(phonePattern), $options: "i" }
        }).sort({ billDate: -1 });

        if (bills.length === 0) {
            return res.json({
                ok: true,
                found: false,
                message: "No bills found for this phone number",
                data: null
            });
        }

        const visitCount = bills.length;
        const totalAmount = bills.reduce((sum, b) => sum + b.amount, 0);
        const serviceMap = {};
        bills.forEach((b) => {
            if (!serviceMap[b.serviceName]) serviceMap[b.serviceName] = { count: 0, totalSpent: 0 };
            serviceMap[b.serviceName].count += 1;
            serviceMap[b.serviceName].totalSpent += b.amount;
        });

        const serviceList = Object.entries(serviceMap).map(([name, data]) => ({
            serviceName: name,
            visits: data.count,
            totalSpent: data.totalSpent
        })).sort((a, b) => b.visits - a.visits);

        const lastVisit = bills[0].billDate;
        const firstVisit = bills[bills.length - 1].billDate;
        const daysSinceLastVisit = Math.floor((Date.now() - new Date(lastVisit).getTime()) / (1000 * 60 * 60 * 24));
        const daysBetweenFirstAndLast = Math.floor((new Date(lastVisit).getTime() - new Date(firstVisit).getTime()) / (1000 * 60 * 60 * 24));

        let tag = "New";
        if (visitCount >= 10) tag = "VIP";
        else if (visitCount >= 3 && daysBetweenFirstAndLast <= 180) tag = "Regular";
        else if (visitCount >= 3) tag = "Regular";
        else if (daysSinceLastVisit > 90 && visitCount >= 2) tag = "Churned";
        else if (visitCount === 1) tag = "New";

        res.json({
            ok: true,
            found: true,
            data: {
                customerName: bills[0].customerName,
                phoneNo: bills[0].phoneNo,
                visitCount,
                totalAmount,
                serviceList,
                lastVisit,
                firstVisit,
                daysSinceLastVisit,
                tag
            }
        });
    } catch (error) {
        next(error);
    }
};
