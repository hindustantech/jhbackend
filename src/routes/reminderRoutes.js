import express from "express";
import {
    listReminders,
    getActiveReminderOptions,
    createReminder,
    updateReminder,
    deleteReminder,
    importReminders
} from "../controllers/reminderController.js";
import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorizationMiddleware.js";

const router = express.Router();

router.get("/", protect, authorize("bills:manage"), listReminders);
router.get("/active", protect, authorize("bills:manage"), getActiveReminderOptions);
router.post("/", protect, authorize("bills:manage"), createReminder);
router.post("/import", protect, authorize("bills:manage"), importReminders);
router.put("/:id", protect, authorize("bills:manage"), updateReminder);
router.delete("/:id", protect, authorize("bills:manage"), deleteReminder);

export default router;
