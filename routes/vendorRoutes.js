const express = require('express');
const { authenticate, authorize } = require('../middleware/authMiddleware');
const { getAddVendorForm, addVendor, getVendorList, getEditVendorForm, postEditVendor, deleteVendor } = require('../controllers/vendorController');

const router = express.Router();

// NOTE: the old POST /ppic/assignVendor/:id and POST /ppic/forwardToFinance/:id routes are
// gone. `assignVendor` set RawMaterialRequest.vendorId + status 'Vendor Assigned' WITHOUT
// creating any RawMaterialRequestVendor rows, and Finance reads that vendor table — so a
// request routed that way could never be approved: a dead end. `forwardToFinance` only
// relabelled the parent request, since the vendor rows Finance actually lists are created
// (as 'Pending', which Finance already shows) by submitSplitQuantities. Neither route was
// referenced by any view. Vendor sourcing now goes exclusively through
// POST /rawMaterial/splitQuantity/:id.
router.get('/ppic/addVendor', authenticate, authorize(['Purchase']), getAddVendorForm);
router.post('/ppic/addVendor', authenticate, authorize(['Purchase']), addVendor);
// Route to display the vendor list
router.get('/vendorList', authenticate, authorize(['Purchase']), getVendorList);

// Route to display the edit vendor form
router.get('/edit/:id', authenticate, authorize(['Purchase']), getEditVendorForm);

// Route to handle the edit vendor form submission
router.post('/edit/:id', authenticate, authorize(['Purchase']), postEditVendor);

// Route to delete a vendor
router.post('/delete/:id', authenticate, authorize(['Purchase']), deleteVendor);

module.exports = router;
