# Numbers, customer closure and provisioning jobs: behaviour rules

Behaviour changes made after the pre-release safety audit. Code is the authority; this page says
what an operator will notice.

## Suspending and activating a number

- **Activate is the only way a suspended number comes back.** It runs under the number's lock,
  resumes the paused Sarvam deployment, reads it back and records the number active. If any step
  fails, the deployment is paused again and the number stays suspended. A suspended number is never
  moved to `provisioning`, so neither the customer nor a provisioning job can bring it back.
- If the server stops between the resume and the record, the number reads `suspended` while Sarvam
  answers (business data and outbound calls stay refused). Press **Suspend** again to pause it, or
  Activate to finish.
- Activate is refused when the number has no customer, the customer is suspended, cancelled or
  archived, another record holds the same number (any customer or the pool), the deployment does
  not answer this number, it also answers a number that is not this customer's, or Sarvam routes
  the number through a deployment ClickAI has not recorded.
- Inbound and outbound switches cannot be changed, on or off, on a number with no customer. To
  clear a pool number that still has a switch on, release it and import it again.

## Admin pause (hold)

**Pause**, switching **inbound off**, **Suspend** and **Release** put the number on an admin hold before
the line is asked to stop; closing a customer holds every number whose line was answering or could not
be confirmed stopped. While held, no provisioning job, retry,
recovery, sync, webhook update or version move resumes, creates or activates anything for it. The
hold stays even if Sarvam cannot be reached. Only an explicit action removes it:

| Hold from      | Removed by                                                   |
| -------------- | ------------------------------------------------------------ |
| Pause, closure | **Resume** (only once Sarvam says active) or **Remove hold** |
| Inbound off    | Switching inbound **on**, or **Remove hold**                 |
| Suspend        | **Activate** on the suspended number, or **Remove hold**     |

**Remove hold** starts nothing, but the number may then be resumed or continued by its job (a
suspended number stays suspended). A held number cannot be reassigned.

### A pause also stops outbound calling

A pause or closure hold on **any** number a customer still uses stops **all** of that customer's
outbound calls (single, admin test, campaign and AI voice), until the hold is removed. A hold that
cannot be read counts, and a failed read refuses the call. "Inbound off" holds do not, nor holds on
suspended or released numbers. The shared gate refuses, and the database refuses both the
reservation and the final authorization. So **a reopened customer places no outbound call** until the
holds from its closure are resumed or removed. A call authorized just before a pause is still sent.

## Inbound off

Off pauses the Sarvam deployment answering the number and reads it back. If that is not confirmed
(outage, deployment shared with another number), inbound is off in ClickAI and the number is marked
"line unconfirmed": the line may still be answering. Run it again, or fix it in Sarvam. On resumes
the paused deployment and records the switch together; a failure keeps inbound off.

## Unconfirmed lines

A pause, closure, suspend, release or inbound-off that Sarvam does not confirm is recorded on the
number with each deployment's last known state, shown to admins as "line unconfirmed" and to the
customer as needing attention. It is cleared only when a later action confirms the line.

## Reassignment

Active, suspended and held numbers cannot be reassigned, nor one with inbound on or a deployment that
can still answer it (activate a suspended one first, or release and import it again). No number can be assigned, provisioned, activated or switched on for a suspended,
cancelled or archived customer; the database refuses that write too.

## Suspending, cancelling or archiving a customer

1. The closed state is saved first. This alone blocks outbound calls, inbound business data and
   tools, Vobiz inbound, activation, resume and provisioning.
