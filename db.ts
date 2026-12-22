import "dotenv/config";
import mysql from "mysql2/promise";

const db = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "medistock_user",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "medistock",
    port: Number(process.env.DB_PORT) || 3306,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true,
    decimalNumbers: true,
    allowPublicKeyRetrieval: true
});

export default db;
