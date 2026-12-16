
import express from "express";
import helmet from "helmet";
import cors from "cors";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import mongoose from "mongoose";
import authRoutes from "./routes/authRoutes.js";
import { connectDB } from "./config/db.js";
import { errorHandler } from "./middleware/errorMiddleware.js";
import { logger } from "./config/logger.js";
import bodyParser from "body-parser";   // <-- Add this

import serviceRoutes from './routes/serviceRoutes.js';
import packageRoutes from './routes/packageRoutes.js';
import categoryRoutes from './routes/categoryRoutes.js';
import gallaryroute from './routes/galleryRoutes.js'
import bookingroute from './routes/bookingRoutes.js'
import chatbotRoutes from './routes/chatbotRoutes.js'
import offerRoutes from './routes/offerRoutes.js'
import reviewRoutes from './routes/reviewRoutes.js'
import empRoutes from './routes/empRoutes.js'
import billRoutes from './routes/bulkImportRoutes.js'
import reminderRoutes from './routes/reminderRoutes.js'
dotenv.config();
const app = express();
const PORT = process.env.PORT || 3000;




app.use(express.json({ limit: '50mb' })); // For JSON payloads
app.use(express.urlencoded({ extended: true, limit: '50mb' })); // For URL-encoded

// If using body-parser directly
app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

app.use(helmet());
app.use(cors());
app.use(morgan("combined", { stream: { write: (message) => logger.info(message.trim()) } }));
app.use(express.json());

const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
});
app.use("/api", limiter);

app.use("/api/auth", authRoutes);
app.use('/api/services', serviceRoutes);
app.use('/api/packages', packageRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/gallaryroute', gallaryroute);
app.use('/api/bookingroute', bookingroute);
app.use('/api/chatbot', chatbotRoutes);
app.use('/api/offers', offerRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/emp', empRoutes);
app.use('/api/bills', billRoutes);
app.use('/api/reminders', reminderRoutes);

app.get("/", (req, res) => {
    res.send("jh Website is running......................Rupesh....");
});

app.use(errorHandler);

const startServer = async () => {
    try {
        await connectDB();
        app.listen(PORT, () => {
            logger.info(`Server is running on port ${PORT} in ${process.env.NODE_ENV} mode Rupwe`);
        });
    } catch (error) {
        logger.error("Failed to start server:", error);
        process.exit(1);
    }
};

startServer();
