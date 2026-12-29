# Cash Flow rules

Agreed with the owner on 12/22/2026. This is the source for how the forecast treats
money. The info button on the Cash Flow page says the same thing in fewer words:
change one, change the other.

Code: `backend/app/cashflow/schedule_forecast.py` (each job's plans),
`backend/app/cashflow/service.py` (`generate_forecast_v2`, the page),
`backend/app/crewlines/service.py` (`burn_down`), `backend/app/billing/align.py`
(invoices against the invoice schedule).

## The one rule

Every job has three kinds of money: **invoices**, **contract labor** and **expenses**
(each expense type on its own). For each one:

> the larger of the accepted estimate and the schedule, less what QuickBooks shows,
> is what's left. What's left is always in exactly one place.

| Place | When |
|---|---|
| A week | It has a date from this week on |
| Past due | Its date passed |
| Not scheduled | It has no date, or the schedule is short of the estimate |

It stays there until it's in QuickBooks or the job is closed out. Closing a job out
drops its plans; its open QuickBooks invoices and bills stay.

## Layout

- Columns: Not scheduled, Past due, the weeks, then everything after the last week.
- Rows in: Open invoices (sent, in QuickBooks), Need to bill (not sent yet).
- Rows out: Open bills (in QuickBooks), Contract labor, Expenses, Recurring overhead and payroll.
- No overdue row. A row says what the money is; a column says when it's expected.
- A switch in the Not scheduled and Past due headers puts that column into the
  balance, before week 1, or leaves it out. Past due starts on, Not scheduled off.
  The choice is each person's own.

## What counts in the balance

| Past due | Counted? | Why |
|---|---|---|
| Open invoices | Yes | Billed, still to collect |
| Open bills | Yes | Owed |
| Crew pay not billed yet | Yes | Owed |
| Planned invoices never sent | Shown, not counted | Nobody can pay an invoice they haven't got |
| Planned expenses | Shown, not counted | Expenses often come in under the estimate; once the date passes it's not expected |

To expect a past-due plan again, give it a new date in Project Setup.

## Invoices

- The full contract is always somewhere: paid, open, in a week, past due or not scheduled.
- A sent invoice sits on its expected-paid date, or its due date if there isn't one.
  When that date passes it goes to Past due. A new expected date moves it to that week.
- A sent invoice takes the place of the next planned one. If the amount is different,
  the difference goes onto the next unsent invoice and the later ones keep their dates.
  With no unsent invoice left, the difference is "Balance to bill" with no date.
- Amounts typed by hand on the schedule are never changed.
- Held retainage is expected 30 days after the job ends and is never past due.

## Contract labor

- The full estimate is always somewhere. It goes over the estimate only when crew
  bills plus the pay lines still to pay go over it; the job is flagged "over est."
- Each crew's own bills on that job pay its own lines, earliest first. Another
  crew's overpayment, or a payment to the crew for another job, never covers a line.
- A crew bill counts against the lines when it's entered in QuickBooks. Until it's
  paid it shows as an open bill.
- Within the estimate, money paid ahead comes off the next lines. Over the estimate,
  lines still ahead count in full.
- Estimate with no pay line is Not scheduled, with the reason.

## Expenses

- Spending uses up the schedule earliest first, per expense type.
- Card and check spend has already left the bank. A bill also shows as an open bill
  until it's paid.
- Over the type's estimate, rows still ahead count in full.
- The estimate is always what the accepted estimates have today, change orders
  included. Project Setup's expense cards compare the schedule with the same amount.

## Opening cash

- Someone types the bank balance and its date. It isn't read from QuickBooks.
- The page asks for a new one when it's more than 7 days old. Money that moved
  since that date isn't in the forecast.

## Overhead

- The Overhead button changes a line for good (amount, cadence, dates).
- Typing in a grid cell changes one line for one week. The balance changes at once;
  Save keeps it for everyone. Saved cells stay highlighted, "history" on the line
  shows every change, and clearing the cell undoes it.

## Changing dates and amounts

Click a project, on its name or any amount. Its Assignment & Schedule opens on the
side with the job's cash on top. All edits happen there; a button opens the full
Project Setup page.

## Other pages

Today, Cash Plan and the 2026 Recap use the same rules. They have no Past due
column, so what's past due and counted is in week 1.
