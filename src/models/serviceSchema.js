// models/Service.js
import mongoose from "mongoose";

const subServiceSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    price: {
        type: Number,
        required: true,
        min: 0
    },
    duration: {
        type: Number, // in mins
        required: true
    }
});

const serviceSchema = new mongoose.Schema(
    {
        serviceName: {
            type: String,
            required: true,
            trim: true
        },

        // SEO-friendly URL segment: /services/<slug>
        slug: {
            type: String,
            trim: true,
            lowercase: true,
            unique: true,
            sparse: true
        },

        serviceDescription: {
            type: String,
            required: true
        },

        whatIncluded: [
            {
                type: String,
                trim: true
            }
        ],

        serviceDuration: {
            type: Number,
            required: true
        },

        imageUrl: {
            type: String,
            trim: true,
            default: ""
        },

        cloudinaryPublicId: {
            type: String,
            trim: true,
            default: ""
        },

        discount: {
            type: Number,
            default: 0,
            min: 0,
            max: 100
        },

        isActive: {
            type: Boolean,
            default: true
        },

        // Optional per-service SEO overrides (leave blank to auto-generate on the site).
        seoTitle: {
            type: String,
            trim: true,
            default: ""
        },

        seoDescription: {
            type: String,
            trim: true,
            default: ""
        },

        seoOgDescription: {
            type: String,
            trim: true,
            default: ""
        },

        subServices: [subServiceSchema]
    },
    { timestamps: true }
);

export default mongoose.model("Service", serviceSchema);
