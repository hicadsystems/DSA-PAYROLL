-- =====================================================================
-- DSA MONTH-END: SAVE TAX (PY02) TO PAY HISTORY
-- ---------------------------------------------------------------------
-- Payroll classes : CIVILIAN (dsa_hicaddata1) and MILITARY (dsa_hicaddata)
--
-- THE PROBLEM
--   PAYE is calculated into py_mastercum (his_taxmth). Month-end
--   (py_py37Monthend) copied net pay to py_payhistory as PY01, but never
--   copied tax, so py_payhistory had no PY02 line. Control sheets and
--   payslips for previous months therefore showed no tax, and the
--   control sheet did not balance.
--
-- HOW TO RUN
--   1. Take a backup first.
--   2. Run this whole script once, top to bottom, as root, in MySQL
--      Workbench or the mysql command line.
--   3. Look at the checks at the bottom (PART 3): for every month already
--      closed this year, tax_in_mastercum and py02_in_payhistory should
--      be equal. The military class shows no rows with tax (nobody there
--      is taxed).
--
-- WHAT IT DOES
--   PART 1  Replaces py_py37Monthend: same steps as before, plus a new
--           STEP 3B that copies his_taxmth to py_payhistory as PY02
--           (with tax to date in totpaidtodate). Nothing else changes.
--   PART 2  Backfill: for each month already closed this payroll year,
--           copies that month's tax from py_mastercum into py_payhistory
--           as PY02. Safe to run more than once (it overwrites, it does
--           not add). Earlier years cannot be backfilled: their tax is no
--           longer in py_mastercum.
--   PART 3  Checks.
-- =====================================================================

