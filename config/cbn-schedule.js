// Agency details for the CBN format of the Payments by Bank report
// (controllers/Reports/cbnSchedule.js). Edit here when an account changes;
// no code change is needed.
// The agency name and address are the app's existing company details
// (controllers/helpers/excel.js, used by the other exports), not a copy.
const { GenericExcelExporter } = require("../controllers/helpers/excel");
const company = new GenericExcelExporter().config.company;

module.exports = {
  // Colour for headings and table headers in the PDF (the app's theme)
  theme: "#1e40af",
  // Cover page layout: "schedule" = E-Payment Schedule (as DIA sends it),
  // "letter" = letter to the Branch Controller with the total in words (DSA)
  letterStyle: "letter",
  // "... debit our Operations Account number ..." in the letter
  accountLabel: "Operations Account",
  // Upload sheet styled like the DSA sample, plus the cover letter as a second sheet
  excel: { fontSize: 18, borders: true, amountFormat: "0.00", letterSheet: true },
  agencyName: company.name,
  addressLines: [company.address],
  // The agency's account at CBN, printed on the schedule and used on the DR line.
  // Left blank, the PDF prints a line to write it on.
  cbnAccountNumber: "0020459861077",
  cbnBranchLines: ["The Branch Controller,", "Central Bank of Nigeria,", "Garki, Abuja"],
  // Cover sheet "Purpose of Payment"; the month and year are added after it.
  purpose: "PERSONNEL EMOLUMENT",
  // Beneficiary lines: narration and reference columns
  detailNarration: "PERSONNEL EMOLUMENT",
  reference: "PAYMENT BY DSA",
  // Closing DR line debiting the CBN account with the total (Excel and PDF list)
  addDebitLine: true,
  debitNarration: "DSA PAYMENT",
};
