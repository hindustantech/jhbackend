import express from "express";
import {
    importBills,
    getAllBills,
    getBillServices,
    exportBills,
    getImportStats,
    deleteBill,
    updateBillStatus,
    getBillReminders,
    exportBillReminders,
    getCustomerInsights,
    getCustomerRanking,
    exportAllRanking
} from "../controllers/bulkImportController.js";
import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorizationMiddleware.js";

const router = express.Router();

router.post("/import", protect, authorize("bills:manage"), importBills);
router.get("/", protect, authorize("bills:manage"), getAllBills);
router.get("/stats", protect, authorize("bills:manage"), getImportStats);
router.get("/services", protect, authorize("bills:manage"), getBillServices);
router.get("/export", protect, authorize("bills:manage"), exportBills);
router.get("/reminders", protect, authorize("bills:manage"), getBillReminders);
router.get("/reminders/export", protect, authorize("bills:manage"), exportBillReminders);
router.delete("/:id", protect, authorize("bills:manage"), deleteBill);
router.patch("/:id/status", protect, authorize("bills:manage"), updateBillStatus);
router.get("/customer/:phone", protect, authorize("customers:manage"), getCustomerInsights);
router.get("/ranking/:type", protect, authorize("ranking:view"), getCustomerRanking);
router.get("/ranking/export/:type", protect, authorize("ranking:view"), exportAllRanking);

export default router;
