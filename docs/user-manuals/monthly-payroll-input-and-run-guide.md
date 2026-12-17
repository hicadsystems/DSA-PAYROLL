# Monthly Payroll Input and Run Guide

This guide covers the usual monthly payroll cycle in DSA Payroll, with monthly payments and deductions entered directly in the system rather than prepared in a new workbook. It also covers preparing employee and pay-element records, calculating payroll, reviewing the results, and advancing to the next period.

Menu names below refer to the application sidebar. Some sections or actions may only be available to users with the appropriate permissions.

## Before entering monthly inputs

1. **Confirm the active payroll class and period.** Check the active class shown in the dashboard header and confirm with your payroll administrator that the system is open for data entry for the intended month and year. Do not enter a month's transactions against the wrong class or period.
2. **Check employee records.** Use [Add New Personnel](../../public/sections/add-personnel.html) to add a new employee or correct their record, and [Current Personnel](../../public/sections/current-personnel.html) to confirm that employees who should be paid are present and active. Review employee identifiers, payroll class, salary group/grade, payment and bank details, and applicable tax, pension, department, and other payroll information.
3. **Check pay-element setup.** In **Reference Tables > Pay Element Description**, confirm that each payment or deduction code to be used exists and is configured correctly. Review its description, active status, function type, frequency, and any relevant limits or dependencies. The [Pay Element Description](../../public/sections/pay-element-description.html) section defines the codes used by input records; it is not itself the month's transaction input screen. Coordinate changes to payroll rules with the authorized payroll administrator.
4. **Review supporting reference tables where applicable.** Payroll results may depend on the salary scale, tax table, pension fund administrator, bank, department, payroll class, and other configured tables. Check and update these through **Reference Tables** or **Administration** before processing if an employee or input depends on them.

## Enter the month's inputs directly in the system

You do not need to create a monthly input workbook. Enter each employee's payment or deduction in **Data Input > Payments/Deductions**:

1. Select **+ Add New**.
2. Search by the employee's name or number and select the correct employee.
3. Select the applicable **Type** (the configured pay element).
4. Enter the approved values in the form, including **Payment Amount**, **Amount to date**, **Pay Indicator**, and **Number of Months** where applicable. Set the marker fields according to your organization's payroll instructions; do not guess their meaning or values.
5. Select **Save**. Confirm that the employee and payment/deduction appear correctly in the list. Repeat for each employee and pay element that has an input for this month.
6. Use the screen's search or **Generate Report** action to review the entries. Correct mistakes in the system before continuing, and avoid entering the same employee/type input twice.

See [Payments/Deductions](../../public/sections/payments-deductions.html). Only enter an item here if its pay element and input method are configured for this screen. If a required pay element is missing or inactive, have an authorized administrator correct **Reference Tables > Pay Element Description** before entering the item.

### Batch upload: Payments/Deductions

Use the **Batch Upload** workflow when an approved spreadsheet or CSV already contains multiple payment/deduction records.

1. Open **Data Input > Payments/Deductions**.
2. Select **Batch Upload** in the top-left of the page.
3. Select **+ New Upload**.
4. Review the on-screen notes. Duplicate **Service Number + Payment/Deduction Type** records are not uploaded.
5. Select **Download Template** and populate the template with the approved monthly data.
6. Select **Upload File**, choose the completed `.xlsx`, `.xls`, or `.csv` file, and enter an optional **Batch Name** for later identification.
7. Select **Upload**.
8. Review the upload summary, validation messages, duplicate count, inactive staff, and any rejected records before continuing.
9. Use **Batch List** to find uploaded batches and review or delete a complete batch where authorized.

![Payments/Deductions batch list](screenshots/payded-batch-upload-authenticated.png)

The uploaded file must contain the approved service numbers and pay element codes. Required template fields are:

| Field | Description |
|---|---|
| Svc. No. | Employee's exact service number |
| Payment Type | Configured payment/deduction type code |
| Amount Payable | Amount approved for the record |
| Payment Indicator | Configured payment indicator |
| Ternor | Number of months/tenor, where applicable |
| Pay Class | Payroll class for routing the record |

