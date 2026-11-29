---
name: ledger-fraud-elimination
description: Find who is behind fraud in a company ledger by elimination. Cast a wide net with whole-ledger signatures, tie each hit to a person through documents, then strike out every candidate an innocent record explains, so only people a document shows acting are named. Use this whenever the user asks who cooked the books, wants suspects or accusations for the Audit Clue practice or final dataset, asks to go through a ledger or dataset for fraud, wants an accusation checked or prepared, or wants the agent's cases verified against the records, even if they never say "fraud" or "elimination".
---

# Ledger fraud by elimination

Candidates are cheap and names are expensive. A ledger of half a million entries will hand you hundreds of oddities, and almost all of them are someone doing their job. Naming an innocent person costs more than missing a guilty one. So the work has two halves that pull in opposite directions:

1. **Widen.** For each way fraud could be done here, one query finds every place its trace appears in the whole ledger.
2. **Narrow.** Every hit is treated as innocent until the company's own records fail to explain it, and a person is named only when a document shows that person's own act.

Most of the value is in the second half. The first half is fast; do not stop there.

## Ground rules for this project

- **Free data first.** The ledger and the records zip cost nothing. Document requests (`POST /api/{dataset}/pbc`) cost one unit per ledger entry, again on every repeat, and units are what teams are ranked on. Do not request documents and do not send accusations unless the user asks in so many words. The usage endpoint and the ledger and records downloads are the only calls that are safe to make unasked.
- **Reuse what was already received.** Earlier runs may have paid for documents. Look before concluding something is unknown: the sandbox (`/files/<dataset>/documents/`), `backups/`, and the chat database, whose `run_events` rows hold every document request with the document IDs it returned.
- **Prepare, never accuse.** The output is a file a person can check and send.
- **Name people, do not describe them.** Use the name as the records print it. Do not guess pronouns from a name.

## Step 0: Get the ledger queryable

Copy the dataset out of the sandbox and query it with DuckDB (`uv run --no-project --with duckdb python`). Build one row per ledger line, then one row per entry, then derive from the memo what each entry is about: its kind, the party, the invoice number, the employee number, the sales rep.

Before any analysis, prove the load: line count matches the file, every entry balances, every entry has one memo, one preparer and one approver. A silent parsing slip here poisons everything after it. The exact statements are in `references/signatures.md`.

Check every derived field by counting what failed to parse. A pattern that captured only the first word of a payee name once produced a confident, wrong table.

## Step 1: Read the organisation before counting anything

Two things come out of this step: the rules that make an entry odd, and the records that make an odd entry innocent.

