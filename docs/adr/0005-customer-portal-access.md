# ADR 0005: Customer portal access

Status: accepted

## Context

Customers of a tenant want to see their usage and invoices. They have no account here, only an email address that the
business stored. The portal is also the first place where people outside the business read its database, so a missing
filter would show one customer the invoices of another.

## Decision

**Customers sign in with a link, not a password.** A link works once, for 15 minutes. Using it is one
`DELETE ... RETURNING`, so of many simultaneous attempts exactly one gets a session. Links and sessions are stored as hashes.

**Opening a link changes nothing.** Mail scanners and previews open links too. The page has a button, and only its
POST uses the link.

**The token is in the URL fragment.** Browsers do not send fragments, so the token never appears in access logs, proxies
or the `Referer` header. The page moves it into memory and removes it from the address bar and the history entry. It
then travels in the body of one POST, which is not logged.

**Asking for a link reveals nothing.** The answer is the same for every address and is sent before the address is looked up,
so its timing does not depend on the result either. Requests are limited per address, and links are limited per customer. A
customer over the limit gets no link and is not told.

**A portal session is not a staff session.** It has its own table, cookie and lookup, lasts 24 hours and cannot be turned into
the other kind. Staff can end all sessions and unused links of a customer at once. Revoking deletes links before sessions,
so a link that is used at the same moment cannot leave a session behind.

**The database separates customers.** Portal queries run as their own role, whose policies show one customer and whose
column grants hide internal fields. See [Customers within a tenant](../architecture.md#customers-within-a-tenant).

**Customers can start one change: saving a payment method.** The portal's database role stays read-only. One function opens
the provider's hosted page and registers the customer with the provider through the same code that staff use. It takes the
customer from the session and has no parameter for another one. The result arrives as a signed webhook that names the
customer for whom the page was opened, so finishing a page cannot change anybody else's payment method.

**Without a way to deliver links, there are no links.** No email provider is built. Outside production a link waits in
Redis until staff show it once on the customer's page. In production every request is refused, with the same answer for
everybody, and no link is created or logged.

## Alternatives

- **Passwords for customers.** They need storage, reset and protection against guessing, for a page that people open
  about once a month.
- **Filter by customer in the application only.** This is less work, but one forgotten condition would be a data leak.
- **Signed links without a table.** They cannot be used only once or be revoked without storing something anyway.
- **Let staff copy a link in production.** It is convenient, but the audit log could then not tell whether the customer or
  a member of staff signed in.

## Consequences

- Whoever reads the customer's mailbox can sign in. This is true for password resets as well.
- Some traces of the token remain outside our control: the email itself, browser extensions, and for a moment the
  browser's history before the page removes it. They are useless after the first sign-in or after 15 minutes.
- Signing in needs JavaScript, because only a script can read the fragment.
- Reloading the confirmation page loses the token. The customer has to open the link again, which still works.
- A payment page that was opened before staff ended the access still works until the provider closes it. It can only
  save a payment method for the same customer.
- One address can belong to customers of several organisations. Each of them gets its own link.
