import Emp from "../models/empSchema.js";
import User from "../models/User.js";

const EMAIL_REGEX = /^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/;

/**
 * Accepts 9876543210, 09876543210, 919876543210, +919876543210 and
 * returns a single canonical form: +919876543210
 */
const normalizePhone = (phone) => {
    let digits = String(phone || "").replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    return `+91${digits}`;
};

const isValidIndianPhone = (phone) => {
    let digits = String(phone || "").replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    return /^[6-9]\d{9}$/.test(digits);
};

const validateLoginInput = ({ email, password }) => {
    if (email && !EMAIL_REGEX.test(String(email).trim())) {
        return "Please enter a valid email address";
    }
    if (password && String(password).length < 8) {
        return "Password must be at least 8 characters";
    }
    if ((email && !password) || (!email && password)) {
        return "Provide both email and password to create login access";
    }
    return null;
};

const duplicateMessage = (error) => {
    if (error.code !== 11000) return null;
    const field = Object.keys(error.keyPattern || error.keyValue || {})[0];
    if (field === "empId") return "Employee with this Employee ID already exists";
    if (field === "email") return "A user with this email already exists";
    if (field === "mobile") return "A user with this phone number already exists";
    return "Duplicate value. Please check the Employee ID, email and phone number";
};

export const createEmp = async (req, res, next) => {
    let createdEmp = null;
    try {
        const { name, phone, role, specialization, empId, joinDate, email, password, permissions } = req.body;

        if (!name || !String(name).trim()) {
            return res.status(400).json({ ok: false, message: "Name is required" });
        }
        if (!phone || !isValidIndianPhone(phone)) {
            return res.status(400).json({ ok: false, message: "Please provide a valid 10 digit Indian mobile number" });
        }

        const wantsLogin = Boolean(email || password);
        if (wantsLogin) {
            const loginError = validateLoginInput({ email, password });
            if (loginError) return res.status(400).json({ ok: false, message: loginError });
        }

        const normalizedPhone = normalizePhone(phone);
        const cleanEmpId = String(empId || "").trim();

        if (cleanEmpId) {
            const existingEmpId = await Emp.findOne({ empId: cleanEmpId }).select("_id");
            if (existingEmpId) {
                return res.status(409).json({ ok: false, message: "Employee with this Employee ID already exists" });
            }
        }

        if (wantsLogin) {
            const existingUser = await User.findOne({
                $or: [{ email: String(email).trim().toLowerCase() }, { mobile: normalizedPhone }]
            }).select("_id");
            if (existingUser) {
                return res.status(409).json({ ok: false, message: "A user with this email or phone already exists" });
            }
        }

        createdEmp = await Emp.create({
            name: String(name).trim(),
            phone: normalizedPhone,
            role: role || "",
            specialization: specialization || "",
            empId: cleanEmpId || undefined,
            joinDate: joinDate || undefined
        });

        if (wantsLogin) {
            let createdUser = null;
            try {
                createdUser = await User.create({
                    name: String(name).trim(),
                    email: String(email).trim().toLowerCase(),
                    mobile: normalizedPhone,
                    password,
                    role: "employee",
                    permissions: Array.isArray(permissions) ? permissions : []
                });
                createdEmp.userId = createdUser._id;
                await createdEmp.save();
            } catch (userError) {
                // Do not leave a login or employee behind when either half fails.
                if (createdUser) await User.findByIdAndDelete(createdUser._id).catch(() => undefined);
                await Emp.findByIdAndDelete(createdEmp._id).catch(() => undefined);
                throw userError;
            }
        }

        const populated = await Emp.findById(createdEmp._id).populate("userId", "email role permissions");
        return res.status(201).json({ ok: true, message: "Employee created successfully", data: populated });
    } catch (error) {
        const message = duplicateMessage(error);
        if (message) return res.status(409).json({ ok: false, message });
        next(error);
    }
};

export const getAllEmps = async (req, res, next) => {
    try {
        const emps = await Emp.find().populate("userId", "email role permissions").sort({ createdAt: -1 });
        res.json({ ok: true, data: emps });
    } catch (error) {
        next(error);
    }
};

export const getEmpById = async (req, res, next) => {
    try {
        const emp = await Emp.findById(req.params.id).populate("userId", "email role permissions");
        if (!emp) {
            return res.status(404).json({ ok: false, message: "Employee not found" });
        }
        res.json({ ok: true, data: emp });
    } catch (error) {
        next(error);
    }
};

