const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const User = sequelize.define('User', {
    id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true
    },
    username: {
        type: DataTypes.STRING,
        allowNull: false,
        // Login resolves the account with User.findOne({ where: { username } }), which
        // returns only the first match. Without this constraint a duplicate username could
        // be created and the owner of the later account could never log in — their password
        // was checked against the first account's hash.
        unique: true
    },
    role: {
        type: DataTypes.STRING,
        allowNull: false
    },
    password: {
        type: DataTypes.STRING,
        allowNull: false
    }
});

module.exports = User;
