
import mysql from "mysql2/promise";

const db = mysql.createPool({
    host: "localhost",
    user: "medistock_user",
    password: "MediStock123",
    database: "medistock",
    waitForConnections: true,
    connectionLimit: 10
});

export default db;
