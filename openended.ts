import "dotenv/config";
import express, { Request, Response } from "express";
import mysql, { RowDataPacket, ResultSetHeader } from "mysql2/promise";

const app = express();
app.use(express.json());

// 1. DATABASE CONNECTION
const db = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true,
    decimalNumbers: true,
    allowPublicKeyRetrieval: true
});

// 2. TYPES + ERROR HELPER
class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

interface Medicine {
    id: number;
    name: string;
    category: string;
    price: number;
    quantity: number;
    expiryDate: string;
}

interface Category extends RowDataPacket {
    category_id: number;
    category_name: string;
}

interface MedicineRow extends RowDataPacket {
    id: number;
    name: string;
    category: string;
    price: number;
    quantity: number;
    expiryDate: string;
}

interface Supplier {
    supplier_id: number;
    name: string;
    phone: string | null;
}

interface SupplierRow extends RowDataPacket, Supplier {}

interface SupplierMedicineRow extends RowDataPacket {
    supplier_id: number;
    supplier_name: string;
    medicine_id: number;
    medicine_name: string;
    supply_price: number;
}

interface TransactionRow extends RowDataPacket {
    transaction_id: number;
    medicine_id: number;
    medicine_name: string;
    transaction_type: "IN" | "OUT" | "ADJUSTMENT";
    quantity: number;
    transaction_date: string;
    remarks: string | null;
}

function validId(id: number, label: string): void {
    if (!Number.isInteger(id) || id <= 0) {
        throw new HttpError(400, "Invalid " + label + " ID!");
    }
}

// Categories are read from the category table, not hard-coded in the page.
async function getCategories(): Promise<Category[]> {
    const [rows] = await db.query<Category[]>(
        "SELECT category_id, category_name FROM category ORDER BY category_name"
    );
    return rows;
}

// 3. MEDICINES
async function getMedicines(): Promise<Medicine[]> {
    const [rows] = await db.query<MedicineRow[]>(
        `SELECT m.id, m.name, c.category_name AS category, m.price, m.quantity,
         DATE_FORMAT(m.expiryDate, '%Y-%m-%d') AS expiryDate
         FROM medicines m
         LEFT JOIN category c ON c.category_id = m.category_id
         ORDER BY m.id DESC`
    );

    return rows.map(row => ({
        id: row.id,
        name: row.name,
        category: row.category,
        price: Number(row.price),
        quantity: Number(row.quantity),
        expiryDate: row.expiryDate
    }));
}

