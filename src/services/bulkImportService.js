import { parse } from "csv-parse/sync";
import xlsx from "xlsx";
import Bill from "../models/billSchema.js";
import { logger } from "../config/logger.js";
import { syncRemindersFromBills } from "./reminderService.js";

const VALID_STATUSES = ["pending", "paid", "overdue", "cancelled"];

/** lower-case, collapse separators so "Phone No." / "phone_no" / "Phone No " match. */
const normalizeHeader = (key) =>
    String(key || "")
        .replace(/\uFEFF/g, "")
        .trim()
        .toLowerCase()
        .replace(/\([^)]*\)/g, " ")
        .replace(/[\s_\-./]+/g, " ")
        .trim();

const HEADER_ALIASES = {
    billId: ["billid", "bill id", "billno", "bill no", "bill number", "invoice", "invoice id", "invoice no", "invoice number", "id"],
    customerName: ["customername", "customer name", "customer", "name", "client", "client name", "guest", "guest name"],
    phoneNo: ["phoneno", "phone no", "phone", "phone number", "mobile", "mobile no", "mobile number", "contact", "contact no", "contact number", "whatsapp"],
    serviceName: ["servicename", "service name", "service", "services", "service type", "servicetype", "service type name", "item", "item name"],
    amount: ["amount", "total", "total amount", "bill amount", "price", "paid", "paid amount", "net amount", "grand total"],
    billDate: ["billdate", "bill date", "date", "invoice date", "visit date", "created at", "createdat"],
    status: ["status", "payment status", "paid status"]
};

const buildAliasLookup = () => {
    const lookup = new Map();
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
        for (const alias of aliases) lookup.set(alias, field);
    }
    return lookup;
};

const ALIAS_LOOKUP = buildAliasLookup();

/** Maps arbitrary spreadsheet headers onto the fields we understand. */
export function normalizeRecord(record) {
    const mapped = {};
    for (const [key, value] of Object.entries(record)) {
        const field = ALIAS_LOOKUP.get(normalizeHeader(key));
        if (!field) continue;
        // First non-empty value wins when a file has duplicate columns.
        if (mapped[field] === undefined || mapped[field] === "") {
            mapped[field] = value;
        }
    }
    return mapped;
}

export function normalizePhone(input) {
    if (input === null || input === undefined) return "";
    let digits = String(input).replace(/\D/g, "");
    if (!digits) return "";
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    if (digits.length === 10) return `+91${digits}`;
    return `+${digits}`;
}

export function parseAmount(value) {
    if (value === null || value === undefined || value === "") return NaN;
    if (typeof value === "number") return value;
    const cleaned = String(value)
        .replace(/[₹$,]/g, "")
        .replace(/rs\.?/gi, "")
        .replace(/\s/g, "");
    if (!cleaned) return NaN;
    const amount = Number.parseFloat(cleaned);
    return Number.isFinite(amount) ? amount : NaN;
}

export function parseDate(value) {
    if (value === null || value === undefined || value === "") return new Date();
    if (value instanceof Date) return isNaN(value.getTime()) ? new Date() : value;

    if (typeof value === "number" && Number.isFinite(value)) {
        // Excel serial date (days since 1899-12-30).
        const millis = Math.round((value - 25569) * 86400 * 1000);
        const fromSerial = new Date(millis);
        return isNaN(fromSerial.getTime()) ? new Date() : fromSerial;
    }

    const str = String(value).trim();
    if (!str) return new Date();

    // 15/01/2024, 15-01-2024, 15.01.2024 (day first, as used in India)
    let match = str.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (match) return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));

    // 2024-01-15 / 2024/01/15
    match = str.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
    if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));

    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? new Date() : parsed;
}

const isValidDate = (date) => date instanceof Date && !isNaN(date.getTime());

export function parseCSV(buffer) {
    return parse(buffer, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        relax_column_count: true,
        bom: true
    });
}

export function parseExcel(buffer) {
    const workbook = xlsx.read(buffer, { type: "buffer", cellDates: true });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return [];
    const worksheet = workbook.Sheets[sheetName];
    return xlsx.utils.sheet_to_json(worksheet, { defval: "", raw: true });
}