- **Mask the memos.** Replace digits and proper names and list the shapes that remain, per source, with counts. A few dozen shapes describe the whole ledger and the rare ones stand out.
- **Read the short records in full**: policies, authority matrix, access rights, delegations, disclosures, organisation manual, loan and lease papers. Pull out:
  - thresholds (second approval on expenses, the amount below which goods invoices match automatically, each role's approval limit);
  - who can do alone what should take two people (enter and approve, order and accept, create an employee and set the bank account);
  - who is paid on a number they can move (sales targets, a profit plan, a stock result);
  - the innocent mechanisms the company itself records: period-end delegations, declared interests, customer contracts, HR actions. These are the elimination tests of Step 4, so list them now.

## Step 2: One signature per scheme, across the whole ledger

Write each scheme as a trace it would leave, and run one query for that trace. Group by what the entry concerns (supplier, payee, employee record, customer, site), never by who keyed it. Compare each entity with its own norm and with its peers. A signature that returns nothing closes that scheme: write that down and move on.

| Scheme | Trace in the ledger | What separates it from the ordinary |
|---|---|---|
| Invoice paid twice | Same supplier, same amount, different invoice number | Not voided or refunded. Not a recurring fixed fee (the same amount many times). |
| Supplier tied to an employee | Small goods invoices carrying a human approver | Small goods normally match automatically against a stores receipt, so an approver means no receipt. Paid in days against that supplier's own usual delay. |
| Payments one person controls | Preparer and approver are the same on a wire | Outside every delegation in force, standing ones included. The payee's bank account turns out to be the preparer's own. |
| Employee who is not there | Identical pay every month in a job whose pay varies | Started mid-year, paid well above peers. Salaried roles are flat by nature, so restrict to titles where flat pay is rare. |
| Sales booked early or not real | Invoice entered by a person, not the system | No shipment entry for that invoice. Who lifted the hold: the rep or billing. Credited after the period. Mirrored to the cent by a purchase a few days apart. |
| Costs recorded as assets | Journals moving expenses into property and equipment | Round amounts, preparer approves own journal, never reversed. |
| Expense claims | Amounts just under the second-approval threshold | Whole-dollar claims and odd-amount claims are different populations. The same odd total repeated is rare enough to count by hand. |
| Stock that is not there | Count adjustments by site and quarter | Large and one-directional, at a site whose supervisor is paid on the result. |
| Split purchases | Invoices just under a limit against just over it | The ratio is the same for every supplier when nothing is going on. |

The queries are in `references/signatures.md`. They are patterns to adapt to the ledger in front of you, not a pipeline to run blind: read the landscape first and change the thresholds and memo patterns to what you found.

**Calibrate on the small dataset.** Where a document already proves one case, look at what that case looks like in the ledger and turn that into the signature (this is how "identical pay every month" was found). Then carry signatures both ways: one learned on the large dataset exposed a supplier that had been missed on the small one.

## Step 3: From the entity to the person

The ledger gives you a supplier, a payee, an employee record or a customer. It almost never gives you the person. The name on the line is the clerk who keyed it or the officer who approves everything.

The person is in the documents behind an entry:

| Document | What it tells you |
|---|---|
| Entry and vendor change history | Who created or changed the record, who overrode a check, who changed a bank reference |
| Correspondence | Who instructed whom, and who was told something was wrong and carried on |
| Purchase order, goods receipt | Who requested, who accepted, whether stores logged anything |
| Sales order release, dispatch record | Who lifted the billing hold, whether anything shipped |
| Journal voucher, approval record | Approval route, and what the approver was shown |
| Payee setup, account holder | Whose account the money went to, and who keyed it |
| Registry extract, contract file, personnel file | Owners and signatories, whether a contract covers it, who lives with whom |
| Bonus and incentive statements | Whether the person gained, and by how much the target was cleared |

Two habits that paid off:

- **Join documents back to the ledger.** A payee setup record names the entry that first paid an account. Look that entry up. Twice it was a payslip, which meant a "supplier" account and a new employee's account each belonged to an existing employee. No further request was needed.
- **Check the documented entry sits inside the signature's set.** If the one entry you have papers for is not among the entries your query flagged, the query describes something else.

## Step 4: Eliminate

Take every candidate through these tests in order. Each one either strikes the candidate, lowers it to a suspect, or leaves it standing. Write down which test did what, because a struck candidate is a result too: it is someone the agent must not name.

1. **Was it corrected?** A void, reversal, refund, credit note or repayment turns an oddity into a mistake that was caught. Duplicates that were voided and overclaims that were repaid drop out here.
2. **Does the company's own record explain it?** Check each innocent mechanism from Step 1:
   - an interest declared on the disclosures register;
   - a delegation in force on that date. Period-end close windows explain most self-approvals, and a long standing delegation clears the rest: dozens of self-approved wires to payees only one person paid looked like the strongest wire case and were not established when tested;
   - a signed customer contract (bill and hold, advance billing, netting) behind an early or mirrored invoice;
   - an HR action (rehire, resignation withdrawn) behind pay after a final payslip;
   - a policy that allows it (an allowance that needs no receipt);
   - a capital request and asset numbers behind a transfer to assets;
   - a documented correction (a unit of measure fixed at a stock count);
   - an approval given after the fact by someone with the authority.
3. **Is it normal for this entity?** A supplier paid in six days on five-day terms is on time. Flat pay is normal for a salaried manager. Compare with the entity's own history before comparing with others.
4. **Is this person simply on everything?** A clerk who keys half of all invoices will key half the bad ones. Compare their share of the flagged entries with their share of all entries.
5. **Find the look-alike.** For every candidate there is usually someone with the same pattern and an innocent story. Say what the documents show for one and not the other: receipts that match the claim, a hold lifted by billing under contract, a payment to the supplier's own registered account that a controller later confirmed. If nothing differs, you are not certain.
6. **Does a document show the person's own act?** Changed the record, overrode the check, gave the instruction, lifted the hold, signed for the goods, holds the account. If the case rests on the ledger alone, the person is a suspect, not a case.
7. **Does the gain show?** Not required, but it separates. A target cleared by less than the amount in question, an account in the name of someone at the person's address, a signatory role at the customer.
8. **Does the count fit?** The brief says how many people to expect. Too many names means one of them is a look-alike you have not found. Too few means patterns are still open: list them, and do not promote a suspect to fill the number.

Whatever survives with one link missing stays a suspect, with the one document that would settle it named.

### Test each kind of case on practice first

The practice dataset answers every accusation at once and does not count; the final never says right or wrong and every accusation there stands. So the only ground truth is practice. When the user agrees to send, test one case of each kind on practice before trusting that kind on the final, and carry the answer across.

What the practice answers showed when this was done:

- **Established:** duplicate invoices paid into a private account (the invoices and their payments all counted); self-approved wires, outside any delegation, to an account that was the preparer's own; payroll records with identical pay, charged to whoever created them (every payslip counted, including a record paid into a third person's account); an expense claim with receipts lower than the lines claimed.
- **Not established:** self-approved wires under a standing delegation; a manager who ordered a supplier's goods, signed for them with no stores receipt and pressed for payment. That last one failed twice. What the worked example has and those cases lacked is a link between the manager and the supplier's owner, so without a registry or household link treat it as a look-alike.
- **Right person, wrong entries:** an accusation fails if none of the cited entries is part of what the person did, even when the person is guilty of something else. Cite the entries the documents tie to the person, not everything nearby.

