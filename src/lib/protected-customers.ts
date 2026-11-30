/**
 * Protected live customers: ClickAI may make them quieter, never change them.
 *
 * Refused for a protected customer, before anything is read, written or sent to Sarvam:
 * provisioning jobs, operator bridge tokens, agent registration and mapping, outbound
 * confirmation, integration credentials, creating, moving or resuming a deployment, webhook
 * rotation, activating, re-enabling, un-holding, releasing or moving a number, connection
 * registration, campaign launch and single outbound calls.
 *
 * Never refused: pause, hold, suspend, switching a direction off, withdrawing outbound,
 * disabling a credential, closing the customer, stopping campaigns, the emergency stop, and
 * everything the customer's own calls and bookings do.
 *
 * Changing this list is a reviewed code change with the owner's approval (it is pinned by the
 * release preflight). It cannot be changed at run time.
 */
export const PROTECTED_CUSTOMERS: Readonly<Record<string, string>> = Object.freeze({
  // Live inbound customer: agent Conversatio-9c6a04cd-3334, number ...0061.
  "5669e43f-33ac-445d-8d70-0886c6aa30de": "Smile Dental",
});

export class ProtectedCustomerError extends Error {
  override name = "ProtectedCustomerError";
}

export const isProtectedCustomer = (organizationId: string | null | undefined): boolean =>
  typeof organizationId === "string" && Object.hasOwn(PROTECTED_CUSTOMERS, organizationId);

/** Throws, without touching anything, when `organizationId` is a protected customer. */
export function assertNotProtected(organizationId: string | null | undefined, action: string) {
  if (!isProtectedCustomer(organizationId)) return;
  throw new ProtectedCustomerError(
    `${PROTECTED_CUSTOMERS[organizationId!]} is a protected live customer, so ${action} was refused and nothing was changed. Pausing, holding, suspending, switching a direction off and closing still work. Lifting the protection is a reviewed change to src/lib/protected-customers.ts.`,
  );
}
