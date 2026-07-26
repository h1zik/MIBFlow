const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

// No model imports here on purpose. This file used to require ../models/production, which
// requires this file back, so Node returned a half-initialised module and the app logged
// "Accessing non-existent property 'Production' of module exports inside circular dependency"
// on every boot. All three imports were unused anyway — every association between these
// models is declared in models/associations.js, which loads after all models are defined.

const ProductionRequest = sequelize.define('ProductionRequest', {
    id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true
    },
    product: {
        type: DataTypes.STRING,
        allowNull: false
    },
    quantity: {
        type: DataTypes.FLOAT,
        allowNull: false
    },
    formula: {
        type: DataTypes.STRING, // This will store the path to the PDF file
        allowNull: false
    },
    status: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: 'Pending'
    },
    qcStatus: {
        type: DataTypes.STRING,
        allowNull: true
    },
    stockUpdated: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false
    },
    orderId: {  
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
            model: 'Orders', // This is the name of the Orders table
            key: 'id'
        }
    },
    prodreqnumber: {
        type: DataTypes.STRING,
        allowNull: true
    }
});

module.exports = ProductionRequest;