-- =====================================================================
-- PART 1: month-end procedure with the tax step
-- =====================================================================
DELIMITER $$
-- ---------------- dsa_hicaddata1 ----------------
DROP PROCEDURE IF EXISTS `dsa_hicaddata1`.`py_py37Monthend`$$
CREATE DEFINER=`root`@`localhost` PROCEDURE `dsa_hicaddata1`.`py_py37Monthend`(
    IN p_thismonth TINYINT,
    IN p_thisyear SMALLINT,
    IN p_id_user VARCHAR(20)
)
BEGIN
    DECLARE v_start DATETIME DEFAULT NOW();
    DECLARE v_count_payded INT DEFAULT 0;
    DECLARE v_count_cum INT DEFAULT 0;
    DECLARE v_count_tax INT DEFAULT 0;

    -- Exception handler for rollback
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        INSERT IGNORE INTO py_performance_log (
            procedure_name, process_year, process_month, status,
            started_at, completed_at, error_details
        ) VALUES (
            'py_py37Monthend', p_thisyear, p_thismonth, 'FAILED',
            v_start, NOW(),
            CONCAT('Month-end failed by ', COALESCE(p_id_user,''))
        );
        RESIGNAL;
    END;

    START TRANSACTION;

    -- STEP 1: INITIALIZE CURRENT MONTH IN py_payhistory (unchanged)
    SET @sql = CONCAT('
        UPDATE py_payhistory
        SET amtthismth', p_thismonth, ' = 0,
            bankacnumber', p_thismonth, ' = '''',
            bankbranch', p_thismonth, ' = '''',
            bankcode', p_thismonth, ' = '''',
            loan', p_thismonth, ' = 0,
            nmth', p_thismonth, ' = 0,
            payindic', p_thismonth, ' = '''',
            Initialloan', p_thismonth, ' = 0,
            totpaidtodate', p_thismonth, ' = 0,
            totamtpayable', p_thismonth, ' = 0
        WHERE his_year = ', p_thisyear
    );
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;

    -- STEP 2: TRANSFER DATA FROM py_masterpayded (unchanged)
    SET @sql = CONCAT('
        INSERT INTO py_payhistory (
            his_empno, his_year, his_type, createdby, datecreated,
            amtthismth', p_thismonth, ',
            totamtpayable', p_thismonth, ',
            totpaidtodate', p_thismonth, ',
            Initialloan', p_thismonth, ',
            payindic', p_thismonth, ',
            nmth', p_thismonth, '
        )
        SELECT
            his_empno, ', p_thisyear, ', his_type, createdby, datecreated,
            IFNULL(amtthismth, 0),
            IFNULL(totamtpayable, 0),
            IFNULL(totpaidtodate, 0),
            IFNULL(Initialloan, 0),
            IFNULL(payindic, ''''),
            IFNULL(nmth, 0)
        FROM py_masterpayded
        WHERE IFNULL(amtthismth, 0) > 0
          AND LEFT(IFNULL(his_type,''''), 2) <> ''FP''
        ON DUPLICATE KEY UPDATE
            amtthismth', p_thismonth, ' = VALUES(amtthismth', p_thismonth, '),
            totamtpayable', p_thismonth, ' = VALUES(totamtpayable', p_thismonth, '),
            totpaidtodate', p_thismonth, ' = VALUES(totpaidtodate', p_thismonth, '),
            Initialloan', p_thismonth, ' = VALUES(Initialloan', p_thismonth, '),
            payindic', p_thismonth, ' = VALUES(payindic', p_thismonth, '),
            nmth', p_thismonth, ' = VALUES(nmth', p_thismonth, '),
            createdby = VALUES(createdby)
    ');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    SET v_count_payded = ROW_COUNT();
    DEALLOCATE PREPARE stmt;

    -- STEP 3: TRANSFER DATA FROM py_mastercum (Net Pay as PY01) (unchanged)
    SET @sql = CONCAT('
        INSERT INTO py_payhistory (
            his_empno, his_year, his_type, createdby, datecreated,
            amtthismth', p_thismonth, ',
            totpaidtodate', p_thismonth, ',
            bankcode', p_thismonth, ',
            bankbranch', p_thismonth, ',
            bankacnumber', p_thismonth, '
        )
        SELECT
            mc.his_empno, ', p_thisyear, ', ''PY01'',
            mc.createdby,
            mc.datecreated,
            IFNULL(mc.his_netmth, 0),
            IFNULL(mc.his_nettodate, 0),
            COALESCE(e.bankcode, ''''),
            COALESCE(e.bankbranch, ''''),
            COALESCE(e.bankacnumber, '''')
        FROM py_mastercum mc
        LEFT JOIN dsa_hicaddata.hr_employees e ON e.empl_id = mc.his_empno
        WHERE mc.his_type = ', p_thismonth, '
        ON DUPLICATE KEY UPDATE
            amtthismth', p_thismonth, ' = VALUES(amtthismth', p_thismonth, '),
            totpaidtodate', p_thismonth, ' = VALUES(totpaidtodate', p_thismonth, '),
            bankcode', p_thismonth, ' = VALUES(bankcode', p_thismonth, '),
            bankbranch', p_thismonth, ' = VALUES(bankbranch', p_thismonth, '),
            bankacnumber', p_thismonth, ' = VALUES(bankacnumber', p_thismonth, '),
            createdby = VALUES(createdby)
    ');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    SET v_count_cum = ROW_COUNT();
    DEALLOCATE PREPARE stmt;

    -- STEP 3B (NEW): TRANSFER TAX FROM py_mastercum AS PY02
    -- PAYE is calculated into py_mastercum.his_taxmth; without this step
    -- tax never reached py_payhistory, so control sheets and payslips for
    -- previous months showed no tax.
    SET @sql = CONCAT('
        INSERT INTO py_payhistory (
            his_empno, his_year, his_type, createdby, datecreated,
            amtthismth', p_thismonth, ',
            totpaidtodate', p_thismonth, '
        )
        SELECT
            mc.his_empno, ', p_thisyear, ', ''PY02'',
            mc.createdby,
            mc.datecreated,
            IFNULL(mc.his_taxmth, 0),
            IFNULL(mc.his_taxtodate, 0)
        FROM py_mastercum mc
        WHERE mc.his_type = ', p_thismonth, '
          AND IFNULL(mc.his_taxmth, 0) <> 0
        ON DUPLICATE KEY UPDATE
            amtthismth', p_thismonth, ' = VALUES(amtthismth', p_thismonth, '),
            totpaidtodate', p_thismonth, ' = VALUES(totpaidtodate', p_thismonth, '),
            createdby = VALUES(createdby)
    ');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    SET v_count_tax = ROW_COUNT();
    DEALLOCATE PREPARE stmt;

    -- STEP 4: CLEAR WORKING TABLES (No archiving - handled elsewhere)
    -- TRUNCATE TABLE py_payded;
    -- TRUNCATE TABLE py_cumulated;

    COMMIT;

    -- STEP 5: LOG PERFORMANCE (if table exists)
    INSERT IGNORE INTO py_performance_log (
        procedure_name, process_year, process_month,
        records_processed, execution_time_ms,
        started_at, completed_at, status
    ) VALUES (
        'py_py37Monthend', p_thisyear, p_thismonth,
        v_count_payded + v_count_cum + v_count_tax,
        TIMESTAMPDIFF(MICROSECOND, v_start, NOW()) / 1000,
        v_start, NOW(), 'SUCCESS'
    );

    -- Return success information
    SELECT
        'SUCCESS' AS status,
        p_thisyear AS process_year,
        p_thismonth AS process_month,
        v_count_payded AS payded_rows_processed,
        v_count_cum AS mastercum_rows_processed,
        v_count_tax AS tax_rows_processed,
        v_count_payded + v_count_cum + v_count_tax AS total_rows,
        CONCAT(TIMESTAMPDIFF(SECOND, v_start, NOW()), 's') AS execution_time;
END$$
-- ---------------- dsa_hicaddata ----------------
DROP PROCEDURE IF EXISTS `dsa_hicaddata`.`py_py37Monthend`$$
CREATE DEFINER=`root`@`localhost` PROCEDURE `dsa_hicaddata`.`py_py37Monthend`(
    IN p_thismonth TINYINT,
    IN p_thisyear SMALLINT,
    IN p_id_user VARCHAR(20)
)
BEGIN
    DECLARE v_start DATETIME DEFAULT NOW();
    DECLARE v_count_payded INT DEFAULT 0;
    DECLARE v_count_cum INT DEFAULT 0;
    DECLARE v_count_tax INT DEFAULT 0;

    -- Exception handler for rollback
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        INSERT IGNORE INTO py_performance_log (
            procedure_name, process_year, process_month, status,
            started_at, completed_at, error_details
        ) VALUES (
            'py_py37Monthend', p_thisyear, p_thismonth, 'FAILED',
            v_start, NOW(),
            CONCAT('Month-end failed by ', COALESCE(p_id_user,''))
        );
        RESIGNAL;
    END;

    START TRANSACTION;

    -- STEP 1: INITIALIZE CURRENT MONTH IN py_payhistory (unchanged)
    SET @sql = CONCAT('
        UPDATE py_payhistory
        SET amtthismth', p_thismonth, ' = 0,
            bankacnumber', p_thismonth, ' = '''',
            bankbranch', p_thismonth, ' = '''',
            bankcode', p_thismonth, ' = '''',
            loan', p_thismonth, ' = 0,
            nmth', p_thismonth, ' = 0,
            payindic', p_thismonth, ' = '''',
            Initialloan', p_thismonth, ' = 0,
            totpaidtodate', p_thismonth, ' = 0,
            totamtpayable', p_thismonth, ' = 0
        WHERE his_year = ', p_thisyear
    );
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;

    -- STEP 2: TRANSFER DATA FROM py_masterpayded (unchanged)
    SET @sql = CONCAT('
        INSERT INTO py_payhistory (
            his_empno, his_year, his_type, createdby, datecreated,
            amtthismth', p_thismonth, ',
            totamtpayable', p_thismonth, ',
            totpaidtodate', p_thismonth, ',
            Initialloan', p_thismonth, ',
            payindic', p_thismonth, ',
            nmth', p_thismonth, '
        )
        SELECT
            his_empno, ', p_thisyear, ', his_type, createdby, datecreated,
            IFNULL(amtthismth, 0),
            IFNULL(totamtpayable, 0),
            IFNULL(totpaidtodate, 0),
            IFNULL(Initialloan, 0),
            IFNULL(payindic, ''''),
            IFNULL(nmth, 0)
        FROM py_masterpayded
        WHERE IFNULL(amtthismth, 0) > 0
          AND LEFT(IFNULL(his_type,''''), 2) <> ''FP''
        ON DUPLICATE KEY UPDATE
            amtthismth', p_thismonth, ' = VALUES(amtthismth', p_thismonth, '),
            totamtpayable', p_thismonth, ' = VALUES(totamtpayable', p_thismonth, '),
            totpaidtodate', p_thismonth, ' = VALUES(totpaidtodate', p_thismonth, '),
            Initialloan', p_thismonth, ' = VALUES(Initialloan', p_thismonth, '),
            payindic', p_thismonth, ' = VALUES(payindic', p_thismonth, '),
            nmth', p_thismonth, ' = VALUES(nmth', p_thismonth, '),
            createdby = VALUES(createdby)
    ');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    SET v_count_payded = ROW_COUNT();
    DEALLOCATE PREPARE stmt;

    -- STEP 3: TRANSFER DATA FROM py_mastercum (Net Pay as PY01) (unchanged)
    SET @sql = CONCAT('
        INSERT INTO py_payhistory (
            his_empno, his_year, his_type, createdby, datecreated,
            amtthismth', p_thismonth, ',
            totpaidtodate', p_thismonth, ',
            bankcode', p_thismonth, ',
            bankbranch', p_thismonth, ',
            bankacnumber', p_thismonth, '
        )
        SELECT
            mc.his_empno, ', p_thisyear, ', ''PY01'',
            mc.createdby,
            mc.datecreated,
            IFNULL(mc.his_netmth, 0),
            IFNULL(mc.his_nettodate, 0),
            COALESCE(e.bankcode, ''''),
            COALESCE(e.bankbranch, ''''),
            COALESCE(e.bankacnumber, '''')
        FROM py_mastercum mc
        LEFT JOIN dsa_hicaddata.hr_employees e ON e.empl_id = mc.his_empno
        WHERE mc.his_type = ', p_thismonth, '
        ON DUPLICATE KEY UPDATE
            amtthismth', p_thismonth, ' = VALUES(amtthismth', p_thismonth, '),
            totpaidtodate', p_thismonth, ' = VALUES(totpaidtodate', p_thismonth, '),
            bankcode', p_thismonth, ' = VALUES(bankcode', p_thismonth, '),
            bankbranch', p_thismonth, ' = VALUES(bankbranch', p_thismonth, '),
            bankacnumber', p_thismonth, ' = VALUES(bankacnumber', p_thismonth, '),
            createdby = VALUES(createdby)
    ');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    SET v_count_cum = ROW_COUNT();
    DEALLOCATE PREPARE stmt;

    -- STEP 3B (NEW): TRANSFER TAX FROM py_mastercum AS PY02
    -- PAYE is calculated into py_mastercum.his_taxmth; without this step
    -- tax never reached py_payhistory, so control sheets and payslips for
    -- previous months showed no tax.
    SET @sql = CONCAT('
        INSERT INTO py_payhistory (
            his_empno, his_year, his_type, createdby, datecreated,
            amtthismth', p_thismonth, ',
            totpaidtodate', p_thismonth, '
        )
        SELECT
            mc.his_empno, ', p_thisyear, ', ''PY02'',
            mc.createdby,
            mc.datecreated,
            IFNULL(mc.his_taxmth, 0),
            IFNULL(mc.his_taxtodate, 0)
        FROM py_mastercum mc
        WHERE mc.his_type = ', p_thismonth, '
          AND IFNULL(mc.his_taxmth, 0) <> 0
        ON DUPLICATE KEY UPDATE
            amtthismth', p_thismonth, ' = VALUES(amtthismth', p_thismonth, '),
            totpaidtodate', p_thismonth, ' = VALUES(totpaidtodate', p_thismonth, '),
            createdby = VALUES(createdby)
    ');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    SET v_count_tax = ROW_COUNT();
    DEALLOCATE PREPARE stmt;

    -- STEP 4: CLEAR WORKING TABLES (No archiving - handled elsewhere)
    -- TRUNCATE TABLE py_payded;
    -- TRUNCATE TABLE py_cumulated;

    COMMIT;

    -- STEP 5: LOG PERFORMANCE (if table exists)
    INSERT IGNORE INTO py_performance_log (
        procedure_name, process_year, process_month,
        records_processed, execution_time_ms,
        started_at, completed_at, status
    ) VALUES (
        'py_py37Monthend', p_thisyear, p_thismonth,
        v_count_payded + v_count_cum + v_count_tax,
        TIMESTAMPDIFF(MICROSECOND, v_start, NOW()) / 1000,
        v_start, NOW(), 'SUCCESS'
    );

    -- Return success information
    SELECT
        'SUCCESS' AS status,
        p_thisyear AS process_year,
        p_thismonth AS process_month,
        v_count_payded AS payded_rows_processed,
        v_count_cum AS mastercum_rows_processed,
        v_count_tax AS tax_rows_processed,
        v_count_payded + v_count_cum + v_count_tax AS total_rows,
        CONCAT(TIMESTAMPDIFF(SECOND, v_start, NOW()), 's') AS execution_time;
END$$
DELIMITER ;

-- =====================================================================
-- PART 2: backfill PY02 for the months already closed this year
-- =====================================================================
DELIMITER $$
DROP PROCEDURE IF EXISTS `dsa_hicaddata1`.`tmp_backfill_py02`$$
CREATE PROCEDURE `dsa_hicaddata1`.`tmp_backfill_py02`()
BEGIN
    DECLARE v_year SMALLINT;
    DECLARE v_curmonth TINYINT;
    DECLARE m TINYINT DEFAULT 1;

    SELECT ord, mth INTO v_year, v_curmonth
    FROM `dsa_hicaddata1`.py_stdrate WHERE type = 'BT05' LIMIT 1;

    -- Months already closed this payroll year (1 .. current month - 1)
    WHILE m < v_curmonth DO
        SET @sql = CONCAT('
            INSERT INTO `dsa_hicaddata1`.py_payhistory (
                his_empno, his_year, his_type, createdby, datecreated,
                amtthismth', m, ', totpaidtodate', m, '
            )
            SELECT mc.his_empno, ', v_year, ', ''PY02'', mc.createdby, mc.datecreated,
                   IFNULL(mc.his_taxmth, 0), IFNULL(mc.his_taxtodate, 0)
            FROM `dsa_hicaddata1`.py_mastercum mc
            WHERE mc.his_type = ', m, '
              AND IFNULL(mc.his_taxmth, 0) <> 0
            ON DUPLICATE KEY UPDATE
                amtthismth', m, ' = VALUES(amtthismth', m, '),
                totpaidtodate', m, ' = VALUES(totpaidtodate', m, ')
        ');
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
        SET m = m + 1;
    END WHILE;
END$$
DROP PROCEDURE IF EXISTS `dsa_hicaddata`.`tmp_backfill_py02`$$
CREATE PROCEDURE `dsa_hicaddata`.`tmp_backfill_py02`()
BEGIN
    DECLARE v_year SMALLINT;
    DECLARE v_curmonth TINYINT;
    DECLARE m TINYINT DEFAULT 1;

    SELECT ord, mth INTO v_year, v_curmonth
    FROM `dsa_hicaddata`.py_stdrate WHERE type = 'BT05' LIMIT 1;

    -- Months already closed this payroll year (1 .. current month - 1)
    WHILE m < v_curmonth DO
        SET @sql = CONCAT('
            INSERT INTO `dsa_hicaddata`.py_payhistory (
                his_empno, his_year, his_type, createdby, datecreated,
                amtthismth', m, ', totpaidtodate', m, '
            )
            SELECT mc.his_empno, ', v_year, ', ''PY02'', mc.createdby, mc.datecreated,
                   IFNULL(mc.his_taxmth, 0), IFNULL(mc.his_taxtodate, 0)
            FROM `dsa_hicaddata`.py_mastercum mc
            WHERE mc.his_type = ', m, '
              AND IFNULL(mc.his_taxmth, 0) <> 0
            ON DUPLICATE KEY UPDATE
                amtthismth', m, ' = VALUES(amtthismth', m, '),
                totpaidtodate', m, ' = VALUES(totpaidtodate', m, ')
        ');
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
        SET m = m + 1;
    END WHILE;
END$$
DELIMITER ;

CALL `dsa_hicaddata1`.`tmp_backfill_py02`();
DROP PROCEDURE IF EXISTS `dsa_hicaddata1`.`tmp_backfill_py02`;
CALL `dsa_hicaddata`.`tmp_backfill_py02`();
DROP PROCEDURE IF EXISTS `dsa_hicaddata`.`tmp_backfill_py02`;

-- =====================================================================
-- PART 3: checks
-- =====================================================================
-- dsa_hicaddata1: PY02 tax now in py_payhistory, per month of the current year,
-- next to the tax in py_mastercum. The two totals should match.
SELECT m.mth AS month,
       (SELECT ROUND(SUM(his_taxmth), 2) FROM `dsa_hicaddata1`.py_mastercum WHERE his_type = m.mth) AS tax_in_mastercum,
       ROUND(SUM(CASE m.mth
           WHEN 1 THEN ph.amtthismth1 WHEN 2 THEN ph.amtthismth2 WHEN 3 THEN ph.amtthismth3
           WHEN 4 THEN ph.amtthismth4 WHEN 5 THEN ph.amtthismth5 WHEN 6 THEN ph.amtthismth6
           WHEN 7 THEN ph.amtthismth7 WHEN 8 THEN ph.amtthismth8 WHEN 9 THEN ph.amtthismth9
           WHEN 10 THEN ph.amtthismth10 WHEN 11 THEN ph.amtthismth11 WHEN 12 THEN ph.amtthismth12
       END), 2) AS py02_in_payhistory
FROM (SELECT 1 mth UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6
      UNION SELECT 7 UNION SELECT 8 UNION SELECT 9 UNION SELECT 10 UNION SELECT 11 UNION SELECT 12) m
JOIN `dsa_hicaddata1`.py_stdrate sr ON sr.type = 'BT05' AND m.mth < sr.mth
LEFT JOIN `dsa_hicaddata1`.py_payhistory ph ON ph.his_year = sr.ord AND ph.his_type = 'PY02'
GROUP BY m.mth
ORDER BY m.mth;

-- dsa_hicaddata: PY02 tax now in py_payhistory, per month of the current year,
-- next to the tax in py_mastercum. The two totals should match.
SELECT m.mth AS month,
       (SELECT ROUND(SUM(his_taxmth), 2) FROM `dsa_hicaddata`.py_mastercum WHERE his_type = m.mth) AS tax_in_mastercum,
       ROUND(SUM(CASE m.mth
           WHEN 1 THEN ph.amtthismth1 WHEN 2 THEN ph.amtthismth2 WHEN 3 THEN ph.amtthismth3
           WHEN 4 THEN ph.amtthismth4 WHEN 5 THEN ph.amtthismth5 WHEN 6 THEN ph.amtthismth6
           WHEN 7 THEN ph.amtthismth7 WHEN 8 THEN ph.amtthismth8 WHEN 9 THEN ph.amtthismth9
           WHEN 10 THEN ph.amtthismth10 WHEN 11 THEN ph.amtthismth11 WHEN 12 THEN ph.amtthismth12
       END), 2) AS py02_in_payhistory
FROM (SELECT 1 mth UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6
      UNION SELECT 7 UNION SELECT 8 UNION SELECT 9 UNION SELECT 10 UNION SELECT 11 UNION SELECT 12) m
JOIN `dsa_hicaddata`.py_stdrate sr ON sr.type = 'BT05' AND m.mth < sr.mth
LEFT JOIN `dsa_hicaddata`.py_payhistory ph ON ph.his_year = sr.ord AND ph.his_type = 'PY02'
GROUP BY m.mth
ORDER BY m.mth;

