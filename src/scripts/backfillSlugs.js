/**
 * Backfill SEO slugs for services and packages created before slugs existed.
 *
 * Safe to run more than once: only documents missing a slug are updated.
 * (The API also lazy-backfills missing slugs on read, so running this script
 * is optional but keeps the database tidy in one pass.)
 *
 * Usage: node src/scripts/backfillSlugs.js   (or: npm run slugs:backfill)
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import Service from "../models/serviceSchema.js";
import PackageModel from "../models/packageSchema.js";
import { ensureSlugs } from "../utils/slug.js";
import { connectDB } from "../config/db.js";

dotenv.config();

const MISSING_SLUG = {
    $or: [{ slug: { $exists: false } }, { slug: null }, { slug: "" }],
};

const run = async () => {
    try {
        await connectDB();

        const targets = [
            { Model: Service, nameField: "serviceName", label: "service" },
            { Model: PackageModel, nameField: "packageName", label: "package" },
        ];

        for (const { Model, nameField, label } of targets) {
            const missing = await Model.find(MISSING_SLUG);
            if (missing.length === 0) {
                console.log(`No ${label} records need a slug.`);
                continue;
            }
            await ensureSlugs(Model, missing, nameField);
            console.log(`Backfilled slugs for ${missing.length} ${label} record(s):`);
            for (const doc of missing) {
                console.log(`  /${label}s/${doc.slug}  <- ${doc[nameField]}`);
            }
        }

        await mongoose.disconnect();
        process.exit(0);
    } catch (error) {
        console.error("backfillSlugs failed:", error.message);
        await mongoose.disconnect().catch(() => undefined);
        process.exit(1);
    }
};

run();