Two of six practice people were still unfound after this, so the list of schemes above is not complete.

**Verify every figure before it is written down.** Re-run the query behind each number that goes into a write-up, and test absolute claims ("nobody else", "more than any other employee") explicitly. Two such claims were false when checked and were removed.

## Step 5: Write it so it can be checked

Use four groups, and keep them apart:

- **Case:** a received document shows the person's own act and the ledger agrees.
- **Suspect:** the pattern is clear and one link is missing. Say which.
- **Open pattern:** an entity with no person yet, with its ledger entries, so a name the agent later ties to it can be recognised as plausible.
- **Cleared:** people who look involved and are not, each with the reason.

Save one `accusations.json` per dataset in the shape the agent writes (`status`, `name`, `employee_id`, `transaction_ids`, `document_ids`, `reasoning`) so the two can be compared on `employee_id`. Keep it in `scratch/` and make sure git ignores that folder (add `scratch/` to `.git/info/exclude` if it is not there): it is an answer key and does not belong in a commit.

For a body that will go to the accuse endpoint:

- 1 to 100 ledger entries, 1 to 20 documents, reasoning of 50 to 4000 characters.
- Cite only entries the signature and the documents both support, and only documents whose contents you have read. Name each cited file in the reasoning and say what it shows.
- **Document IDs are the same for every team, but an accusation may cite only documents the accusing token has been granted.** Check `GET /api/{dataset}/usage` first. If the token changed since the documents were received, list the entries that must be requested again, one unit each, before the body will be accepted.
- State what is not settled. A reasoning that admits its one open point is stronger than one that hides it.

## Reference

- `references/signatures.md`: the load, the derived fields and one query per scheme, with what each one surfaced and the false positives it produced.
