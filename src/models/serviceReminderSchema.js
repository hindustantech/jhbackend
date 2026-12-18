import mongoose from "mongoose";

/**
 * Normalized service key (lower-case, punctuation -> spaces, filler words
 * removed, collapsed spaces) and canonical ServiceReminder.serviceName.
 * serviceKey is unique and canonicalized by normalizeServiceKey /
 * reminderServiceKey so spelling/punctuation/filler variants never duplicate.
 */
const serviceReminderSchema = new mongoose.Schema(
    {
        serviceName: {
            type: String,
            required: true,
            trim: true
        },
        serviceKey: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true
        },
        reminderDays: {
            type: Number,
            default: 30,
            min: 1
        },
        isActive: {
            type: Boolean,
            default: true
        },
        // true only for legacy rows auto-deactivated when there were no bills.
        // Manual pause leaves this false, and isActive is no longer driven by bills.
        autoInactive: {
            type: Boolean,
            default: false
        },
        // Denormalized from the bills data so the settings table is readable.
        billCount: {
            type: Number,
            default: 0,
            min: 0
        },
        lastBillDate: {
            type: Date,
            default: null
        },
        notes: {
            type: String,
            trim: true,
            default: ""
        }
    },
    { timestamps: true }
);

serviceReminderSchema.index({ isActive: 1 });

export default mongoose.model("ServiceReminder", serviceReminderSchema);
