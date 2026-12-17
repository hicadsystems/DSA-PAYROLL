const express = require('express');
const router = express.Router();
const pool = require('../../config/db'); // Your MySQL connection
const verifyToken = require('../../middware/authentication');
const companySettings = require('../../controllers/helpers/companySettings');

// ---------------------------------------------------------------------------
// PUBLIC BRANDING (no login needed: the login screen uses it too)
// Only name / address / code / period and the logo — never e-mail settings.
// ---------------------------------------------------------------------------
router.get('/branding', async (req, res) => {
  try {
    const p = await companySettings.getProfile();
    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      success: true,
      data: {
        name: p.name,
        address: p.address,
        addressLines: p.addressLines,
        code: p.code,
        processYear: p.processYear,
        processMonth: p.processMonth,
        logoUrl: `/company/branding/logo?v=${p.logoVersion}`,
        hasCustomLogo: p.hasCustomLogo,
      },
    });
  } catch (error) {
    console.error('Error reading company branding:', error);
    res.status(500).json({ success: false, error: 'Failed to read company branding' });
  }
});

router.get('/branding/logo', async (req, res) => {
  try {
    const p = await companySettings.getProfile();
    if (!p.logoBuffer) return res.status(404).end();
    res.setHeader('Content-Type', p.logoMime || 'image/png');
    // The URL carries ?v=<hash of the image>, so a new logo gets a new URL.
    res.setHeader('Cache-Control', req.query.v ? 'public, max-age=86400' : 'no-cache');
    res.send(p.logoBuffer);
  } catch (error) {
    console.error('Error serving company logo:', error);
    res.status(500).end();
  }
});

// CREATE - Add new pay system
router.post('/paysystem', verifyToken, async (req, res) => {
  try {
    const {
      comp_code, comp_name, Address, Processyear, processmonth,
      createdby, salaryscale, retireage, hrlink, town, lg, state,
      email, box, tel, serveraddr, serverport, email_pword,
      mthly_tax, runtype, company_image, notes
    } = req.body;

    const query = `
      INSERT INTO py_paysystem (
        comp_code, comp_name, Address, Processyear, processmonth,
        createdby, salaryscale, retireage, hrlink, town, lg, state,
        email, box, tel, serveraddr, serverport, email_pword,
        mthly_tax, runtype, company_image, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const [result] = await pool.query(query, [
      comp_code, comp_name, Address, Processyear, processmonth,
      createdby, salaryscale, retireage, hrlink, town, lg, state,
      email, box, tel, serveraddr, serverport, email_pword,
      mthly_tax, runtype, company_image, notes
    ]);

    companySettings.clearCache();

    res.status(201).json({
      success: true,
      message: 'Pay system created successfully',
      data: { id: result.insertId }
    });
  } catch (error) {
    console.error('Error creating pay system:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to create pay system'
    });
  }
});

// READ - Get all pay systems
router.get('/paysystem', verifyToken, async (req, res) => {
  try {
    const query = `
      SELECT 
        Id, comp_code, comp_name, Address, Processyear, processmonth,
        datecreated, createdby, salaryscale, retireage, hrlink, town,
        lg, state, email, box, tel, serveraddr, serverport, email_pword,
        mthly_tax, runtype, company_image, notes
      FROM py_paysystem
      ORDER BY datecreated DESC
    `;

    const [rows] = await pool.query(query);

    res.json({
      success: true,
      data: rows
    });
  } catch (error) {
    console.error('Error fetching pay systems:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch pay systems'
    });
  }
});

// READ - Get single pay system by ID
router.get('/paysystem/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    const query = `
      SELECT 
        Id, comp_code, comp_name, Address, Processyear, processmonth,
        datecreated, createdby, salaryscale, retireage, hrlink, town,
        lg, state, email, box, tel, serveraddr, serverport, email_pword,
        mthly_tax, runtype, company_image, notes
      FROM py_paysystem
      WHERE Id = ?
    `;

    const [rows] = await pool.query(query, [id]);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Pay system not found'
      });
    }

    res.json({
      success: true,
      data: rows[0]
    });
  } catch (error) {
    console.error('Error fetching pay system:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch pay system'
    });
  }
});

// UPDATE - Update pay system
router.put('/paysystem/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Validate ID first
    if (!id || id === 'null' || id === 'undefined') {
      return res.status(400).json({
        success: false,
        error: 'Invalid pay system ID. Please ensure a record exists first.'
      });
    }

    // Processing month/year follow the payroll period (py_stdrate BT05) and
    // are written by month-end / period changes only, so they are not taken
    // from the form. company_image is only replaced when a new image string
    // is sent (a Buffer echoed back from GET must not overwrite the logo).
    const editable = [
      'comp_code', 'comp_name', 'Address', 'createdby', 'salaryscale',
      'retireage', 'hrlink', 'town', 'lg', 'state', 'email', 'box', 'tel',
      'serveraddr', 'serverport', 'email_pword', 'mthly_tax', 'runtype', 'notes',
    ];
    const body = req.body || {};
    const has = (f) => Object.prototype.hasOwnProperty.call(body, f);

    if (has('comp_name') && !String(body.comp_name ?? '').trim()) {
      return res.status(400).json({ success: false, error: 'Company name cannot be empty' });
    }

    const sets = [];
    const params = [];
    for (const field of editable) {
      if (!has(field)) continue;
      let value = body[field];
      if (value !== null && typeof value === 'object') continue; // never bind objects
      if (value === undefined || value === '') value = null;
      if (typeof value === 'string') value = value.trim();
      sets.push(`${field} = ?`);
      params.push(value);
    }
    if (typeof body.company_image === 'string' && body.company_image.trim()) {
      sets.push('company_image = ?');
      params.push(body.company_image.trim());
    }

    if (sets.length === 0) {
      return res.status(400).json({ success: false, error: 'Nothing to update' });
    }

    const query = `UPDATE py_paysystem SET ${sets.join(', ')} WHERE Id = ?`;
    params.push(id);

    const [result] = await pool.query(query, params);

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        error: 'Pay system not found'
      });
    }

    companySettings.clearCache();

    res.json({
      success: true,
      message: 'Pay system updated successfully'
    });
  } catch (error) {
    console.error('Error updating pay system:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update pay system'
    });
  }
});

// DELETE - Delete pay system (soft delete recommended in production)
router.delete('/paysystem/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    const query = 'DELETE FROM py_paysystem WHERE Id = ?';
    const [result] = await pool.query(query, [id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        error: 'Pay system not found'
      });
    }

    companySettings.clearCache();

    res.json({
      success: true,
      message: 'Pay system deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting pay system:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete pay system'
    });
  }
});

module.exports = router;