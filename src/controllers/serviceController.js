// controllers/serviceController.js
import Service from '../models/serviceSchema.js';
import { parsePagination, buildSearchQuery } from '../utils/apiHelpers.js';
import { uploadToCloudinary } from '../middleware/upload.js';
import cloudinary from '../config/cloudinary.js';
import { resolveSlug, ensureSlug, ensureSlugs, findByIdOrSlug } from '../utils/slug.js';

/**
 * Create or Update Service.
 * If req.body.id present -> update, else create.
 */
export const createOrUpdateService = async (req, res) => {
    try {
        const {
            id, // optional - if present => update
            serviceName,
            serviceDescription,
            whatIncluded,
            serviceDuration,
            subServices,
            discount,
            isActive,
            slug,
            seoTitle,
            seoDescription,
            seoOgDescription
        } = req.body;

        // Basic validation
        if (!serviceName || !serviceDescription || !serviceDuration) {
            return res.status(400).json({ ok: false, message: 'serviceName, serviceDescription and serviceDuration are required.' });
        }

        // URL slug: sanitized explicit slug, or derived from the name (kept stable on updates).
        const resolvedSlug = await resolveSlug(Service, {
            requestedSlug: slug,
            name: serviceName,
            excludeId: id || null
        });

        const payload = {
            serviceName: serviceName.trim(),
            slug: resolvedSlug,
            serviceDescription,
            whatIncluded: Array.isArray(whatIncluded) ? whatIncluded : (whatIncluded ? [whatIncluded] : []),
            serviceDuration,
            subServices: Array.isArray(subServices) ? subServices : (subServices ? [subServices] : []),
            discount: Number(discount) || 0,
            isActive: isActive !== undefined ? (isActive === true || isActive === 'true') : true,
            seoTitle: String(seoTitle || '').trim(),
            seoDescription: String(seoDescription || '').trim(),
            seoOgDescription: String(seoOgDescription || '').trim()
        };

        if (req.file) {
            const cloudinaryResult = await uploadToCloudinary(req.file.buffer, req.file.originalname);
            payload.imageUrl = cloudinaryResult.secure_url;
            payload.cloudinaryPublicId = cloudinaryResult.public_id;
        }

        let service;
        if (id) {
            // Clean up the replaced image from Cloudinary
            if (req.file) {
                const existing = await Service.findById(id).select('cloudinaryPublicId');
                if (existing?.cloudinaryPublicId) {
                    await cloudinary.uploader.destroy(existing.cloudinaryPublicId).catch(() => undefined);
                }
            }
            service = await Service.findByIdAndUpdate(id, payload, { new: true, runValidators: true });
            if (!service) return res.status(404).json({ ok: false, message: 'Service not found for update.' });
            return res.json({ ok: true, message: 'Service updated', data: service });
        } else {
            service = new Service(payload);
            await service.save();
            return res.status(201).json({ ok: true, message: 'Service created', data: service });
        }
    } catch (err) {
        console.error('createOrUpdateService error', err);
        if (err?.code === 11000) {
            return res.status(409).json({ ok: false, message: 'That URL slug is already in use. Please try another one.' });
        }
        return res.status(500).json({ ok: false, message: 'Server error', error: err.message });
    }
};

export const getServices = async (req, res) => {
    try {
        const { page, limit, skip } = parsePagination(req.query);
        const q = req.query.q || '';
        const sort = req.query.sort || '-createdAt';
        const isActive = req.query.isActive;

        const search = buildSearchQuery(q, ['serviceName', 'serviceDescription', 'whatIncluded']);
        if (isActive !== undefined && isActive !== '') {
            search.isActive = isActive === 'true';
        }

        const [items, total] = await Promise.all([
            Service.find(search).sort(sort).skip(skip).limit(limit),
            Service.countDocuments(search)
        ]);

        // Old records created before slugs existed get one lazily.
        await ensureSlugs(Service, items, 'serviceName');

        return res.json({
            ok: true,
            page,
            limit,
            total,
            pages: Math.ceil(total / limit) || 0,
            data: items
        });
    } catch (err) {
        console.error('getServices error', err);
        return res.status(500).json({ ok: false, message: 'Server error', error: err.message });
    }
};

export const getServiceById = async (req, res) => {
    try {
        // Accepts either the Mongo _id (legacy links) or the SEO slug.
        const { id } = req.params;
        let service = await findByIdOrSlug(Service, id);
        if (!service) return res.status(404).json({ ok: false, message: 'Service not found' });
        service = await ensureSlug(Service, service, 'serviceName');
        return res.json({ ok: true, data: service });
    } catch (err) {
        console.error('getServiceById', err);
        return res.status(500).json({ ok: false, message: 'Server error', error: err.message });
    }
};

export const deleteService = async (req, res) => {
    try {
        const { id } = req.params;
        const service = await Service.findById(id);
        if (!service) return res.status(404).json({ ok: false, message: 'Service not found' });

        if (service.cloudinaryPublicId) {
            await cloudinary.uploader.destroy(service.cloudinaryPublicId).catch(() => undefined);
        }

        await service.deleteOne();
        return res.json({ ok: true, message: 'Service deleted' });
    } catch (err) {
        console.error('deleteService', err);
        return res.status(500).json({ ok: false, message: 'Server error', error: err.message });
    }
};
