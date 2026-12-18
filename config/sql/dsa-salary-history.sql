-- ============================================================================
-- Salary History for DSA: table py_websalaryhistory and procedure
-- py_generate_salary_history, ported from NAVY.
--
-- Run once on EACH payroll-class database of DSA (USE <class db>; then this
-- script). Safe to run again: the table is created only if missing and the
-- procedure is replaced.
--
-- Differences from NAVY:
--  * The master database (hr_employees, py_bank, ...) is not hard-coded: it is
--    the current database name without trailing digits, as the app names them
--    (e.g. xxx_hicaddata1 -> xxx_hicaddata; the master itself keeps its name).
--  * Service numbers up to 25 characters.
--  * Staff with an exit date still ahead are included (same rule as Current
--    Personnel); staff whose exit date has passed are left out.
--  * IPPIS kept as in NAVY (only used when the IPPIS box is ticked; needs
--    py_ipis_payhistory and py_elementtype.ipis).
-- ============================================================================

CREATE TABLE IF NOT EXISTS `py_websalaryhistory` (
  `id` int NOT NULL AUTO_INCREMENT,
  `work_station` varchar(50) COLLATE utf8mb4_unicode_ci NOT NULL,
  `numb` varchar(25) COLLATE utf8mb4_unicode_ci NOT NULL,
  `surname` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `othername` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `payclass` varchar(2) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `his_type` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `description` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `bpc` varchar(2) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `bpa` varchar(25) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `source` varchar(5) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `fromperiod` varchar(6) COLLATE utf8mb4_unicode_ci NOT NULL,
  `toperiod` varchar(6) COLLATE utf8mb4_unicode_ci NOT NULL,
  `period1` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt1` decimal(15,2) DEFAULT '0.00',
  `period2` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt2` decimal(15,2) DEFAULT '0.00',
  `period3` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt3` decimal(15,2) DEFAULT '0.00',
  `period4` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt4` decimal(15,2) DEFAULT '0.00',
  `period5` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt5` decimal(15,2) DEFAULT '0.00',
  `period6` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt6` decimal(15,2) DEFAULT '0.00',
  `period7` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt7` decimal(15,2) DEFAULT '0.00',
  `period8` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt8` decimal(15,2) DEFAULT '0.00',
  `period9` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt9` decimal(15,2) DEFAULT '0.00',
  `period10` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt10` decimal(15,2) DEFAULT '0.00',
  `period11` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt11` decimal(15,2) DEFAULT '0.00',
  `period12` varchar(6) COLLATE utf8mb4_unicode_ci DEFAULT '',
  `amt12` decimal(15,2) DEFAULT '0.00',
  `generated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_wsh_station_numb` (`work_station`,`numb`),
  KEY `idx_wsh_station_range` (`work_station`,`fromperiod`,`toperiod`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- an older copy of the table may have shorter service numbers
ALTER TABLE `py_websalaryhistory` MODIFY `numb` varchar(25) COLLATE utf8mb4_unicode_ci NOT NULL;

DROP PROCEDURE IF EXISTS `py_generate_salary_history`;
DELIMITER $$
CREATE PROCEDURE `py_generate_salary_history`(
    IN p_empnumber    VARCHAR(25),
    IN p_lastno       VARCHAR(25),
    IN p_fromperiod   VARCHAR(6),   -- YYYYMM
    IN p_toperiod     VARCHAR(6),   -- YYYYMM
    IN p_payrollclass VARCHAR(2),
    IN p_username     VARCHAR(50),
    IN p_printind     CHAR(1),
    IN p_useippis     CHAR(1)       -- 'Y' or 'N'
)
BEGIN
    DECLARE v_fromyear   VARCHAR(4);
    DECLARE v_frommonth  INT;
    DECLARE v_toyear     VARCHAR(4);
    DECLARE v_tomonth    INT;
    DECLARE v_numperiods INT;
    DECLARE v_col        INT DEFAULT 1;
    DECLARE v_curyear    VARCHAR(4);
    DECLARE v_curmonth   INT;
    DECLARE v_curperiod  VARCHAR(6);
    DECLARE v_master     VARCHAR(64);

    -- master database: this database's name without trailing digits
    SET v_master = REGEXP_REPLACE(DATABASE(), '[0-9]+$', '');

    SET v_fromyear  = SUBSTRING(p_fromperiod, 1, 4);
    SET v_frommonth = CAST(SUBSTRING(p_fromperiod, 5, 2) AS UNSIGNED);
    SET v_toyear    = SUBSTRING(p_toperiod, 1, 4);
    SET v_tomonth   = CAST(SUBSTRING(p_toperiod, 5, 2) AS UNSIGNED);

    SET v_numperiods = (CAST(v_toyear AS UNSIGNED) - CAST(v_fromyear AS UNSIGNED)) * 12
                     + (v_tomonth - v_frommonth) + 1;

    IF v_numperiods > 12 THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Date range exceeds 12 months. Please select a range of up to 12 months.';
    END IF;

    IF v_numperiods < 1 THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'From period must be before or equal to To period.';
    END IF;

    -- explicit collation: the parameters take the database default, which can
    -- differ from the table's
    DELETE FROM py_websalaryhistory
    WHERE work_station = p_username COLLATE utf8mb4_unicode_ci
      AND fromperiod = p_fromperiod COLLATE utf8mb4_unicode_ci
      AND toperiod = p_toperiod COLLATE utf8mb4_unicode_ci;

    -- Build employee temp table (master tables named at run time)
    DROP TEMPORARY TABLE IF EXISTS temp_employees;
    SET @sh_pc = p_payrollclass; SET @sh_pi = p_printind; SET @sh_from = p_empnumber; SET @sh_to = p_lastno;
    SET @sql_emp = CONCAT(
        'CREATE TEMPORARY TABLE temp_employees AS ',
        'SELECT e.EMPL_ID COLLATE utf8mb4_unicode_ci AS EMPL_ID, e.Surname, e.othername ',
        'FROM `', v_master, '`.hr_employees e ',
        'WHERE e.payrollclass = ? ',
        '  AND (REPLACE(IFNULL(e.dateleft, ''''), ''-'', '''') = '''' ',
        '       OR REPLACE(e.dateleft, ''-'', '''') > DATE_FORMAT(CURDATE(), ''%Y%m%d'')) ',
        '  AND (? = ''0'' OR (e.EMPL_ID >= ? AND e.EMPL_ID <= ?))'
    );
    PREPARE stmt_emp FROM @sql_emp;
    EXECUTE stmt_emp USING @sh_pc, @sh_pi, @sh_from, @sh_to;
    DEALLOCATE PREPARE stmt_emp;

    CREATE INDEX idx_empid ON temp_employees(EMPL_ID);

    DROP TEMPORARY TABLE IF EXISTS temp_hist_staging;
    CREATE TEMPORARY TABLE temp_hist_staging (
        numb        VARCHAR(25),
        his_type    VARCHAR(10),
        description VARCHAR(30),
        bpc         VARCHAR(2),
        bpa         VARCHAR(25),
        source      VARCHAR(5),
        amt1 DECIMAL(15,2) DEFAULT 0,
        amt2 DECIMAL(15,2) DEFAULT 0,
        amt3 DECIMAL(15,2) DEFAULT 0,
        amt4 DECIMAL(15,2) DEFAULT 0,
        amt5 DECIMAL(15,2) DEFAULT 0,
        amt6 DECIMAL(15,2) DEFAULT 0,
        amt7 DECIMAL(15,2) DEFAULT 0,
        amt8 DECIMAL(15,2) DEFAULT 0,
        amt9 DECIMAL(15,2) DEFAULT 0,
        amt10 DECIMAL(15,2) DEFAULT 0,
        amt11 DECIMAL(15,2) DEFAULT 0,
        amt12 DECIMAL(15,2) DEFAULT 0,
        PRIMARY KEY (numb, his_type)
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    SET v_col = 1;
    SET v_curyear  = v_fromyear;
    SET v_curmonth = v_frommonth;

    WHILE v_col <= v_numperiods DO

        SET v_curperiod = CONCAT(v_curyear, LPAD(v_curmonth, 2, '0'));

        -- Pay history amounts for this period
        DROP TEMPORARY TABLE IF EXISTS temp_period_navy;
        SET @sql_navy = CONCAT(
            'CREATE TEMPORARY TABLE temp_period_navy AS ',
            'SELECT ',
            '  ph.his_empno COLLATE utf8mb4_unicode_ci AS his_empno, ',
            '  ph.his_type COLLATE utf8mb4_unicode_ci AS his_type, ',
            '  LEFT(pet.elmdesc, 30) as elmdesc, ',
            '  IFNULL(ph.amtthismth', v_curmonth, ', 0) as amt, ',
            '  CASE ',
            '    WHEN LEFT(ph.his_type, 2) IN (''BP'', ''BT'') THEN ''BP'' ',
            '    WHEN LEFT(ph.his_type, 2) = ''PT'' THEN ''PT'' ',
            '    WHEN LEFT(ph.his_type, 2) IN (''PR'', ''PL'') THEN ''PR'' ',
            '    ELSE ''OT'' ',
            '  END as bpc, ',
            '  CASE ',
            '    WHEN LEFT(ph.his_type, 2) IN (''BP'', ''BT'') THEN ''TAXABLE PAYMENT'' ',
            '    WHEN LEFT(ph.his_type, 2) = ''PT'' THEN ''NON-TAXABLE PAYMENT'' ',
            '    WHEN LEFT(ph.his_type, 2) IN (''PR'', ''PL'') THEN ''DEDUCTIONS'' ',
            '    ELSE ''OTHER'' ',
            '  END as bpa ',
            'FROM py_payhistory ph ',
            'INNER JOIN py_elementtype pet ON ph.his_type = pet.paymenttype ',
            'WHERE ph.his_empno COLLATE utf8mb4_unicode_ci IN (SELECT EMPL_ID FROM temp_employees) ',
            '  AND ph.his_year = ''', v_curyear, ''' ',
            '  AND ph.his_type <> ''PY01'' ',
            '  AND IFNULL(ph.amtthismth', v_curmonth, ', 0) > 0 ',
            '  AND LEFT(ph.his_type, 2) <> ''FP'' ',
            IF(p_useippis = 'Y', '  AND IFNULL(pet.ipis, ''No'') <> ''Yes'' ', ''),
            'GROUP BY ph.his_empno, ph.his_type, LEFT(pet.elmdesc, 30)'
        );
        PREPARE stmt_navy FROM @sql_navy;
        EXECUTE stmt_navy;
        DEALLOCATE PREPARE stmt_navy;

        CREATE INDEX idx_pn_empno ON temp_period_navy(his_empno);

        IF p_useippis = 'Y' THEN
            DROP TEMPORARY TABLE IF EXISTS temp_period_ippis;
            CREATE TEMPORARY TABLE temp_period_ippis AS
            SELECT
                ip.numb COLLATE utf8mb4_unicode_ci as his_empno,
                ip.type COLLATE utf8mb4_unicode_ci as his_type,
                LEFT(ip.bp, 30) as elmdesc,
                MAX(ip.bpm) as amt,
                CASE WHEN ip.bpc = 'PL' THEN 'PR' ELSE ip.bpc END as bpc,
                CASE
                    WHEN ip.bpc = 'PL' OR (ip.bpc = 'PR' AND IFNULL(ip.bpa, '') = '')
                    THEN 'DEDUCTIONS'
                    ELSE IFNULL(ip.bpa, '')
                END as bpa
            FROM py_ipis_payhistory ip
            WHERE ip.period = v_curperiod
              AND ip.numb COLLATE utf8mb4_unicode_ci IN (SELECT EMPL_ID FROM temp_employees)
            GROUP BY ip.numb, ip.type, LEFT(ip.bp, 30), ip.bpc, ip.bpa;

            CREATE INDEX idx_pi_empno ON temp_period_ippis(his_empno);

            DROP TEMPORARY TABLE IF EXISTS temp_pi_emps;
            CREATE TEMPORARY TABLE temp_pi_emps AS
            SELECT DISTINCT his_empno FROM temp_period_ippis;
            CREATE INDEX idx_pie_empno ON temp_pi_emps(his_empno);

            DROP TEMPORARY TABLE IF EXISTS temp_pi_types;
            CREATE TEMPORARY TABLE temp_pi_types AS
            SELECT DISTINCT his_empno, his_type FROM temp_period_ippis;
            CREATE INDEX idx_pit_empno_type ON temp_pi_types(his_empno, his_type);

            SET @sql_upsert_ippis = CONCAT(
                'INSERT INTO temp_hist_staging (numb, his_type, description, bpc, bpa, source, amt', v_col, ') ',
                'SELECT ip.his_empno, ip.his_type, ip.elmdesc, ip.bpc, ip.bpa, ''IPPIS'', ip.amt ',
                'FROM temp_period_ippis ip ',
                'ON DUPLICATE KEY UPDATE ',
                '  amt', v_col, ' = VALUES(amt', v_col, '), ',
                '  source = CASE WHEN source = ''NAVY'' THEN ''BOTH'' ELSE source END'
            );
            PREPARE stmt_ui FROM @sql_upsert_ippis;
            EXECUTE stmt_ui;
            DEALLOCATE PREPARE stmt_ui;

            SET @sql_upsert_navy_fb = CONCAT(
                'INSERT INTO temp_hist_staging (numb, his_type, description, bpc, bpa, source, amt', v_col, ') ',
                'SELECT pn.his_empno, pn.his_type, pn.elmdesc, pn.bpc, pn.bpa, ''NAVY'', pn.amt ',
                'FROM temp_period_navy pn ',
                'LEFT JOIN temp_pi_emps pie ON pie.his_empno = pn.his_empno ',
                'LEFT JOIN temp_pi_types pit ON pit.his_empno = pn.his_empno AND pit.his_type = pn.his_type ',
                'WHERE (pie.his_empno IS NULL OR pit.his_type IS NULL) ',
                'ON DUPLICATE KEY UPDATE ',
                '  amt', v_col, ' = VALUES(amt', v_col, ')'
            );
            PREPARE stmt_unf FROM @sql_upsert_navy_fb;
            EXECUTE stmt_unf;
            DEALLOCATE PREPARE stmt_unf;

            DROP TEMPORARY TABLE IF EXISTS temp_period_ippis;
            DROP TEMPORARY TABLE IF EXISTS temp_pi_emps;
            DROP TEMPORARY TABLE IF EXISTS temp_pi_types;
        ELSE
            SET @sql_upsert_navy = CONCAT(
                'INSERT INTO temp_hist_staging (numb, his_type, description, bpc, bpa, source, amt', v_col, ') ',
                'SELECT pn.his_empno, pn.his_type, pn.elmdesc, pn.bpc, pn.bpa, ''NAVY'', pn.amt ',
                'FROM temp_period_navy pn ',
                'ON DUPLICATE KEY UPDATE ',
                '  amt', v_col, ' = VALUES(amt', v_col, ')'
            );
            PREPARE stmt_un FROM @sql_upsert_navy;
            EXECUTE stmt_un;
            DEALLOCATE PREPARE stmt_un;
        END IF;

        DROP TEMPORARY TABLE IF EXISTS temp_period_navy;

        SET v_curmonth = v_curmonth + 1;
        IF v_curmonth > 12 THEN
            SET v_curmonth = 1;
            SET v_curyear = CAST(CAST(v_curyear AS UNSIGNED) + 1 AS CHAR);
        END IF;
        SET v_col = v_col + 1;
    END WHILE;

    -- Period labels period1..period12
    SET v_col = 1;
    SET v_curyear  = v_fromyear;
    SET v_curmonth = v_frommonth;
    SET @p1=''; SET @p2=''; SET @p3=''; SET @p4='';
    SET @p5=''; SET @p6=''; SET @p7=''; SET @p8='';
    SET @p9=''; SET @p10=''; SET @p11=''; SET @p12='';

    WHILE v_col <= v_numperiods DO
        SET @curp = CONCAT(v_curyear, LPAD(v_curmonth, 2, '0'));
        CASE v_col
            WHEN 1 THEN SET @p1 = @curp;
            WHEN 2 THEN SET @p2 = @curp;
            WHEN 3 THEN SET @p3 = @curp;
            WHEN 4 THEN SET @p4 = @curp;
            WHEN 5 THEN SET @p5 = @curp;
            WHEN 6 THEN SET @p6 = @curp;
            WHEN 7 THEN SET @p7 = @curp;
            WHEN 8 THEN SET @p8 = @curp;
            WHEN 9 THEN SET @p9 = @curp;
            WHEN 10 THEN SET @p10 = @curp;
            WHEN 11 THEN SET @p11 = @curp;
            WHEN 12 THEN SET @p12 = @curp;
            ELSE BEGIN END;
        END CASE;
        SET v_curmonth = v_curmonth + 1;
        IF v_curmonth > 12 THEN
            SET v_curmonth = 1;
            SET v_curyear = CAST(CAST(v_curyear AS UNSIGNED) + 1 AS CHAR);
        END IF;
        SET v_col = v_col + 1;
    END WHILE;

    INSERT INTO py_websalaryhistory (
        work_station, numb, surname, othername, payclass,
        his_type, description, bpc, bpa, source,
        fromperiod, toperiod,
        period1,  amt1,  period2,  amt2,  period3,  amt3,
        period4,  amt4,  period5,  amt5,  period6,  amt6,
        period7,  amt7,  period8,  amt8,  period9,  amt9,
        period10, amt10, period11, amt11, period12, amt12
    )
    SELECT
        p_username, s.numb, e.Surname, e.othername, p_payrollclass,
        s.his_type, s.description, s.bpc, s.bpa, s.source,
        p_fromperiod, p_toperiod,
        @p1,  s.amt1,  @p2,  s.amt2,  @p3,  s.amt3,
        @p4,  s.amt4,  @p5,  s.amt5,  @p6,  s.amt6,
        @p7,  s.amt7,  @p8,  s.amt8,  @p9,  s.amt9,
        @p10, s.amt10, @p11, s.amt11, @p12, s.amt12
    FROM temp_hist_staging s
    INNER JOIN temp_employees e ON e.EMPL_ID = s.numb
    ORDER BY s.numb, s.bpc, s.his_type;

    DROP TEMPORARY TABLE IF EXISTS temp_employees;
    DROP TEMPORARY TABLE IF EXISTS temp_hist_staging;
    DROP TEMPORARY TABLE IF EXISTS temp_period_navy;
    DROP TEMPORARY TABLE IF EXISTS temp_period_ippis;
    DROP TEMPORARY TABLE IF EXISTS temp_pi_emps;
    DROP TEMPORARY TABLE IF EXISTS temp_pi_types;

    SELECT
        COUNT(DISTINCT numb)  as total_employees,
        COUNT(*)              as total_records,
        v_numperiods          as periods_processed,
        p_fromperiod          as from_period,
        p_toperiod            as to_period
    FROM py_websalaryhistory
    WHERE work_station = p_username COLLATE utf8mb4_unicode_ci
      AND fromperiod   = p_fromperiod COLLATE utf8mb4_unicode_ci
      AND toperiod     = p_toperiod COLLATE utf8mb4_unicode_ci;
END$$
DELIMITER ;
