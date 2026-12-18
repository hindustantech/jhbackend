import { uploadSpreadsheet } from "../middleware/spreadsheetUpload.js";
import { parseCSV, parseExcel, processImport } from "../services/bulkImportService.js";
import { getBillServiceStats, refreshReminderStats } from "../services/reminderService.js";
import Bill from "../models/billSchema.js";
import { logger } from "../config/logger.js";

const VALID_STATUSES = ["pending", "paid", "overdue", "cancelled"];
const MAX_PAGE_SIZE = 200;
const MAX_EXPORT_ROWS = 50000;

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toDate = (value, endOfDay = false) => {
    if (!value) return null;
    const date = new Date(value);
    if (isNaN(date.getTime())) return null;
    if (endOfDay) date.setHours(23, 59, 59, 999);
    else date.setHours(0, 0, 0, 0);
    return date;
};

/** Shared filter builder so the table and the export always agree. */
const buildBillFilter = (query = {}) => {
    const filter = {};

    if (query.status && VALID_STATUSES.includes(query.status)) {
        filter.status = query.status;
    }

    if (query.serviceName && String(query.serviceName).trim()) {
        filter.serviceName = { $regex: `^\\s*${escapeRegex(String(query.serviceName).trim())}\\s*$`, $options: "i" };
    }

    if (query.search && String(query.search).trim()) {
        const term = escapeRegex(String(query.search).trim());
        filter.$or = [
            { customerName: { $regex: term, $options: "i" } },
            { phoneNo: { $regex: term, $options: "i" } },
            { billId: { $regex: term, $options: "i" } },
            { serviceName: { $regex: term, $options: "i" } }
        ];
    }

    if (query.startDate || query.endDate) {
        const range = {};
        const start = toDate(query.startDate);
        const end = toDate(query.endDate, true);
        if (start) range.$gte = start;
        if (end) range.$lte = end;
        if (Object.keys(range).length) filter.billDate = range;
    }

    return filter;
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
        const filter = buildBillFilter(req.query);

        const [bills, total] = await Promise.all([
            Bill.find(filter).sort({ billDate: -1, createdAt: -1 }).skip(skip).limit(limit),
            Bill.countDocuments(filter)
        ]);

        res.json({
            ok: true,
            data: bills,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 }
        });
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
        const filter = buildBillFilter(req.query);
        const total = await Bill.countDocuments(filter);
        const bills = await Bill.find(filter)
            .sort({ billDate: -1, createdAt: -1 })
            .limit(MAX_EXPORT_ROWS)
            .lean();

        res.json({
            ok: true,
            data: bills.map((bill) => ({
                billId: bill.billId,
                customerName: bill.customerName,
                phoneNo: bill.phoneNo,
                serviceName: bill.serviceName,
                amount: bill.amount,
                billDate: bill.billDate,
                status: bill.status
            })),
            total
        });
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

/**
 * Per customer + per service reminder list.
 * A customer is due when the last bill for that service is at least
 * `reminderDays` old. Only services with a configured, active reminder
 * (uploaded or added manually) are included — reminders are never
 * auto-created from bills.
 */
const buildReminderPipeline = (query = {}) => {
    const match = { status: { $ne: "cancelled" } };

    if (query.serviceName && String(query.serviceName).trim()) {
        const term = escapeRegex(String(query.serviceName).trim());
        match.serviceName = { $regex: `^\\s*${term}\\s*$`, $options: "i" };
    }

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

    const pipeline = [
        { $match: match },
        {
            $group: {
                _id: {
                    serviceKey: {
                        $toLower: {
                            $trim: {
                                input: {
                                    $replaceAll: {
                                        input: {
                                            $replaceAll: {
                                                input: { $replaceAll: { input: "$serviceName", find: "  ", replacement: " " } },
                                                find: "  ",
                                                replacement: " "
                                            }
                                        },
                                        find: "  ",
                                        replacement: " "
                                    }
                                }
                            }
                        }
                    },
                    phoneNo: "$phoneNo"
                },
                customerName: { $last: "$customerName" },
                phoneNo: { $first: "$phoneNo" },
                serviceName: { $last: "$serviceName" },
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
            $lookup: {
                from: "servicereminders",
                localField: "_id.serviceKey",
                foreignField: "serviceKey",
                as: "reminder"
            }
        },
        // Inner join: only services with a configured reminder appear.
        { $unwind: "$reminder" },
        { $match: { "reminder.isActive": true } },
        { $addFields: { reminderDays: "$reminder.reminderDays" } },
        { $addFields: { isDue: { $gte: ["$daysSince", "$reminderDays"] } } }
    ];

    const daysMin = parseInt(query.daysMin);
    const daysMax = parseInt(query.daysMax);
    const daysMatch = {};
    if (!isNaN(daysMin)) daysMatch.$gte = daysMin;
    if (!isNaN(daysMax)) daysMatch.$lte = daysMax;

    const postMatch = {};
    if (Object.keys(daysMatch).length) postMatch.daysSince = daysMatch;
    if (query.dueOnly === "true") postMatch.isDue = true;
    if (Object.keys(postMatch).length) pipeline.push({ $match: postMatch });

    pipeline.push({ $sort: { daysSince: -1, customerName: 1 } });

    return pipeline;
};

const REMINDER_PROJECTION = {
    _id: 0,
    customerName: 1,
    phoneNo: 1,
    serviceName: 1,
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

        const pipeline = buildReminderPipeline(req.query);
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
        const pipeline = buildReminderPipeline(req.query);
        pipeline.push({ $limit: MAX_EXPORT_ROWS }, { $project: REMINDER_PROJECTION });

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