export const updateEmp = async (req, res, next) => {
    let createdLogin = null;
    try {
        const { name, phone, role, specialization, empId, joinDate, email, password, permissions } = req.body;

        const emp = await Emp.findById(req.params.id);
        if (!emp) {
            return res.status(404).json({ ok: false, message: "Employee not found" });
        }

        if (name !== undefined && !String(name).trim()) {
            return res.status(400).json({ ok: false, message: "Name cannot be empty" });
        }
        if (phone !== undefined && !isValidIndianPhone(phone)) {
            return res.status(400).json({ ok: false, message: "Please provide a valid 10 digit Indian mobile number" });
        }

        const normalizedPhone = phone !== undefined ? normalizePhone(phone) : emp.phone;
        const cleanEmpId = empId !== undefined ? String(empId || "").trim() : undefined;

        if (cleanEmpId) {
            const existingEmpId = await Emp.findOne({ empId: cleanEmpId, _id: { $ne: emp._id } }).select("_id");
            if (existingEmpId) {
                return res.status(409).json({ ok: false, message: "Employee with this Employee ID already exists" });
            }
        }

        const user = emp.userId ? await User.findById(emp.userId) : null;

        if (user) {
            const userUpdate = {};
            if (email !== undefined && String(email).trim()) {
                const cleanEmail = String(email).trim().toLowerCase();
                if (!EMAIL_REGEX.test(cleanEmail)) {
                    return res.status(400).json({ ok: false, message: "Please enter a valid email address" });
                }
                const clash = await User.findOne({ email: cleanEmail, _id: { $ne: user._id } }).select("_id");
                if (clash) {
                    return res.status(409).json({ ok: false, message: "A user with this email already exists" });
                }
                userUpdate.email = cleanEmail;
            }
            if (phone !== undefined) {
                const clash = await User.findOne({ mobile: normalizedPhone, _id: { $ne: user._id } }).select("_id");
                if (clash) {
                    return res.status(409).json({ ok: false, message: "A user with this phone number already exists" });
                }
                userUpdate.mobile = normalizedPhone;
            }
            if (password) {
                if (String(password).length < 8) {
                    return res.status(400).json({ ok: false, message: "Password must be at least 8 characters" });
                }
                userUpdate.password = password;
            }
            if (permissions !== undefined) userUpdate.permissions = Array.isArray(permissions) ? permissions : [];
            if (name !== undefined) userUpdate.name = String(name).trim();

            Object.assign(user, userUpdate);
            // save() (not findByIdAndUpdate) so the bcrypt pre-save hook runs.
            await user.save();
        } else if (email || password) {
            const loginError = validateLoginInput({ email, password });
            if (loginError) return res.status(400).json({ ok: false, message: loginError });

            const cleanEmail = String(email).trim().toLowerCase();
            const clash = await User.findOne({
                $or: [{ email: cleanEmail }, { mobile: normalizedPhone }]
            }).select("_id");
            if (clash) {
                return res.status(409).json({ ok: false, message: "A user with this email or phone already exists" });
            }

            const newUser = await User.create({
                name: String(name || emp.name).trim(),
                email: cleanEmail,
                mobile: normalizedPhone,
                password,
                role: "employee",
                permissions: Array.isArray(permissions) ? permissions : []
            });
            createdLogin = newUser;
            emp.userId = newUser._id;
        }

        if (name !== undefined) emp.name = String(name).trim();
        if (phone !== undefined) emp.phone = normalizedPhone;
        if (role !== undefined) emp.role = role;
        if (specialization !== undefined) emp.specialization = specialization;
        if (empId !== undefined) emp.empId = cleanEmpId || undefined;
        if (joinDate !== undefined) emp.joinDate = joinDate || undefined;

        await emp.save();

        const populated = await Emp.findById(emp._id).populate("userId", "email role permissions");
        res.json({ ok: true, message: "Employee updated successfully", data: populated });
    } catch (error) {
        if (createdLogin) await User.findByIdAndDelete(createdLogin._id).catch(() => undefined);
        const message = duplicateMessage(error);
        if (message) return res.status(409).json({ ok: false, message });
        next(error);
    }
};

export const deleteEmp = async (req, res, next) => {
    try {
        const emp = await Emp.findByIdAndDelete(req.params.id);
        if (!emp) {
            return res.status(404).json({ ok: false, message: "Employee not found" });
        }

        if (emp.userId) {
            await User.findByIdAndDelete(emp.userId);
        }

        res.json({ ok: true, message: "Employee deleted successfully" });
    } catch (error) {
        next(error);
    }
};
