require('dotenv').config();
const { Sequelize } = require('sequelize');

const sequelize = new Sequelize(process.env.DB_NAME, process.env.DB_USER, process.env.DB_PASSWORD, {
    host: process.env.DB_HOST,
    dialect: process.env.DB_DIALECT,

    // Explicit pool. The default (max 5, acquire 60s) meant a single leaked
    // transaction handler could starve the whole app, and every request then hung
    // for a full minute before failing. A larger pool plus a short acquire timeout
    // makes connection starvation fail fast and loudly instead of silently wedging.
    pool: {
        max: Number(process.env.DB_POOL_MAX || 15),
        min: 0,
        acquire: Number(process.env.DB_POOL_ACQUIRE || 15000),
        idle: 10000,
    },

    // Query logging is useful in development but floods stdout in production.
    logging: process.env.DB_LOGGING === 'true'
        ? console.log
        : (process.env.NODE_ENV === 'production' ? false : console.log),
});

module.exports = sequelize;
