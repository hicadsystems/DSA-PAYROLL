// Agency details for the CBN format of the Payments by Bank report
// (controllers/Reports/cbnSchedule.js). Edit here when an account or
// address changes; no code change is needed.
module.exports = {
  agencyName: "DEFENCE SPACE ADMINISTRATION",
  addressLines: ["OBASANJO SPACE CENTRE, ABUJA"],
  // The agency's account at CBN, printed on the schedule and used on the DR line.
  // Left blank, the PDF prints a line to write it on.
  cbnAccountNumber: "0020459861077",
  cbnBranchLines: ["The Branch Controller", "Central Bank of Nigeria", "Abuja Branch"],
  // Cover sheet "Purpose of Payment"; the month and year are added after it.
  purpose: "PERSONNEL EMOLUMENT",
  // Beneficiary lines: narration and reference columns
  detailNarration: "PERSONNEL EMOLUMENT",
  reference: "PAYMENT BY DSA",
  // Closing DR line debiting the CBN account with the total (Excel and PDF list)
  addDebitLine: true,
  debitNarration: "DSA PAYMENT",
};