async function addMedicine(data: Medicine): Promise<Medicine> {
    if (
        typeof data.name !== "string" || !data.name.trim() ||
        typeof data.category !== "string" || !data.category.trim()
    ) {
        throw new HttpError(400, "Please enter all medicine details!");
    }

    if (
        !Number.isFinite(data.price) || data.price <= 0 ||
        !Number.isInteger(data.quantity) || data.quantity < 0
    ) {
        throw new HttpError(400, "Invalid price or quantity!");
    }

    if (
        typeof data.expiryDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(data.expiryDate)
    ) {
        throw new HttpError(400, "Please enter a valid expiry date!");
    }

    const date = new Date(data.expiryDate + "T00:00:00");
    if (
        Number.isNaN(date.getTime()) ||
        date.getFullYear() !== Number(data.expiryDate.slice(0, 4)) ||
        date.getMonth() + 1 !== Number(data.expiryDate.slice(5, 7)) ||
        date.getDate() !== Number(data.expiryDate.slice(8, 10))
    ) {
        throw new HttpError(400, "Invalid expiry date!");
    }

    const name = data.name.trim();
    const category = data.category.trim();

    const [existing] = await db.execute<RowDataPacket[]>(
        "SELECT id FROM medicines WHERE LOWER(name) = LOWER(?) LIMIT 1",
        [name]
    );

    const [categoryRows] = await db.execute<Category[]>(
        "SELECT category_id, category_name FROM category WHERE category_name = ? LIMIT 1",
        [category]
    );
    if (categoryRows.length === 0) {
        throw new HttpError(400, "Please select a category available in the category table!");
    }
    const categoryId = categoryRows[0].category_id;

    if (existing.length > 0) {
        throw new HttpError(409, "Medicine already exists!");
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        const [result] = await conn.execute<ResultSetHeader>(
            `INSERT INTO medicines
             (name, category, category_id, price, quantity, expiryDate)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [name, category, categoryId, data.price, data.quantity, data.expiryDate]
        );

        if (data.quantity > 0) {
            await conn.execute(
                `INSERT INTO stock_transaction
                 (medicine_id, transaction_type, quantity, remarks)
                 VALUES (?, 'IN', ?, 'Initial stock')`,
                [result.insertId, data.quantity]
            );
        }

        await conn.commit();

        return {
            id: result.insertId,
            name,
            category,
            price: data.price,
            quantity: data.quantity,
            expiryDate: data.expiryDate
        };
    } catch (error) {
        await conn.rollback();
        if ((error as { code?: string }).code === "ER_DUP_ENTRY") {
            throw new HttpError(409, "Medicine already exists!");
        }
        throw error;
    } finally {
        conn.release();
    }
}

async function deleteMedicine(id: number): Promise<void> {
    validId(id, "medicine");
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();
        await conn.execute("DELETE FROM stock_transaction WHERE medicine_id = ?", [id]);
        await conn.execute("DELETE FROM supplier_medicine WHERE medicine_id = ?", [id]);

        const [result] = await conn.execute<ResultSetHeader>(
            "DELETE FROM medicines WHERE id = ?",
            [id]
        );

        if (result.affectedRows === 0) {
            throw new HttpError(404, "Medicine not found!");
        }

        await conn.commit();
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

// 4. STOCK MANAGEMENT
async function changeStock(
    medicineId: number,
    type: string,
    quantity: number,
    remarks: string
): Promise<number> {
    validId(medicineId, "medicine");

    if (!["IN", "OUT", "ADJUSTMENT"].includes(type)) {
        throw new HttpError(400, "Invalid transaction type!");
    }

    if (!Number.isInteger(quantity) || quantity === 0) {
        throw new HttpError(400, "Quantity must be a non-zero whole number!");
    }

    if (quantity < 0) {
        throw new HttpError(400, "Quantity must be positive. For ADJUSTMENT, enter the new total stock count!");
    }

    const cleanRemarks =
        typeof remarks === "string" ? remarks.trim().slice(0, 255) : "";

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        const [rows] = await conn.execute<RowDataPacket[]>(
            "SELECT quantity FROM medicines WHERE id = ? FOR UPDATE",
            [medicineId]
        );

        if (rows.length === 0) {
            throw new HttpError(404, "Medicine not found!");
        }

        const current = Number(rows[0].quantity);
        // ADJUSTMENT means set the stock to the entered physical count.
        const newQuantity = type === "ADJUSTMENT"
            ? quantity
            : current + (type === "OUT" ? -quantity : quantity);

        if (newQuantity < 0) {
            throw new HttpError(400, "Not enough stock! Available: " + current);
        }

        await conn.execute(
            "UPDATE medicines SET quantity = ? WHERE id = ?",
            [newQuantity, medicineId]
        );

        await conn.execute(
            `INSERT INTO stock_transaction
             (medicine_id, transaction_type, quantity, remarks)
             VALUES (?, ?, ?, ?)`,
            [medicineId, type, quantity, cleanRemarks || null]
        );

        await conn.commit();
        return newQuantity;
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

async function getTransactions(): Promise<TransactionRow[]> {
    const [rows] = await db.query<TransactionRow[]>(
        `SELECT t.transaction_id, t.medicine_id, m.name AS medicine_name,
                t.transaction_type, t.quantity, t.transaction_date, t.remarks
         FROM stock_transaction t
         JOIN medicines m ON m.id = t.medicine_id
         ORDER BY t.transaction_id DESC
         LIMIT 50`
    );
    return rows;
}

// 5. SUPPLIERS
async function getSuppliers(): Promise<Supplier[]> {
    const [rows] = await db.query<SupplierRow[]>(
        "SELECT supplier_id, supplier_name AS name, phone FROM suppliers ORDER BY supplier_name"
    );
    return rows;
}

async function addSupplier(name: string, phone: string): Promise<Supplier> {
    if (typeof name !== "string" || !name.trim()) {
        throw new HttpError(400, "Please enter the supplier name!");
    }

    const cleanName = name.trim();
    const cleanPhone =
        typeof phone === "string" && phone.trim() ? phone.trim() : null;

    const [existing] = await db.execute<RowDataPacket[]>(
        "SELECT supplier_id FROM suppliers WHERE LOWER(supplier_name) = LOWER(?) LIMIT 1",
        [cleanName]
    );

    if (existing.length > 0) {
        throw new HttpError(409, "Supplier already exists!");
    }

    const [result] = await db.execute<ResultSetHeader>(
        "INSERT INTO suppliers (supplier_name, phone) VALUES (?, ?)",
        [cleanName, cleanPhone]
    );

    return {
        supplier_id: result.insertId,
        name: cleanName,
        phone: cleanPhone
    };
}

async function getSupplierMedicines(): Promise<SupplierMedicineRow[]> {
    const [rows] = await db.query<SupplierMedicineRow[]>(
        `SELECT sm.supplier_id, s.supplier_name AS supplier_name,
                sm.medicine_id, m.name AS medicine_name, sm.supply_price
         FROM supplier_medicine sm
         JOIN suppliers s ON s.supplier_id = sm.supplier_id
         JOIN medicines m ON m.id = sm.medicine_id
         ORDER BY s.supplier_name, m.name`
    );

    return rows.map(r => ({
        ...r,
        supply_price: Number(r.supply_price)
    })) as SupplierMedicineRow[];
}

async function linkSupplierMedicine(
    supplierId: number,
    medicineId: number,
    supplyPrice: number
): Promise<void> {
    validId(supplierId, "supplier");
    validId(medicineId, "medicine");

    if (!Number.isFinite(supplyPrice) || supplyPrice <= 0) {
        throw new HttpError(400, "Invalid supply price!");
    }

    try {
        await db.execute(
            `INSERT INTO supplier_medicine
             (supplier_id, medicine_id, supply_price)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE supply_price = VALUES(supply_price)`,
            [supplierId, medicineId, supplyPrice]
        );
    } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "ER_NO_REFERENCED_ROW_2" || code === "ER_NO_REFERENCED_ROW") {
            throw new HttpError(404, "Supplier or medicine not found!");
        }
        throw error;
    }
}

// 6. FRONTEND
const page = `
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>MediStock | Smart Pharmacy Management</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700;800&family=Outfit:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.2/css/all.min.css">

<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#080e1b;--panel:#101a2d;--panel2:#142139;--text:#f1f5ff;--muted:#8c9bb5;--cyan:#43e3d0;--blue:#5b8cff;--border:rgba(255,255,255,.08);--green:#39d6a4;--red:#ff6681;--yellow:#ffc66d}
html{scroll-behavior:smooth}
body{font-family:'DM Sans',sans-serif;background:var(--bg);color:var(--text);overflow-x:hidden}
button,input,select{font:inherit}
button{cursor:pointer;border:0}
body:before{content:"";position:fixed;inset:0;z-index:-2;background:radial-gradient(ellipse at 10% 10%,rgba(51,116,255,.13),transparent 38%),radial-gradient(ellipse at 90% 30%,rgba(46,224,197,.09),transparent 35%),#080e1b}
body:after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;opacity:.12;background-image:radial-gradient(#fff .6px,transparent .6px);background-size:27px 27px}
.navbar{height:76px;display:flex;align-items:center;justify-content:space-between;padding:0 6%;border-bottom:1px solid var(--border);background:rgba(8,14,27,.82);backdrop-filter:blur(20px);position:sticky;top:0;z-index:100}
.brand{display:flex;align-items:center;gap:12px;font-family:Outfit,sans-serif;font-size:23px;font-weight:800;letter-spacing:-1px;color:var(--text);text-decoration:none}
.brand span{color:var(--cyan)}
.brand-icon{width:42px;height:42px;border-radius:13px;display:grid;place-items:center;color:#061b24;background:linear-gradient(135deg,#42e8d0,#62a2ff);box-shadow:0 0 25px #43e3d044;font-size:20px}
.nav-links{display:flex;align-items:center;gap:25px;color:#9eacc4;font-size:13px;font-weight:600}
.nav-links a{color:inherit;text-decoration:none;transition:.2s}
.nav-links a:hover{color:var(--cyan)}
.nav-actions{display:flex;align-items:center;gap:12px}
.live{display:flex;align-items:center;gap:8px;color:var(--green);font-size:11px;font-weight:700}
.dot{width:7px;height:7px;background:var(--green);border-radius:50%;box-shadow:0 0 12px var(--green);animation:pulse 1.5s infinite}
.primary{padding:12px 20px;border-radius:10px;background:linear-gradient(110deg,#36d9c3,#4f9cff);color:#061b24;font-weight:800;font-size:13px;box-shadow:0 5px 24px #38d9c333;transition:.25s}
.primary:hover{transform:translateY(-3px);box-shadow:0 10px 30px #38d9c355}
.secondary{background:#192740;color:white;border:1px solid var(--border);padding:12px 19px;border-radius:10px;font-size:13px;font-weight:700;transition:.2s}
.secondary:hover{background:#243651}
.hero{min-height:490px;display:grid;grid-template-columns:1.15fr .85fr;align-items:center;gap:50px;padding:70px 8%;position:relative;overflow:hidden}
.hero-content{animation:slideUp .8s ease both}
.eyebrow{display:inline-flex;align-items:center;gap:9px;border:1px solid #43e3d044;color:var(--cyan);background:#43e3d00c;padding:9px 14px;border-radius:30px;font-size:11px;font-weight:800;letter-spacing:1px;margin-bottom:24px}
.hero h1{font-family:Outfit,sans-serif;font-size:clamp(42px,5vw,68px);line-height:1.08;letter-spacing:-2.8px;max-width:650px}
.gradient-text{background:linear-gradient(100deg,#43e3d0,#6699ff 65%,#b28aff);background-clip:text;-webkit-background-clip:text;color:transparent}
.hero p{color:var(--muted);font-size:15px;line-height:1.9;max-width:520px;margin:23px 0 29px}
.hero-buttons{display:flex;gap:13px;flex-wrap:wrap}
.hero-art{display:grid;place-items:center;position:relative;min-height:330px;animation:float 5s ease-in-out infinite}
.orbit{position:absolute;width:310px;height:310px;border:1px solid #43e3d033;border-radius:50%;animation:spin 18s linear infinite}
.orbit:before,.orbit:after{content:"";position:absolute;width:12px;height:12px;border-radius:50%;background:var(--cyan);box-shadow:0 0 20px var(--cyan)}
.orbit:before{top:28px;left:60px}.orbit:after{bottom:38px;right:40px;background:#789cff}
.hero-medical{width:210px;height:210px;border-radius:48px;display:grid;place-items:center;font-size:95px;color:var(--cyan);background:linear-gradient(145deg,#152c45,#0c172b);border:1px solid #43e3d055;box-shadow:0 0 80px #43e3d01c,inset 0 0 35px #43e3d00c}
.float-card{position:absolute;background:#15243a;border:1px solid var(--border);border-radius:13px;padding:13px 16px;box-shadow:0 15px 40px #0005;font-size:12px;animation:float 4s ease-in-out infinite}
.float-card strong{display:block;margin-bottom:4px}.float-card small{color:var(--muted)}
.fc1{top:25px;right:0}.fc2{bottom:28px;left:0;animation-delay:1s}
.main{max-width:1440px;margin:auto;padding:35px 6% 80px;scroll-margin-top:90px}
.section-heading{display:flex;align-items:center;justify-content:space-between;gap:15px;margin-bottom:25px}
.section-heading h2{font-family:Outfit,sans-serif;font-size:25px;letter-spacing:-.5px}
.section-heading p{color:var(--muted);font-size:12px;margin-top:6px}
.overline{color:var(--cyan);font-size:10px;font-weight:800;letter-spacing:2px;margin-bottom:9px}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-bottom:35px}
.card{background:linear-gradient(145deg,#142139,#101a2c);border:1px solid var(--border);border-radius:17px;padding:23px;position:relative;overflow:hidden;transition:.3s}
.card:hover{transform:translateY(-5px);border-color:#43e3d055;box-shadow:0 15px 35px #0003}
.card:after{content:"";position:absolute;width:120px;height:120px;border-radius:50%;right:-55px;top:-55px;background:#43e3d00c}
.stat-top{display:flex;justify-content:space-between;align-items:center;color:var(--muted);font-size:12px;font-weight:600}
.stat-icon{width:42px;height:42px;border-radius:12px;display:grid;place-items:center;background:#43e3d015;color:var(--cyan);font-size:17px}
.card h2{font-family:Outfit,sans-serif;font-size:34px;margin:19px 0 5px}
.card small{color:var(--muted);font-size:11px}
.content{background:rgba(16,26,45,.9);border:1px solid var(--border);border-radius:18px;padding:25px;margin-bottom:24px;scroll-margin-top:95px;box-shadow:0 15px 45px #0002}
.top{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:15px;margin-bottom:22px}
.top h2{font-family:Outfit,sans-serif;font-size:20px}
.top p{color:var(--muted);font-size:12px;margin-top:7px}
.search{position:relative}
.search i{position:absolute;left:14px;top:14px;color:var(--muted)}
input,select{background:#0b1425;color:var(--text);border:1px solid #293950;border-radius:9px;padding:12px 14px;outline:none;min-height:43px;font-size:12px;transition:.2s}
input:focus,select:focus{border-color:var(--cyan);box-shadow:0 0 0 3px #43e3d014}
input::placeholder{color:#73839c}
.search input{padding-left:39px;width:280px}
.form{background:#0c1729;border:1px solid var(--border);border-radius:13px;padding:21px;margin-bottom:22px;animation:slideUp .35s ease}
.form h3{font-size:14px;margin-bottom:16px}
.form input,.form select{margin:5px;min-width:155px}
.form label{color:var(--muted);font-size:11px;margin-left:8px}
.table-wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;min-width:720px}
th{color:#8e9cb3;font-size:10px;letter-spacing:.7px;text-transform:uppercase;text-align:left;padding:15px 12px;background:#142139}
th:first-child{border-radius:8px 0 0 8px}th:last-child{border-radius:0 8px 8px 0}
td{padding:15px 12px;border-bottom:1px solid var(--border);font-size:12px;color:#d7e1f3}
tbody tr{transition:.2s}tbody tr:hover{background:#1b2c45}tbody tr:last-child td{border-bottom:0}
.status{display:inline-block;padding:6px 10px;border-radius:20px;background:#143b36;color:#53e7b5;font-size:10px;font-weight:800;white-space:nowrap}
.low{background:#482333;color:#ff8297}.warn{background:#49371c;color:#ffd080}
.delete{background:#402131;color:#ff8297;padding:8px 12px;border-radius:7px;font-size:11px;font-weight:700;transition:.2s}
.delete:hover{background:#713047}
.msg{min-height:20px;margin:13px 0;font-size:12px;font-weight:700}
.two-grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.subheading{font-size:13px;margin-bottom:13px}
.empty{text-align:center;color:var(--muted);padding:25px}
footer{border-top:1px solid var(--border);padding:27px 6%;display:flex;justify-content:space-between;align-items:center;color:var(--muted);font-size:11px;gap:15px;flex-wrap:wrap}
@keyframes slideUp{from{opacity:0;transform:translateY(25px)}to{opacity:1;transform:translateY(0)}}
@keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-13px)}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes pulse{50%{opacity:.4;box-shadow:0 0 2px var(--green)}}
.reveal{opacity:0;transform:translateY(20px);transition:opacity .65s ease,transform .65s ease}
.reveal.visible{opacity:1;transform:translateY(0)}
@media(max-width:850px){.hero{grid-template-columns:1fr;text-align:center;padding:55px 7%}.hero p{margin-left:auto;margin-right:auto}.hero-buttons{justify-content:center}.hero-art{min-height:280px}.nav-links{display:none}.two-grid{grid-template-columns:1fr}}
@media(max-width:600px){.navbar{padding:0 4%;height:65px}.brand{font-size:19px}.nav-actions .live{display:none}.hero h1{font-size:43px}.hero{padding:48px 6%}.hero-art{transform:scale(.85)}.main{padding:25px 4% 55px}.stats{grid-template-columns:1fr;gap:12px}.content{padding:17px}.section-heading h2{font-size:21px}.search input{width:100%}.top{align-items:flex-start}footer{padding:25px 5%}}

/* --- MediStock / editorial operations system --- */
@import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=Manrope:wght@400;500;600;700;800&family=Newsreader:opsz,wght@6..72,500;6..72,600&display=swap');
:root{
 --bg:#f3f2ed;--panel:#fffefa;--panel2:#ebeae4;--text:#17231f;--muted:#737b73;
 --cyan:#176b55;--blue:#315d75;--border:#dcded6;--green:#176b55;--red:#b44a42;--yellow:#a36a1d;
 --ink:#17231f;--paper:#fffefa;--line:#dcded6;--soft:#e8eee9;
}
html{scroll-behavior:smooth;scroll-padding-top:92px}
body{font-family:Manrope,sans-serif;background:var(--bg);color:var(--ink);letter-spacing:-.015em}
body:before{background:linear-gradient(115deg,#f3f2ed 0%,#f0f1eb 55%,#e9eee8 100%)}
body:after{opacity:.18;background-image:linear-gradient(rgba(23,35,31,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(23,35,31,.035) 1px,transparent 1px);background-size:36px 36px}
.navbar{height:78px;padding:0 max(5vw,calc((100vw - 1360px)/2));background:rgba(243,242,237,.9);border-bottom:1px solid var(--line);backdrop-filter:blur(16px)}
.brand{font-family:Manrope,sans-serif;font-size:19px;font-weight:800;letter-spacing:-1.1px;color:var(--ink);gap:10px}
.brand span{color:var(--green)}
.brand-icon{width:36px;height:36px;border-radius:9px;background:var(--ink);color:#f6f4ed;box-shadow:none;font-size:15px}
.nav-links{gap:29px;color:#626d65;font-size:11px;letter-spacing:.02em}
.nav-links a{position:relative;padding:8px 0}
.nav-links a:hover{color:var(--green)}
.nav-links a:after{content:"";position:absolute;left:0;bottom:1px;width:0;height:1px;background:var(--green);transition:width .25s}
.nav-links a:hover:after{width:100%}
.live{color:var(--green);font-family:"DM Mono",monospace;font-size:9px;letter-spacing:.08em}
.dot{width:6px;height:6px;box-shadow:none;animation:none}
.primary{background:var(--ink);color:#fffefa;border:1px solid var(--ink);border-radius:5px;padding:12px 17px;font-size:11px;font-weight:700;letter-spacing:.01em;box-shadow:none;transition:background .2s,color .2s,transform .2s}
.primary:hover{background:var(--green);border-color:var(--green);color:white;transform:translateY(-1px);box-shadow:none}
.secondary{background:transparent;color:var(--ink);border:1px solid #aeb7ad;border-radius:5px;padding:12px 17px;font-size:11px;font-weight:700}
.secondary:hover{background:#e6ebe5;border-color:var(--green)}
.hero{max-width:1440px;min-height:490px;margin:auto;padding:74px 7% 72px;grid-template-columns:1.08fr .92fr;gap:70px}
.hero-content{animation:slideUp .65s cubic-bezier(.2,.7,.2,1) both}
.eyebrow{border:0;border-radius:0;padding:0;background:none;color:var(--green);font-family:"DM Mono",monospace;font-size:10px;letter-spacing:.12em;margin-bottom:25px}
.eyebrow i{font-size:13px}
.hero h1{font-family:Newsreader,Georgia,serif;font-size:clamp(54px,6.2vw,84px);font-weight:500;line-height:.98;letter-spacing:-.055em;max-width:680px}
.gradient-text{background:none;color:var(--green)}
.hero p{color:#68736b;font-size:13px;line-height:1.95;max-width:465px;margin:25px 0 28px}
.hero-art{min-height:340px;animation:none}
.orbit{width:300px;height:300px;border:1px solid #a9b9ad;border-radius:50%;animation:spin 45s linear infinite}
.orbit:before,.orbit:after{width:7px;height:7px;box-shadow:none}
.orbit:before{background:var(--green)}.orbit:after{background:#b77b3d}
.hero-medical{width:220px;height:220px;border-radius:50%;font-size:72px;color:var(--green);background:#e4ebe4;border:1px solid #c8d5c9;box-shadow:inset 0 0 0 12px rgba(255,255,255,.28),0 18px 60px rgba(23,35,31,.08)}
.float-card{background:var(--paper);border:1px solid var(--line);border-radius:4px;padding:13px 16px;box-shadow:0 10px 28px rgba(23,35,31,.07);font-size:10px;color:var(--ink);animation:float 7s ease-in-out infinite}
.float-card strong{font-size:10px;font-weight:800;letter-spacing:.01em}
.float-card strong i{color:var(--green)!important}
.float-card small{color:var(--muted);font-size:9px}
.fc1{top:20px;right:-4px}.fc2{bottom:25px;left:-5px}
.main{max-width:1440px;padding:24px 7% 85px}
.section-heading{padding:25px 0 18px;border-top:1px solid #cfd4cb;margin-bottom:18px}
.overline{font-family:"DM Mono",monospace;color:var(--green);font-size:9px;letter-spacing:.14em;margin-bottom:10px}
.section-heading h2,.top h2{font-family:Newsreader,Georgia,serif;font-weight:500;letter-spacing:-.035em}
.section-heading h2{font-size:34px}
.section-heading p,.top p{color:#747d75;font-size:11px}
.stats{grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:28px}
.card{background:var(--paper);border:1px solid var(--line);border-radius:5px;padding:20px 22px;box-shadow:0 3px 12px rgba(23,35,31,.025);transition:border-color .2s,transform .2s}
.card:hover{transform:translateY(-2px);border-color:#9aafa0;box-shadow:0 8px 22px rgba(23,35,31,.06)}
.card:after{display:none}
.stat-top{color:#69756c;font-size:10px;letter-spacing:.015em}
.stat-icon{width:34px;height:34px;border-radius:4px;background:#e8eee8;color:var(--green);font-size:14px}
.card h2{font-family:"DM Mono",monospace;font-size:35px;font-weight:500;letter-spacing:-.06em;margin:15px 0 4px}
.card small{font-size:9px;color:#8a9189}
.content{background:var(--paper);border:1px solid var(--line);border-radius:5px;padding:25px 26px;margin-bottom:14px;box-shadow:0 4px 18px rgba(23,35,31,.025)}
.top{margin-bottom:20px}
.top h2{font-size:27px}
.top p{margin-top:5px}
.search i{color:#758078;top:14px}
input,select{background:#f7f7f2;color:var(--ink);border:1px solid #d6dbd2;border-radius:4px;padding:12px 13px;min-height:42px;font-size:11px}
input:focus,select:focus{border-color:var(--green);box-shadow:0 0 0 3px rgba(23,107,85,.09)}
input::placeholder{color:#9aa198}
.search input{width:300px}
.form{background:#f5f6f0;border:1px solid #e0e4dc;border-radius:4px;padding:19px;margin-bottom:20px;animation:slideUp .3s ease}
.form h3{font-size:12px;font-weight:800;letter-spacing:.01em;margin-bottom:14px}
.form h3 i{color:var(--green)!important}
.form input,.form select{margin:4px;min-width:155px}
.form label{color:#69756c;font-family:"DM Mono",monospace;font-size:9px;text-transform:uppercase;letter-spacing:.06em}
.table-wrap{border:1px solid var(--line);border-radius:4px}
table{min-width:720px}
th{color:#69756c;font-family:"DM Mono",monospace;font-size:9px;letter-spacing:.08em;background:#f0f2ec;padding:13px 12px}
th:first-child,th:last-child{border-radius:0}
td{padding:14px 12px;border-bottom:1px solid #eceee8;font-size:11px;color:#29372f}
tbody tr:hover{background:#f6f8f3}
.status{border-radius:3px;background:#e3eee7;color:#176b55;font-family:"DM Mono",monospace;font-size:9px;padding:5px 8px}
.low{background:#f6e7e4;color:#a53f38}.warn{background:#f5eddd;color:#94631e}
.delete{background:#f6e7e4;color:#a53f38;border-radius:3px;padding:7px 10px;font-size:10px}
.delete:hover{background:#ead0cb}
.msg{font-size:11px}
.two-grid{gap:12px}
.subheading{font-size:10px;font-weight:700;color:#59665d;margin-bottom:9px}
.empty{color:#8b938b;padding:28px;font-size:11px}
footer{max-width:1440px;margin:auto;border-top:1px solid #cfd4cb;padding:25px 7%;color:#7a837a;font-family:"DM Mono",monospace;font-size:9px;letter-spacing:.03em}
footer .brand{font-family:Manrope,sans-serif}
.reveal{opacity:0;transform:translateY(12px);transition:opacity .55s ease,transform .55s ease}
.reveal.visible{opacity:1;transform:translateY(0)}
@media(max-width:850px){.hero{gap:25px;padding:55px 7%}.hero h1{font-size:60px}.hero-art{min-height:280px}.nav-links{display:none}.two-grid{grid-template-columns:1fr}}
@media(max-width:600px){.navbar{padding:0 4%;height:65px}.nav-actions .live{display:none}.hero h1{font-size:51px}.hero{padding:48px 6%}.hero-art{transform:scale(.85);min-height:250px}.main{padding:18px 4% 55px}.stats{grid-template-columns:1fr;gap:9px}.content{padding:17px}.section-heading h2{font-size:29px}.search{width:100%}.search input{width:100%}.top{align-items:flex-start}footer{padding:22px 5%}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation-duration:.01ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important;transition-duration:.01ms!important}}


/* Final refinement: quieter, more minimal product interface */
:root{
  --bg:#f6f7f4;--panel:#ffffff;--panel2:#eef1ec;--text:#202b25;
  --muted:#788078;--green:#286b53;--cyan:#286b53;--blue:#426b83;
  --border:#e3e7e1;--red:#b34f49;--yellow:#a87932;
}
body{background:var(--bg);color:var(--text);letter-spacing:0}
body:before{background:#f6f7f4}
body:after{display:none}
.navbar{background:rgba(246,247,244,.94);border-bottom:1px solid #e5e8e2;box-shadow:none}
.brand{font-size:17px;letter-spacing:-.6px}
.brand-icon{width:32px;height:32px;border-radius:7px;background:#286b53;color:#fff;box-shadow:none}
.nav-links{gap:24px;font-size:11px}
.nav-links a:after{display:none}
.nav-actions{gap:18px}
.live{font-size:9px;letter-spacing:.06em}
.dot{width:6px;height:6px;box-shadow:none}
.hero{min-height:410px;padding-top:54px;padding-bottom:48px;gap:42px}
.eyebrow{font-size:9px;letter-spacing:.1em;margin-bottom:19px}
.hero h1{font-size:clamp(46px,5vw,66px);line-height:1.02;letter-spacing:-.045em}
.gradient-text{color:var(--green);background:none}
.hero p{font-size:12px;line-height:1.8;margin:19px 0 23px;color:#737c74}
.hero-art{min-height:285px}
.orbit{width:250px;height:250px;border-color:#d8e1d8;animation:none}
.orbit:before,.orbit:after{display:none}
.hero-medical{width:176px;height:176px;border-radius:50%;font-size:62px;background:#e9efe9;border:1px solid #dce6dc;box-shadow:none}
.float-card{border:1px solid #e4e8e2;border-radius:5px;background:#fff;box-shadow:0 5px 18px rgba(32,43,37,.05);animation:none}
.fc1{top:18px;right:0}.fc2{bottom:16px;left:0}
.main{padding-top:18px}
.section-heading{border-top:1px solid #e0e5de;padding-top:22px;margin-bottom:16px}
.section-heading h2{font-size:30px}
.overline{font-size:9px;letter-spacing:.12em}
.stats{gap:10px;margin-bottom:22px}
.card{background:#fff;border:1px solid #e5e9e3;border-radius:6px;padding:18px 19px;box-shadow:none}
.card:hover{transform:translateY(-1px);border-color:#cbd8ce;box-shadow:0 5px 14px rgba(32,43,37,.04)}
.card h2{font-size:30px;margin:12px 0 3px}
.stat-icon{width:30px;height:30px;border-radius:5px;background:#edf3ed}
.content{background:#fff;border:1px solid #e5e9e3;border-radius:6px;padding:21px;margin-bottom:12px;box-shadow:none}
.top{margin-bottom:17px}
.top h2{font-family:Manrope,sans-serif;font-size:15px;font-weight:800;letter-spacing:-.02em}
.top p{font-size:10px}
.search input{width:260px}
input,select{background:#fbfcfa;border-color:#e0e5df;border-radius:4px;color:#26332b;font-size:11px}
input:focus,select:focus{border-color:#7fa58c;box-shadow:0 0 0 2px rgba(40,107,83,.07)}
.primary{background:#286b53;border-color:#286b53;border-radius:4px;box-shadow:none;padding:11px 15px;font-size:10px}
.primary:hover{background:#1f5944;border-color:#1f5944;box-shadow:none;transform:translateY(-1px)}
.secondary{background:#fff;border-color:#dce3dc;color:#344238;border-radius:4px;padding:11px 15px;font-size:10px}
.secondary:hover{background:#f3f6f2}
.form{background:#f8faf7;border:1px solid #e7ebe5;border-radius:5px;padding:16px}
.form h3{font-size:11px}
.form input,.form select{margin:4px}
.table-wrap{border:1px solid #e7ebe5;border-radius:4px}
th{background:#f5f7f3;color:#7b857b;font-size:8px;letter-spacing:.09em;padding:12px}
td{font-size:10px;color:#354139;padding:12px;border-bottom-color:#edf0eb}
tbody tr:hover{background:#fafbf9}
.status{border-radius:3px;font-size:8px;padding:4px 7px}
.delete{border-radius:3px;font-size:9px;padding:6px 9px}
.two-grid{gap:12px}
footer{border-color:#e1e6df;padding-top:20px;padding-bottom:20px;font-size:8px}
.reveal{transform:translateY(8px);transition:opacity .4s ease,transform .4s ease}
@media(max-width:850px){.hero{padding:48px 7%}.hero-art{min-height:250px}}
@media(max-width:600px){.hero{padding:40px 6%}.hero h1{font-size:47px}.hero-art{min-height:230px}.content{padding:15px}.stats{gap:8px}}


/* MediStock — final restrained, accessible visual system */
:root{
 --bg:#f5f6f3;--paper:#ffffff;--panel:#ffffff;--ink:#29352e;--text:#29352e;
 --muted:#657168;--green:#47745b;--cyan:#47745b;--blue:#60796b;
 --border:#e1e6e0;--line:#e1e6e0;--red:#a65b55;--yellow:#98733e;
}
html{background:var(--bg);scroll-behavior:smooth}
body{font-family:Arial,Helvetica,sans-serif!important;background:var(--bg)!important;color:var(--text)!important;font-size:13px;line-height:1.55;letter-spacing:0!important}
body:before{background:var(--bg)!important}
body:after{display:none!important}
.navbar{height:68px;background:rgba(255,255,255,.97)!important;border-bottom:1px solid var(--border)!important;box-shadow:none!important;backdrop-filter:blur(12px);padding-left:6%;padding-right:6%}
.brand{font-family:Arial,Helvetica,sans-serif!important;font-size:18px!important;font-weight:700!important;letter-spacing:-.35px!important;color:#29352e!important}
.brand span{color:#47745b!important}
.brand-icon{width:34px!important;height:34px!important;border-radius:7px!important;background:#eaf0eb!important;color:#47745b!important;box-shadow:none!important;font-size:15px!important}
.nav-links{color:#59665d!important;font-size:12px!important;font-weight:500!important;gap:23px!important}
.nav-links a:hover{color:#47745b!important}
.live{color:#47745b!important;font-size:10px!important;font-weight:600!important}
.dot{background:#6c9677!important;box-shadow:none!important;animation:none!important}
.primary,.primary:hover{background:#47745b!important;color:#fff!important;border:1px solid #47745b!important;border-radius:5px!important;box-shadow:none!important;font-family:Arial,Helvetica,sans-serif!important;font-size:12px!important;font-weight:600!important;transform:none}
.primary:hover{background:#3e654f!important;border-color:#3e654f!important}
.secondary{background:#fff!important;color:#3e5145!important;border:1px solid #d7dfd8!important;border-radius:5px!important;font-size:12px!important;font-weight:600!important}
.secondary:hover{background:#f2f5f1!important}
.hero{min-height:390px;background:#f5f6f3!important;padding:54px 8% 46px!important;gap:42px!important}
.eyebrow{background:transparent!important;border:0!important;border-radius:0!important;padding:0!important;color:#54755f!important;font-size:10px!important;font-weight:600!important;letter-spacing:.8px!important;margin-bottom:18px!important}
.hero h1{font-family:Arial,Helvetica,sans-serif!important;font-size:clamp(40px,4.7vw,58px)!important;line-height:1.12!important;letter-spacing:-1.8px!important;font-weight:600!important;color:#29352e!important}
.gradient-text{background:none!important;color:#52745c!important;-webkit-text-fill-color:#52745c!important}
.hero p{color:#5f6c63!important;font-size:14px!important;line-height:1.8!important;max-width:490px!important;margin:18px 0 23px!important}
.hero-art{animation:none!important;min-height:275px!important}
.orbit{width:240px!important;height:240px!important;border:1px solid #dce5dc!important;animation:none!important}
.orbit:before,.orbit:after{display:none!important}
.hero-medical{width:170px!important;height:170px!important;border-radius:50%!important;background:#e9efea!important;border:1px solid #dce5dc!important;color:#52745c!important;box-shadow:none!important;font-size:64px!important}
.float-card{background:#fff!important;color:#354239!important;border:1px solid #e1e6e0!important;border-radius:5px!important;box-shadow:0 4px 14px rgba(35,48,39,.05)!important;animation:none!important;font-size:11px!important}
.float-card strong{color:#354239!important;font-weight:600!important}.float-card small{color:#657168!important;font-size:10px!important}
.main{padding-top:28px!important}
.section-heading{margin-bottom:20px!important}
.section-heading h2,.top h2,.card h2{font-family:Arial,Helvetica,sans-serif!important;color:#29352e!important;letter-spacing:-.35px!important}
.section-heading h2{font-size:23px!important;font-weight:600!important}
.section-heading p,.top p{color:#657168!important;font-size:12px!important}
.overline{color:#607b68!important;font-size:9px!important;font-weight:600!important;letter-spacing:1px!important}
.stats{gap:13px!important;margin-bottom:25px!important}
.card{background:#fff!important;border:1px solid #e2e7e1!important;border-radius:6px!important;box-shadow:none!important;padding:19px!important}
.card:after{display:none!important}
.card:hover{transform:none!important;border-color:#cbd7cd!important;box-shadow:0 3px 12px rgba(35,48,39,.04)!important}
.stat-top{color:#5f6c63!important;font-size:11px!important;font-weight:600!important}
.stat-icon{background:#edf2ed!important;color:#55745d!important;border-radius:5px!important;width:32px!important;height:32px!important}
.card h2{font-size:29px!important;font-weight:600!important;margin:13px 0 3px!important}
.card small{color:#657168!important;font-size:10px!important}
.content{background:#fff!important;border:1px solid #e2e7e1!important;border-radius:6px!important;box-shadow:none!important;padding:22px!important;margin-bottom:15px!important}
.top{margin-bottom:17px!important}
.top h2{font-size:16px!important;font-weight:600!important}
input,select{background:#fff!important;color:#29352e!important;border:1px solid #d8e0d8!important;border-radius:4px!important;min-height:40px!important;font-family:Arial,Helvetica,sans-serif!important;font-size:12px!important;outline:none!important}
input::placeholder{color:#78847b!important;opacity:1!important}
input:focus,select:focus{border-color:#829b87!important;box-shadow:0 0 0 2px rgba(71,116,91,.10)!important}
input[type=date]{color-scheme:light}
.form{background:#f8f9f7!important;border:1px solid #e5eae4!important;border-radius:5px!important;padding:17px!important;animation:none!important}
.form h3{color:#344238!important;font-size:13px!important;font-weight:600!important}
.form label,.subheading{color:#59675e!important;font-size:11px!important;font-weight:600!important}
.table-wrap{border:1px solid #e4e9e3!important;border-radius:4px!important;background:#fff!important}
table{background:#fff!important}
th{background:#f3f5f2!important;color:#59675e!important;font-size:9px!important;font-weight:600!important;letter-spacing:.5px!important;padding:12px!important}
td{background:#fff!important;color:#354239!important;border-bottom:1px solid #edf0ec!important;font-size:11px!important;padding:12px!important}
tbody tr:hover td{background:#fafbf9!important}
.status{background:#edf3ed!important;color:#42684d!important;border-radius:3px!important;font-size:9px!important;font-weight:600!important}
.low{background:#f7eeec!important;color:#99534d!important}.warn{background:#f6f1e7!important;color:#876638!important}
.delete{background:#f7eeec!important;color:#99534d!important;border:1px solid #eedfdb!important;border-radius:4px!important;font-size:10px!important;font-weight:600!important}
.delete:hover{background:#f1e3df!important}
.msg{color:#52665a!important;font-size:11px!important;font-weight:600!important}
.empty{color:#657168!important}
#recordCount{color:#657168!important}
footer{background:#f5f6f3!important;border-color:#e1e6e0!important;color:#657168!important;font-family:Arial,Helvetica,sans-serif!important;font-size:10px!important}
footer .brand{font-size:15px!important}
.reveal{transform:translateY(7px)!important;transition:opacity .35s ease,transform .35s ease!important}
.reveal.visible{transform:translateY(0)!important}
@media(max-width:850px){.hero{padding:45px 7%!important}.nav-links{display:none!important}}
@media(max-width:600px){.navbar{height:62px!important;padding:0 4%!important}.hero{padding:40px 6%!important}.hero h1{font-size:40px!important;letter-spacing:-1.2px!important}.hero-art{min-height:225px!important}.main{padding:22px 4% 50px!important}.stats{grid-template-columns:1fr!important}.content{padding:15px!important}.search input{width:100%!important}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}

</style>
</head>

<body>
<header class="navbar">
 <a href="#" class="brand"><div class="brand-icon"><i class="fa-solid fa-capsules"></i></div>Medi<span>Stock</span></a>
 <nav class="nav-links">
  <a href="#home">Home</a><a href="#dashboard">Dashboard</a><a href="#inventory">Inventory</a><a href="#stockSection">Stock</a><a href="#suppliers">Suppliers</a>
 </nav>
 <div class="nav-actions">
  <div class="live"><span class="dot"></span> DATABASE CONNECTED</div>
  <button class="primary" onclick="goDashboard()">Open Dashboard <i class="fa-solid fa-arrow-right"></i></button>
 </div>
</header>

<section class="hero" id="home">
 <div class="hero-content">
  <div class="eyebrow"><i class="fa-solid fa-shield-halved"></i> PHARMACY OPERATIONS  /  INVENTORY INTELLIGENCE</div>
  <h1>Clarity in every<br><span class="gradient-text">stock decision.</span></h1>
  <p>A considered workspace for the details that keep a pharmacy moving. Follow medicine availability, catch expiry risks early, and keep every stock movement accountable.</p>
  <div class="hero-buttons">
   <button class="primary" onclick="goDashboard()">Explore Dashboard <i class="fa-solid fa-arrow-right"></i></button>
   <button class="secondary" onclick="goInventory()">Manage Inventory</button>
  </div>
 </div>
 <div class="hero-art">
  <div class="orbit"></div>
  <div class="hero-medical"><i class="fa-solid fa-prescription-bottle-medical"></i></div>
  <div class="float-card fc1"><strong><i class="fa-solid fa-circle-check" style="color:#43e3d0"></i> Inventory Control</strong><small>Everything in one place</small></div>
  <div class="float-card fc2"><strong><i class="fa-solid fa-chart-line" style="color:#789cff"></i> Smart Monitoring</strong><small>Track your pharmacy stock</small></div>
 </div>
</section>

<main class="main" id="dashboard">
 <div class="section-heading reveal">
  <div><div class="overline">OVERVIEW / 01</div><h2>Operations overview</h2><p>A live read on inventory health and stock exposure.</p></div>
  <div class="live"><span class="dot"></span> Live Database</div>
 </div>

 <div class="stats reveal">
  <div class="card"><div class="stat-top">Total Medicines<div class="stat-icon"><i class="fa-solid fa-pills"></i></div></div><h2 id="total">0</h2><small>Registered medicine records</small></div>
  <div class="card"><div class="stat-top">Total Stock Units<div class="stat-icon"><i class="fa-solid fa-boxes-stacked"></i></div></div><h2 id="stock">0</h2><small>Units currently in inventory</small></div>
  <div class="card"><div class="stat-top">Expired Medicines<div class="stat-icon"><i class="fa-solid fa-triangle-exclamation"></i></div></div><h2 id="expired">0</h2><small>Medicines past their expiry date</small></div>
 </div>

 <section class="content reveal" id="inventory">
  <div class="top">
   <div><div class="overline">INVENTORY / 02</div><h2>Medicine Inventory</h2><p>Manage medicines, prices, quantities and expiry dates.</p></div>
   <button class="primary" onclick="toggleForm()"><i class="fa-solid fa-plus"></i> Add Medicine</button>
  </div>

  <div class="form" id="form" style="display:none">
   <h3><i class="fa-solid fa-capsules" style="color:#43e3d0"></i> Add New Medicine</h3>
   <input id="name" placeholder="Medicine Name">
   <select id="category"><option value="">Loading categories...</option></select>
   <input id="price" type="number" min="0.01" step="0.01" placeholder="Price">
   <input id="quantity" type="number" min="0" step="1" placeholder="Quantity">
   <label>Expiry Date</label><input id="expiryDate" type="date">
   <button class="primary" onclick="add()">Save Medicine <i class="fa-solid fa-check"></i></button>
  </div>

  <div class="top">
   <div class="search"><i class="fa-solid fa-magnifying-glass"></i><input id="search" placeholder="Search medicines..." oninput="render()"></div>
   <span style="color:#8c9bb5;font-size:11px" id="recordCount">Inventory records</span>
  </div>
  <p id="message" class="msg"></p>
  <div class="table-wrap">
   <table><thead><tr><th>Medicine</th><th>Category</th><th>Price</th><th>Quantity</th><th>Expiry Date</th><th>Expiry Status</th><th>Stock Status</th><th>Action</th></tr></thead><tbody id="list"></tbody></table>
  </div>
 </section>

 <section class="content reveal" id="stockSection">
  <div class="top"><div><div class="overline">STOCK CONTROL / 03</div><h2>Stock Movement</h2><p>Record incoming stock, outgoing stock and inventory corrections.</p></div><div class="stat-icon"><i class="fa-solid fa-arrow-right-arrow-left"></i></div></div>
  <div class="form">
   <h3>New Stock Transaction</h3>
   <div class="two-grid">
    <div><p class="subheading">Select Medicine</p><select id="stockMedicine" style="width:100%"></select></div>
    <div><p class="subheading">Transaction Type</p><select id="stockType" style="width:100%"><option value="IN">IN — Add Stock</option><option value="OUT">OUT — Reduce Stock</option><option value="ADJUSTMENT">ADJUSTMENT — Correct Stock</option></select></div>
    <div><p class="subheading">Quantity / New Total for Adjustment</p><input id="stockQty" type="number" min="1" step="1" placeholder="Enter quantity" style="width:100%"></div>
    <div><p class="subheading">Remarks</p><input id="stockRemarks" placeholder="Optional remarks" style="width:100%"></div>
   </div>
   <button class="primary" style="margin-top:18px" onclick="saveStock()"><i class="fa-solid fa-floppy-disk"></i> Save Transaction</button>
  </div>
  <p id="stockMessage" class="msg"></p>
  <h3 style="font-size:14px;margin:20px 0 12px">Recent Transactions</h3>
  <div class="table-wrap"><table><thead><tr><th>Date</th><th>Medicine</th><th>Type</th><th>Quantity</th><th>Remarks</th></tr></thead><tbody id="txList"></tbody></table></div>
 </section>

 <section class="content reveal" id="suppliers">
  <div class="top"><div><div class="overline">SUPPLY NETWORK / 04</div><h2>Supplier Management</h2><p>Maintain supplier information and connect suppliers with medicines.</p></div><div class="stat-icon"><i class="fa-solid fa-truck-fast"></i></div></div>
  <div class="two-grid">
   <div class="form">
    <h3><i class="fa-solid fa-user-plus" style="color:#43e3d0"></i> Add Supplier</h3>
    <input id="supName" placeholder="Supplier Name" style="width:100%;margin:5px 0">
    <input id="supPhone" placeholder="Phone (optional)" style="width:100%;margin:5px 0">
    <button class="primary" style="margin-top:10px" onclick="saveSupplier()">Add Supplier</button>
   </div>
   <div class="form">
    <h3><i class="fa-solid fa-link" style="color:#43e3d0"></i> Link Supplier to Medicine</h3>
    <select id="linkSupplier" style="width:100%;margin:5px 0"></select>
    <select id="linkMedicine" style="width:100%;margin:5px 0"></select>
    <input id="linkPrice" type="number" min="0.01" step="0.01" placeholder="Supply Price" style="width:100%;margin:5px 0">
    <button class="primary" style="margin-top:10px" onclick="saveLink()">Save Link</button>
   </div>
  </div>
  <p id="supplierMessage" class="msg"></p>
  <h3 style="font-size:14px;margin:20px 0 12px">Supplier Directory</h3>
  <div class="table-wrap"><table><thead><tr><th>Supplier</th><th>Medicine</th><th>Supply Price</th></tr></thead><tbody id="linkList"></tbody></table></div>
 </section>
</main>

<footer>
 <div class="brand" style="font-size:17px"><div class="brand-icon" style="width:32px;height:32px;font-size:14px"><i class="fa-solid fa-capsules"></i></div>Medi<span>Stock</span></div>
 <p>Smart Pharmacy Management System</p><p>Designed for better inventory management.</p>
</footer>

<script>
let medicines=[];
let suppliers=[];

function goDashboard(){document.getElementById("dashboard").scrollIntoView({behavior:"smooth"});}
function goInventory(){document.getElementById("inventory").scrollIntoView({behavior:"smooth"});}

function showMessage(msg,error=false,id="message"){
 const element=document.getElementById(id);
 element.textContent=msg;
 element.style.color=error?"#ff8297":"#43e3d0";
}

async function request(url,method,body){
 const options={method:method||"GET"};
 if(body!==undefined){
  options.headers={"Content-Type":"application/json"};
  options.body=JSON.stringify(body);
 }
 const response=await fetch(url,options);
 const result=await response.json();
 if(!response.ok)throw new Error(result.message||"Request failed");
 return result;
}

function cell(value){
 const td=document.createElement("td");
 td.textContent=value;
 return td;
}

function fillSelect(id,items,valueKey,labelKey,placeholder){
 const select=document.getElementById(id);
 const previous=select.value;
 select.innerHTML="";
 const first=document.createElement("option");
 first.value="";
 first.textContent=placeholder;
 select.appendChild(first);
 items.forEach(item=>{
  const option=document.createElement("option");
  option.value=String(item[valueKey]);
  option.textContent=item[labelKey];
  select.appendChild(option);
 });
 select.value=previous;
}

async function load(){
 try{
  const categories=await request("/api/categories");
  fillSelect("category",categories,"category_name","category_name","Select Category");
  medicines=await request("/api/medicines");
  render();
  fillSelect("stockMedicine",medicines,"id","name","Select Medicine");
  fillSelect("linkMedicine",medicines,"id","name","Select Medicine");
  await loadTransactions();
 }catch(error){showMessage(error.message,true);}
}

async function loadTransactions(){
 const rows=await request("/api/transactions");
 const body=document.getElementById("txList");
 body.innerHTML="";
 if(rows.length===0){
  body.innerHTML='<tr><td colspan="5" class="empty">No stock movements yet.</td></tr>';
  return;
 }
 rows.forEach(t=>{
  const tr=document.createElement("tr");
  const typeCell=document.createElement("td");
  const badge=document.createElement("span");
  badge.className=t.transaction_type==="IN"?"status":t.transaction_type==="OUT"?"status low":"status warn";
  badge.textContent=t.transaction_type;
  typeCell.appendChild(badge);
  tr.append(cell(t.transaction_date),cell(t.medicine_name),typeCell,cell(String(t.quantity)),cell(t.remarks||"-"));
  body.appendChild(tr);
 });
}

async function loadSuppliers(){
 try{
  suppliers=await request("/api/suppliers");
  fillSelect("linkSupplier",suppliers,"supplier_id","name","Select Supplier");
  const links=await request("/api/supplier-medicine");
  const body=document.getElementById("linkList");
  body.innerHTML="";
  if(links.length===0){
   body.innerHTML='<tr><td colspan="3" class="empty">No supplier links yet.</td></tr>';
   return;
  }
  links.forEach(l=>{
   const tr=document.createElement("tr");
   tr.append(cell(l.supplier_name),cell(l.medicine_name),cell("₹"+l.supply_price));
   body.appendChild(tr);
  });
 }catch(error){showMessage(error.message,true,"supplierMessage");}
}

function render(){
 const query=document.getElementById("search").value.toLowerCase();
 const filtered=medicines.filter(m=>m.name.toLowerCase().includes(query));
 document.getElementById("total").innerText=medicines.length;
 document.getElementById("stock").innerText=medicines.reduce((sum,m)=>sum+Number(m.quantity),0);
 document.getElementById("recordCount").textContent=filtered.length+" records displayed";

 const today=new Date();
 const todayString=today.getFullYear()+"-"+String(today.getMonth()+1).padStart(2,"0")+"-"+String(today.getDate()).padStart(2,"0");
 document.getElementById("expired").innerText=medicines.filter(m=>m.expiryDate<todayString).length;

 const list=document.getElementById("list");
 list.innerHTML="";
 if(filtered.length===0){
  list.innerHTML='<tr><td colspan="8" class="empty">No medicines found.</td></tr>';
  return;
 }

 filtered.forEach(m=>{
  const isExpired=m.expiryDate<todayString;
  const row=document.createElement("tr");

  const expiryCell=document.createElement("td");
  const expiryBadge=document.createElement("span");
  expiryBadge.className=isExpired?"status low":"status";
  expiryBadge.textContent=isExpired?"Expired":"Valid";
  expiryCell.appendChild(expiryBadge);

  const stockCell=document.createElement("td");
  const stockBadge=document.createElement("span");
  stockBadge.className=m.quantity<10?"status low":"status";
  stockBadge.textContent=m.quantity<10?"Low Stock":"In Stock";
  stockCell.appendChild(stockBadge);

  const action=document.createElement("td");
  const btn=document.createElement("button");
  btn.className="delete";
  btn.textContent="Delete";
  btn.onclick=()=>removeMedicine(m.id);
  action.appendChild(btn);

  row.append(cell(m.name),cell(m.category),cell("₹"+m.price),cell(String(m.quantity)),cell(m.expiryDate),expiryCell,stockCell,action);
  if(isExpired)row.style.background="#381c2a";
  list.appendChild(row);
 });
}

function toggleForm(){
 const form=document.getElementById("form");
 form.style.display=form.style.display==="block"?"none":"block";
}

async function add(){
 try{
  const data={
   id:0,
   name:document.getElementById("name").value,
   category:document.getElementById("category").value,
   price:Number(document.getElementById("price").value),
   quantity:Number(document.getElementById("quantity").value),
   expiryDate:document.getElementById("expiryDate").value
  };
  await request("/api/medicines","POST",data);
  showMessage("Medicine added successfully!");
  ["name","category","price","quantity","expiryDate"].forEach(id=>document.getElementById(id).value="");
  document.getElementById("form").style.display="none";
  await load();
 }catch(error){showMessage(error.message,true);}
}

async function removeMedicine(id){
 if(!confirm("Delete this medicine and its stock history?"))return;
 try{
  const result=await request("/api/medicines/"+id,"DELETE");
  showMessage(result.message);
  await load();
  await loadSuppliers();
 }catch(error){showMessage(error.message,true);}
}

async function saveStock(){
 try{
  const medicineId=Number(document.getElementById("stockMedicine").value);
  const type=document.getElementById("stockType").value;
  const quantity=Number(document.getElementById("stockQty").value);
  const remarks=document.getElementById("stockRemarks").value;
  const result=await request("/api/medicines/"+medicineId+"/stock","POST",{type:type,quantity:quantity,remarks:remarks});
  showMessage("Saved! New quantity: "+result.quantity,false,"stockMessage");
  document.getElementById("stockQty").value="";
  document.getElementById("stockRemarks").value="";
  await load();
 }catch(error){showMessage(error.message,true,"stockMessage");}
}

async function saveSupplier(){
 try{
  await request("/api/suppliers","POST",{
   name:document.getElementById("supName").value,
   phone:document.getElementById("supPhone").value
  });
  showMessage("Supplier added successfully!",false,"supplierMessage");
  document.getElementById("supName").value="";
  document.getElementById("supPhone").value="";
  await loadSuppliers();
 }catch(error){showMessage(error.message,true,"supplierMessage");}
}

async function saveLink(){
 try{
  await request("/api/supplier-medicine","POST",{
   supplierId:Number(document.getElementById("linkSupplier").value),
   medicineId:Number(document.getElementById("linkMedicine").value),
   supplyPrice:Number(document.getElementById("linkPrice").value)
  });
  showMessage("Supplier linked to medicine!",false,"supplierMessage");
  document.getElementById("linkPrice").value="";
  await loadSuppliers();
 }catch(error){showMessage(error.message,true,"supplierMessage");}
}

const observer=new IntersectionObserver(entries=>{
 entries.forEach(entry=>{
  if(entry.isIntersecting)entry.target.classList.add("visible");
 });
},{threshold:0.08});
document.querySelectorAll(".reveal").forEach(element=>observer.observe(element));

load();
loadSuppliers();
</script>
</body>
</html>
`;

// 7. EXPRESS API ROUTES
function sendError(res: Response, error: unknown, fallback: string): void {
    if (error instanceof HttpError) {
        res.status(error.status).json({ message: error.message });
        return;
    }
    console.error(fallback, error);
    res.status(500).json({ message: fallback });
}

app.get("/", (req: Request, res: Response) => {
    res.send(page);
});

app.get("/api/health", async (req: Request, res: Response) => {
    try {
        await db.query("SELECT 1");
        res.json({ database: "connected", databaseName: "medistock" });
    } catch (error) {
        sendError(res, error, "Database health check failed!");
    }
});

app.get("/api/categories", async (req: Request, res: Response) => {
    try {
        res.json(await getCategories());
    } catch (error) {
        sendError(res, error, "Unable to fetch medicine categories!");
    }
});

app.get("/api/medicines", async (req: Request, res: Response) => {
    try {
        res.json(await getMedicines());
    } catch (error) {
        sendError(res, error, "Unable to fetch medicines from database!");
    }
});

app.post("/api/medicines", async (req: Request, res: Response) => {
    try {
        const result = await addMedicine(req.body as Medicine);
        res.status(201).json(result);
    } catch (error) {
        sendError(res, error, "Unable to add medicine!");
    }
});

app.delete("/api/medicines/:id", async (req: Request, res: Response) => {
    try {
        await deleteMedicine(Number(req.params.id));
        res.json({ message: "Medicine deleted successfully!" });
    } catch (error) {
        sendError(res, error, "Unable to delete medicine!");
    }
});

app.post("/api/medicines/:id/stock", async (req: Request, res: Response) => {
    try {
        const { type, quantity, remarks } = req.body as {
            type: string;
            quantity: number;
            remarks: string;
        };
        const newQuantity = await changeStock(
            Number(req.params.id),
            type,
            quantity,
            remarks
        );
        res.status(201).json({
            message: "Stock updated!",
            quantity: newQuantity
        });
    } catch (error) {
        sendError(res, error, "Unable to update stock!");
    }
});

app.get("/api/transactions", async (req: Request, res: Response) => {
    try {
        res.json(await getTransactions());
    } catch (error) {
        sendError(res, error, "Unable to fetch stock transactions!");
    }
});

app.get("/api/suppliers", async (req: Request, res: Response) => {
    try {
        res.json(await getSuppliers());
    } catch (error) {
        sendError(res, error, "Unable to fetch suppliers!");
    }
});

app.post("/api/suppliers", async (req: Request, res: Response) => {
    try {
        const { name, phone } = req.body as { name: string; phone: string };
        res.status(201).json(await addSupplier(name, phone));
    } catch (error) {
        sendError(res, error, "Unable to add supplier!");
    }
});

app.get("/api/supplier-medicine", async (req: Request, res: Response) => {
    try {
        res.json(await getSupplierMedicines());
    } catch (error) {
        sendError(res, error, "Unable to fetch supplier links!");
    }
});

app.post("/api/supplier-medicine", async (req: Request, res: Response) => {
    try {
        const { supplierId, medicineId, supplyPrice } = req.body as {
            supplierId: number;
            medicineId: number;
            supplyPrice: number;
        };
        await linkSupplierMedicine(supplierId, medicineId, supplyPrice);
        res.status(201).json({ message: "Supplier linked to medicine!" });
    } catch (error) {
        sendError(res, error, "Unable to link supplier and medicine!");
    }
});

// 8. START SERVER
async function startServer(): Promise<void> {
    try {
        const connection = await db.getConnection();
        await connection.query("SELECT 1");
        connection.release();
        console.log("MySQL database connected successfully!");
        console.log("Checking required tables: category, medicines, suppliers, supplier_medicine, stock_transaction");
        const requiredTables = ["category", "medicines", "suppliers", "supplier_medicine", "stock_transaction"];
        const [tableRows] = await db.query<RowDataPacket[]>(
            `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${requiredTables.map(() => "?").join(",")})`,
            requiredTables
        );
        const found = tableRows.map(row => String(row.TABLE_NAME));
        const missing = requiredTables.filter(name => !found.includes(name));
        if (missing.length) {
            console.error("Missing required tables:", missing.join(", "));
            console.error("Run the SQL verification/setup commands before using all modules.");
            process.exit(1);
        }
        console.log("All 5 required tables found successfully:", found.join(", "));

        const PORT = Number(process.env.PORT) || 3000;

app.listen(PORT, "0.0.0.0", () => {
    console.log(`MediStock running on port ${PORT}`);
});
    } catch (error) {
        console.error(
            "Could not connect to MySQL. Check that MySQL is running and database settings are correct.",
            error
        );
        process.exit(1);
    }
}

startServer();