Before uploading, reconcile the source file against approved documents and remove duplicate Service Number + Payment/Deduction Type combinations. The batch page returns successful, duplicate, inactive, and rejected rows so they can be corrected and resubmitted.

### Variation to Payments/Deductions

Open **Data Entry > Variation to Payments/Deductions** to create or review employee payment variations. This screen supports **individual entries**:

1. Select **+ Create New**.
2. Search for the employee by name or service number.
3. Select the **Type**.
4. Select **Addition** or **Deduction** under **Select Action**.
5. Enter the **Amount**.
6. Select **Save** and verify the record in the table.

Use **Generate Report** to review variation records and **View Payments/Deductions** to return to the main Payded screen.

![Variation to Payments/Deductions page](screenshots/variation-to-payments-deductions-authenticated.png)

![Create a new variation](screenshots/variation-create-entry-authenticated.png)

**Batch upload limitation:** the current application does not provide a batch-upload control or batch-upload endpoint for **Variation to Payments/Deductions**. Do not prepare or upload a variation file through the Payded batch uploader: the Payded batch template creates regular `py_payded` records and does not populate the variation action field. Enter variations individually until a variation batch-upload function is added and authorized.

### Monthly Allowance Upload (DSA workbook)

**Data Input > Monthly Allowance Upload** keeps the allowances on the DSA workbook in line with Payments/Deductions without reloading them every month:

- A person and payment type with no input yet is loaded once as a **Permanent (P)** input of the sheet's monthly amount **× 12**. The payroll calculation pays 1/12 of it every month.
- When the workbook is uploaded again, each amount is compared with that input. If it differs, the difference (sheet amount − input ÷ 12) is recorded on the input as a **variation** (Add or Deduct) and added to that month's pay; the annual input itself is not changed. Amounts that match are left alone.
- Month-end clears Payments/Deductions, so a variation is paid for that month only. Upload the workbook every month before processing: if an amount still differs it is recorded again; if it is back to the input amount nothing is recorded. In a month with no upload, staff are paid input ÷ 12 and nobody is stopped.
- With **Stop payments for staff not on this sheet** ticked, anyone who has an input for the payment types in the file but is not on the sheet has that input stopped (Delete Marker = Yes), so they are not paid for it.
- The first upload after this change replaces the old monthly (T, tenor 1) entries with annual inputs.
- A new sheet gets its own payment type (the next free PT3XX code). Staff who are not in Personnel are placed in Military or Civilian from the sheet's Salary Group column; if there is none, from how their service number (or rank) looks compared with staff already in Personnel. The preview says which class was used for each such sheet, and the **Payroll class** box there lets you choose it instead. A sheet whose staff cannot be placed is shown as **Not loaded** until a class is chosen.
- **DSS OROGUN SAL** and **DSS Annex Salaries** are DSS salaries. They are paid through payroll (consolidated pay BP303 from the CONSSDSA scale + DSS allowances BT301, less pension, NHF and PAYE), so their amounts are not loaded. The preview checks them instead: the **DSS Salary** tab shows what each DSS staff member will be paid this month next to the sheet amount, and flags anyone on the sheets who is not set up for DSS pay or not in Personnel, and anyone set up for DSS pay who is on neither sheet (they will still be paid). Promotions, step changes and leavers for DSS staff are made in Personnel; new DSS staff are added in Personnel and given BP303, BT301, PR306 and PR310 in Payments/Deductions.

Check the preview (New inputs, Variations, Not on Sheet, Held Back and Problems) before selecting **Load into Payments/Deductions**. The most recent upload can be undone from **Upload History** until payroll processing starts (when Data Input closes).

### Other input types

- For a payment that is specifically a one-off, use **Administration > Irregular One-Off Payments > Individual One-Off Payment Input**. Select the employee, payment description, and amount, then submit and confirm. See [Individual One-Off Payment Input](../../public/sections/individual-payment-input.html).
- Use **Arrears Calculations**, **Pay Heads Adjustments**, or **Cumulative Payroll Transfer** only when that transaction type applies.
- The batch and **Monthly Allowance Upload** screens are alternative upload workflows when an approved source file is already supplied and the workflow is required. They are not a reason to create a monthly workbook; for direct manual entry, use **Payments/Deductions** above. If you are unsure whether a particular pay element can be entered there, confirm its configured method with the payroll administrator.

