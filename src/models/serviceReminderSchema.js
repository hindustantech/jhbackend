import mongoose from "mongoose";

/**
 * One row per service found in the bills data.
 * serviceKey is the lower-cased / whitespace-collapsed service name and is
 * unique, so "Hair Cut", "hair cut" and "HAIR  CUT" can never create
 * duplicate reminder settings.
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
        // true when isActive was cleared automatically because the service has
        // no bills. A manual deactivation leaves this false so the sync does
        // not switch it back on.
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
