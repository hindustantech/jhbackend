import {
    normalizeServiceKey,
    compactServiceKey,
    serviceSimilarity,
    getServiceMatchThreshold,
    findBestServiceMatch,
    reminderServiceKey
} from "../services/reminderService.js";

const ORIGINAL_THRESHOLD = process.env.SERVICE_MATCH_THRESHOLD;

beforeEach(() => {
    delete process.env.SERVICE_MATCH_THRESHOLD;
});

afterAll(() => {
    if (ORIGINAL_THRESHOLD === undefined) delete process.env.SERVICE_MATCH_THRESHOLD;
    else process.env.SERVICE_MATCH_THRESHOLD = ORIGINAL_THRESHOLD;
});

describe("normalizeServiceKey", () => {
    it("treats all listed punctuation as spaces", () => {
        const variants = [
            "Hair Cut- Men",
            "Hair Cut– Men",
            "Hair Cut— Men",
            "Hair Cut_ Men",
            "Hair Cut. Men",
            "Hair Cut, Men",
            "Hair Cut/ Men",
            "Hair Cut & Men",
            "Hair Cut (Men)",
            "Hair Cut 'Men'"
        ];
        for (const variant of variants) {
            expect(normalizeServiceKey(variant)).toBe("hair cut men");
        }
    });

    it("removes filler words", () => {
        expect(normalizeServiceKey("Hair Cut for Men")).toBe("hair cut men");
        expect(normalizeServiceKey("Hair Cut for the Men")).toBe("hair cut men");
        expect(normalizeServiceKey("Spa & Massage")).toBe("spa massage");
        expect(normalizeServiceKey("Spa and Massage")).toBe("spa massage");
        expect(normalizeServiceKey("Oil with Head Massage")).toBe("oil head massage");
        expect(normalizeServiceKey("Haircut to Style")).toBe("haircut style");
    });

    it("keeps names made only of filler words", () => {
        expect(normalizeServiceKey("The And")).toBe("the and");
    });

    it("collapses spaces, lowercases and strips diacritics", () => {
        expect(normalizeServiceKey("  HAIR   Cut  ")).toBe("hair cut");
        expect(normalizeServiceKey("Café")).toBe("cafe");
    });

    it("compact key removes spaces", () => {
        expect(compactServiceKey("Hair cut Men")).toBe("haircutmen");
        expect(compactServiceKey("Haircut Men")).toBe("haircutmen");
        expect(compactServiceKey("  ")).toBe("");
    });

    it("reminderServiceKey prefers serviceName", () => {
        expect(
            reminderServiceKey({ serviceName: "Hair Cut for Men", serviceKey: "old-key" })
        ).toBe("hair cut men");
        expect(reminderServiceKey({ serviceKey: "hair-cut" })).toBe("hair cut");
    });
});

describe("serviceSimilarity and threshold", () => {
    it("scores punctuation/case/space variants as 100%", () => {
        expect(serviceSimilarity("Hair Cut- Men", "Hair cut Men")).toBe(1);
        expect(serviceSimilarity("Spa & Massage", "Spa and Massage")).toBe(1);
    });

    it("returns fuzzy similarity for spelling variants", () => {
        expect(serviceSimilarity("Hair Colour", "Hair Color")).toBeGreaterThanOrEqual(0.9);
        expect(serviceSimilarity("Haircut Men", "Hair Cut Men")).toBe(1);
    });

    it("parses and clamps SERVICE_MATCH_THRESHOLD to 90%-95%", () => {
        delete process.env.SERVICE_MATCH_THRESHOLD;
        expect(getServiceMatchThreshold()).toBe(0.9);

        process.env.SERVICE_MATCH_THRESHOLD = "0.92";
        expect(getServiceMatchThreshold()).toBeCloseTo(0.92);

        process.env.SERVICE_MATCH_THRESHOLD = "93";
        expect(getServiceMatchThreshold()).toBeCloseTo(0.93);

        process.env.SERVICE_MATCH_THRESHOLD = "80";
        expect(getServiceMatchThreshold()).toBe(0.9);

        process.env.SERVICE_MATCH_THRESHOLD = "99";
        expect(getServiceMatchThreshold()).toBe(0.95);
    });
});

describe("findBestServiceMatch", () => {
    const reminders = [
        { _id: "1", serviceName: "Hair Cut Men", serviceKey: "hair cut men" },
        { _id: "2", serviceName: "Hair Color", serviceKey: "hair color" },
        { _id: "3", serviceName: "Spa Massage", serviceKey: "spa massage" }
    ];

    it("matches punctuation / filler-word variants exactly", () => {
        expect(findBestServiceMatch("Hair Cut- Men", reminders)).toMatchObject({
            reminder: reminders[0],
            matchType: "exact",
            similarity: 1
        });
        expect(findBestServiceMatch("Hair Cut for Men", reminders)?.reminder).toBe(reminders[0]);
        expect(findBestServiceMatch("The Spa & Massage", reminders)?.reminder).toBe(reminders[2]);
    });

    it("matches space-less variants by compact key", () => {
        expect(findBestServiceMatch("Haircut Men", reminders)).toMatchObject({
            reminder: reminders[0],
            matchType: "compact",
            similarity: 1
        });
    });

    it("matches fuzzy spelling variants at >= 90%", () => {
        const match = findBestServiceMatch("Hair Colour", reminders);
        expect(match?.reminder).toBe(reminders[1]);
        expect(match?.matchType).toBe("fuzzy");
        expect(match?.similarity).toBeGreaterThanOrEqual(0.9);
    });

    it("respects a higher configured threshold", () => {
        process.env.SERVICE_MATCH_THRESHOLD = "95";
        expect(findBestServiceMatch("Hair Colour", reminders)).toBeNull();
        // Compact/exact still match at any threshold.
        expect(findBestServiceMatch("Haircut Men", reminders)?.matchType).toBe("compact");
    });

    it("does not fuzzy match short names or different first letters", () => {
        expect(findBestServiceMatch("Cut", [{ serviceName: "Cuts" }])).toBeNull();
        expect(
            findBestServiceMatch("Wair Cut Men", reminders)
        ).toBeNull();
    });

    it("returns null for empty names, empty reminder list or no match", () => {
        expect(findBestServiceMatch("", reminders)).toBeNull();
        expect(findBestServiceMatch("Hair Cut Men", [])).toBeNull();
        expect(findBestServiceMatch("Beard Trim", reminders)).toBeNull();
    });
});
