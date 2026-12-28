/**
 * URL slug helpers for SEO-friendly detail pages
 * (e.g. /services/hair-spa, /packages/bridal-package).
 */

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

export const slugify = (value) =>
    String(value ?? "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80)
        .replace(/-+$/g, "");

export const isObjectId = (value) => OBJECT_ID_RE.test(String(value || ""));

/**
 * Build a slug from `source` and make sure no other document uses it.
 * Appends -2, -3, ... when the base slug is taken.
 */
export async function generateUniqueSlug(Model, source, excludeId = null) {
    const base = slugify(source) || "item";
    let candidate = base;
    let suffix = 2;
    for (;;) {
        const filter = { slug: candidate };
        if (excludeId) filter._id = { $ne: excludeId };
        const exists = await Model.exists(filter);
        if (!exists) return candidate;
        candidate = `${base}-${suffix}`;
        suffix += 1;
    }
}

/**
 * Decide which slug to save on create/update:
 * - explicit slug from admin -> sanitized + made unique
 * - update without explicit slug -> keep the existing slug (stable URL)
 * - create without explicit slug -> derived from the name
 */
export async function resolveSlug(Model, { requestedSlug, name, excludeId = null }) {
    const requested = slugify(requestedSlug);
    if (requested) return generateUniqueSlug(Model, requested, excludeId);
    if (excludeId) {
        const existing = await Model.findById(excludeId).select("slug");
        if (existing?.slug) return existing.slug;
    }
    return generateUniqueSlug(Model, name, excludeId);
}

/**
 * Backfill a missing slug on a single document (lazy migration for old records).
 */
export async function ensureSlug(Model, doc, nameField) {
    if (!doc) return doc;
    if (doc.slug) return doc;

    const slug = await generateUniqueSlug(Model, doc[nameField], doc._id);
    const updated = await Model.findOneAndUpdate(
        { _id: doc._id, $or: [{ slug: { $exists: false } }, { slug: null }, { slug: "" }] },
        { $set: { slug } },
        { new: true }
    );
    if (updated) return updated;
    return (await Model.findById(doc._id)) || doc;
}

/**
 * Backfill slugs for a list of documents returned by the API.
 */
export async function ensureSlugs(Model, docs, nameField) {
    if (!Array.isArray(docs)) return docs;
    for (const doc of docs) {
        if (!doc || doc.slug) continue;
        const updated = await ensureSlug(Model, doc, nameField);
        if (updated?.slug) doc.slug = updated.slug;
    }
    return docs;
}

/**
 * Find a document by Mongo _id (legacy URLs) or by slug (new SEO URLs).
 */
export async function findByIdOrSlug(Model, idOrSlug) {
    const value = String(idOrSlug || "").trim();
    if (!value) return null;

    let doc = null;
    if (isObjectId(value)) {
        doc = await Model.findById(value);
    }
    if (!doc) {
        const slug = slugify(value);
        if (slug) doc = await Model.findOne({ slug });
    }
    return doc;
}