function validateRecord(rawRecord, index) {
    const record = normalizeRecord(rawRecord);
    const errors = [];

    const customerName = String(record.customerName ?? "").trim();
    const phoneRaw = record.phoneNo;
    const serviceName = String(record.serviceName ?? "").trim();
    const amount = parseAmount(record.amount);
    const billId = String(record.billId ?? "").trim();
    const rawStatus = String(record.status ?? "").trim().toLowerCase();
    const status = VALID_STATUSES.includes(rawStatus) ? rawStatus : "pending";

    if (!customerName) errors.push("Missing customer name");
    const phoneNo = normalizePhone(phoneRaw);
    if (!phoneNo) errors.push("Missing phone number");
    else if (phoneNo.length < 11) errors.push("Phone number looks too short");
    if (!serviceName) errors.push("Missing service name");
    if (!Number.isFinite(amount)) errors.push("Invalid amount");
    else if (amount < 0) errors.push("Amount cannot be negative");
    if (!billId) errors.push("Missing bill ID");

    const billDate = parseDate(record.billDate);
    if (!isValidDate(billDate)) errors.push("Invalid bill date");

    return {
        errors,
        row: index + 1,
        rawRecord,
        normalized: {
            billId,
            customerName,
            phoneNo,
            serviceName,
            amount: Number.isFinite(amount) ? amount : 0,
            billDate,
            status
        }
    };
}

export async function processImport(records) {
    if (!Array.isArray(records) || records.length === 0) {
        return {
            totalRecords: 0,
            imported: 0,
            failed: 0,
            skipped: 0,
            duplicates: [],
            errors: [],
            reminders: { total: 0, active: 0, deactivated: 0 }
        };
    }

    const evaluated = records.map((record, index) => validateRecord(record, index));

    // One database round-trip for all bill IDs in the file.
    const billIdsInFile = evaluated
        .filter((row) => row.errors.length === 0)
        .map((row) => row.normalized.billId);

    const existing = billIdsInFile.length
        ? await Bill.find({ billId: { $in: billIdsInFile } }).select("billId").lean()
        : [];
    const existingIds = new Set(existing.map((bill) => bill.billId));

    const validRecords = [];
    const rowErrors = [];
    const skippedBillIds = [];
    const seenInFile = new Set();
    let validationFailures = 0;

    for (const row of evaluated) {
        if (row.errors.length > 0) {
            validationFailures += 1;
            rowErrors.push({ row: row.row, data: row.rawRecord, errors: row.errors });
            continue;
        }

        const { billId } = row.normalized;

        if (seenInFile.has(billId)) {
            skippedBillIds.push(billId);
            continue;
        }
        seenInFile.add(billId);

        if (existingIds.has(billId)) {
            skippedBillIds.push(billId);
            continue;
        }

        validRecords.push(row.normalized);
    }

    let inserted = [];
    let insertFailures = 0;

    if (validRecords.length > 0) {
        try {
            inserted = await Bill.insertMany(validRecords, { ordered: false });
        } catch (error) {
            if (Array.isArray(error.insertedDocs)) {
                inserted = error.insertedDocs;
            }
            const writeErrors = Array.isArray(error.writeErrors) ? error.writeErrors : [];
            insertFailures = writeErrors.length;
            for (const writeError of writeErrors) {
                rowErrors.push({
                    row: (writeError.index ?? 0) + 1,
                    data: validRecords[writeError.index] || null,
                    errors: [writeError.errmsg || "Insert failed"]
                });
            }
            logger.error("Bulk insert error:", error.message);
        }
    }

    // Keep reminder settings in step with the freshly imported services.
    let reminders = { total: 0, active: 0, deactivated: 0 };
    if (inserted.length > 0) {
        try {
            reminders = await syncRemindersFromBills();
        } catch (error) {
            logger.error("Reminder sync after import failed:", error.message);
        }
    }

    return {
        totalRecords: records.length,
        imported: inserted.length,
        failed: validationFailures + insertFailures,
        skipped: skippedBillIds.length,
        duplicates: [...new Set(skippedBillIds)],
        errors: rowErrors,
        reminders
    };
}