2. Their scheduled, queued and running campaigns are paused, and calls already authorized are
   reported. Campaigns Sarvam paces itself (mapped in ClickAI, or found in Sarvam running one of
   this customer's agents) are stopped at Sarvam and count only once Sarvam shows them stopped.
3. Each number's Sarvam deployment is paused and read back. One that cannot be paused does not stop
   the others.

Anything not stopped is shown to the admin, written to the audit log
(`CUSTOMER_PAUSE_INCOMPLETE`) and marked on the number as "line unconfirmed". The customer
stays closed. Use **Pause lines again** to retry; it can only keep the customer closed.

Never paused automatically: a deployment that also answers a number that is not this customer's,
a number someone else also has on record, and released numbers. Calls already in progress are not
ended.

**Reopening does not restore service by itself:** resume each deployment and each campaign.

## Campaigns Sarvam paces: disabled

**ClickAI refuses to start or resume any Sarvam-paced campaign** (one created in the Sarvam console
and dialled by Sarvam), for every customer and every admin. No setting, role or option allows it.
Customer launch refuses the mode, the admin action refuses every status that is not a stop, the
Sarvam client refuses to send one, and both the Sarvam client and adapter refuse cohort upload. The
release preflight pins these refusals, every caller of them and the tests that prove them
(`sarvam-campaign-safety.test.ts`, which it also runs): a release that removes or weakens one is
refused until the change is reviewed and re-pinned.

They stay disabled until ClickAI enforces all of this on the calls Sarvam places. Today it enforces
none of it there:

| Missing for Sarvam-placed calls | Effect if such a call is placed                                    |
| ------------------------------- | ------------------------------------------------------------------ |
| Outbound authorization          | No per-call check of the customer, number or emergency stop        |
| Opt-outs (do-not-call)          | An opted-out person can be called; a new opt-out is not recorded   |
| Billing                         | No reservation, charge or budget                                   |
| Calling hours                   | Calls at any hour                                                  |
| Allowlist                       | Numbers outside the test allowlist can be called                   |
| Call logging                    | The result matches no ClickAI call and is dropped: no record of it |

**What still works:** stopping. An admin can pause or cancel one, and closing a customer stops the
campaigns mapped to them in ClickAI and those Sarvam shows running one of their agents (inbound,
outbound or confirmed outbound). A closure also reports, without stopping it, any campaign that is not
ended and runs an agent on no customer's record, or none Sarvam names. While the kill switch or the
database emergency stop is on, a job pauses every campaign in ClickAI's Sarvam workspace once a minute
(`outbound-emergency-stop-runbook.md`). A stop counts only when Sarvam then shows the campaign
stopped; otherwise it is reported as unconfirmed (an admin stop is audited as
`SARVAM_CAMPAIGN_STOP_UNCONFIRMED`, a closure as `CUSTOMER_PAUSE_INCOMPLETE`, the job fails). An
unfamiliar, partial or multi-page campaign list from Sarvam is an error, never "no campaigns".

**ClickAI cannot prevent:** a campaign started or fed contacts in the Sarvam console, or one already
running there. Closing the customer, an admin stop and a global stop end it from ClickAI; a phone
lock and an admin pause do not. A campaign resumed in the console after its customer was closed is
not noticed until the closure is run again (**Pause lines again**) or a global stop is on. Stop it in
the Sarvam console.

## Provisioning jobs

The every-minute sweep continues only jobs that a person (customer submission, admin retry or
operator step) has started or retried since this release. Jobs created by an earlier release are
held (`held` in the sweep log) until someone retries them. A held job that was queued for an
automatic retry or stuck mid-attempt can only be restarted with **Retry provisioning**; the
customer's button does nothing for it.

## Billing bypass

`BYPASS_BILLING_GATES=true` skips billing and entitlement checks only. It never opens a suspended,
cancelled or archived customer. It must still be absent in production.

## Do-not-call

- **An opt-out said on a Sarvam call is recorded by the database**, inbound or outbound, with or
  without a lead: when the agent records the outcome, or the call's result variables say
  `opted_out` / `do_not_call`. The number is taken from ClickAI's call record only (inbound: the
  caller; outbound: the number dialled), never from anything the agent said or sent. It becomes an
  opted-out contact, open campaign enrolments of that contact stop, and the audit log records it
  (`contact.opt_out_from_call`). It is applied once per call, so an audited reversal is not undone
  by the same call being reported again.
- **A do-not-contact lead cannot be cleared, renumbered, moved or deleted** by anyone, staff or the
  server. An owner or admin removes it on the leads screen with a reason (`reverse_lead_opt_out`,
  audited `lead.opt_out_reversed`). That does **not** clear an opted-out contact for the same number,
  which has its own audited reversal on the contacts screen: both must be cleared before a call.
- **Not covered:** opt-outs said before this migration are not backfilled; no entry is made when no
  call record ever arrives, the caller number is withheld or unreadable, or Sarvam places the call.

## Database enforcement (migration 20261209100000)

A new outbound call row is refused for a closed customer, a locked phone service, an admin pause, an
ineligible number or a do-not-call destination. Each call must then be authorized by
`authorize_outbound_dial` immediately before the provider request, which repeats those checks and
refuses the emergency stop, a call with no destination, a time outside 9:00 AM–9:00 PM India time, a
reservation older than 5 minutes, and a campaign call unless its campaign is running (ClickAI-paced)
and the contact is still claimed for that call. Closures, new pauses and new do-not-call entries lock
the same customer row, so one made at the same moment is seen or waits. A call authorized just before
such a change is still sent; ClickAI cannot end calls in progress. Wallet balance and campaign budget
are checked at reservation only. Changes made in the Sarvam console or by SQL to a line are not
prevented.

**Apply the migration before deploying the Worker:** without it the new Worker dials nothing. Once
that Worker is deployed, neither it nor the migration may be rolled back to a state without these
protections (`production-deployment-runbook.md`, step 15).