## Validate inputs before calculation

1. Review the records entered for the current period in the appropriate input section. Check employee numbers, payment types, amounts, and effective period against approved source documents.
2. Complete any personnel changes and print or otherwise review them in **File Update > Changes in Personnel Data**. The [Input Variable Report](../../public/sections/input-variable-report.html) becomes available after personnel changes have been printed; generate it and review the included variable inputs before calculation.
3. Investigate missing employees, duplicate or unexpected entries, inactive or incorrect pay types, mismatched account details, and unusual amounts. Correct the source input before continuing.
4. If there are input problems, do not calculate payroll until they are resolved or formally approved.

## Update employee master data

When data entry and personnel changes are complete, run **File Update > Master File Update**. This prepares the employee master records for payroll calculation. The calculation screen explicitly requires the master-file update to be completed first.

See [Master File Update](../../public/sections/master-file-update.html). If the update reports an error, resolve it before moving on.

## Calculate payroll

1. Open **Payroll Calculations > Payroll Calculations**.
2. Confirm the displayed processing month and year.
3. Select **Calculate Payroll**, review the confirmation, and proceed only when the period and inputs are correct. The calculation applies to all employees in the active payroll class.
4. Wait for the success or error result. Do not start a second calculation just because processing takes time.

See [Payroll Calculations](../../public/sections/payroll-calculations.html). The application requires the master-file update before calculation and controls when the calculation action is available.

## Review and reconcile results

After a successful calculation:

1. Open **Payroll Calculations > Calculation Reports** and review the calculation results and any reconciliation or variance information.
2. Compare employee counts and gross pay, deductions, and net pay totals with approved control figures. Investigate unexpected changes, missing employees, duplicate payments, unusually high or low values, and bank/account issues before approval.
3. Use **Reports** to review the applicable [Payroll Register](../../public/sections/payroll-register.html), [Payslips](../../public/sections/pay-slips.html), and [Control Sheet/Journal](../../public/sections/control-sheet.html). Check the reports relevant to your organization's approval and payment procedures.
   The Payslips, Analysis of Earnings/Deductions, Payments by Bank, Loan Analysis, and Control Sheet reports also support an optional **Location** filter. Leave it at **All Locations** to retain the existing report scope; choosing a location limits the report to employees assigned there and prints the location name beside the payroll class.
4. If a material error is found, follow your organization's correction and authorization procedure. Do not advance the period while results are unresolved.

## Complete month-end

Only after the calculated payroll and reports have been reviewed and approved:

1. Open **Administration > Month End Processing**.
2. Confirm the displayed current period and next period.
3. Read the confirmation carefully and proceed only when authorized.
4. Wait for the completion result and verify that the application has advanced to the expected period and reopened data entry.

Month-end processing is available only after payroll reaches **Calculation Completed** (status 999). It finalizes payroll data for the period, advances the period, and resets the status to **Data Entry Open**. The application warns that month-end cannot be undone, so do not run it until the period is approved.

See [Month End Processing](../../public/sections/monthly-yearly-processing.html).

## Quick completion checklist

- [ ] Correct active payroll class and month/year confirmed.
- [ ] Employee records, payment details, and applicable reference tables checked.
- [ ] Monthly payment and deduction entries entered directly in the system and checked; any approved exception uploads reviewed and errors resolved.
- [ ] Personnel changes printed and Input Variable Report reviewed.
- [ ] Master File Update completed successfully.
- [ ] Payroll calculated once for the intended period.
- [ ] Calculation reports, payroll totals, and required reports reviewed and reconciled.
- [ ] Payroll approved before Month End Processing.
- [ ] New period and Data Entry Open status verified after month-end.

## Related sections

- [Complete DSA Payroll System User Manual](DSA%20Payroll%20System%20-%20Complete%20User%20Manual%20v1.0.docx)
- [Personnel Profile: Add New Personnel](../../public/sections/add-personnel.html)
- [Current Personnel](../../public/sections/current-personnel.html)
- [Pay Element Description](../../public/sections/pay-element-description.html)
- [Input Variable Report](../../public/sections/input-variable-report.html)
- [Calculation Reports](../../public/sections/calculation-reports.html)
