# License keys

Accumax Support Desk needs a license key to keep working.

| Situation | What happens |
|---|---|
| No key entered | 30-day trial from the first start. Everything works. A banner counts down. |
| Valid key | Everything works, up to the number of active users the key allows. |
| Within 30 days of the end date | Everything works. A banner warns that the license is ending. |
| Trial over, key expired or invalid | **Read-only.** People can sign in, view and export. Nothing can be added or changed until a key is entered. |

A key records the **company name**, an optional **end date** and an optional
**maximum number of active users**. It is entered under **Admin → License**.

## How it is protected

Keys are digitally signed (Ed25519). The app contains only the *public* half, which
can check a key but cannot make one. Keys are made with the *private* key file, which
only the vendor holds. Changing a key's date or user count breaks the signature.

Honest limit: this stops casual misuse, not a determined programmer. Anyone with the
source code can remove the check, so keep the repository private if the software is
handed to other companies.

## Issuing a key (vendor only)

Needs Node.js and the private key file (`accumax-license-private-key.pem`).

```bash
node tools/license.js issue --key accumax-license-private-key.pem --licensee "Client Sdn Bhd" --expires 2027-12-31 --max-users 10
```

Leave out `--expires` for no end date, and `--max-users` for no user limit.
Send the printed key (it starts with `ASD1.`) to the customer.

To read what a key says:

```bash
node tools/license.js inspect "ASD1...."
```

## Keep the private key safe

- Never put it in the repository, in email, or on the server that runs the app.
- Keep a backup. If it is lost, no new keys can be issued for existing installations
  without shipping an app update with a new public key.
- If it leaks, anyone can create keys. Generate a new pair
  (`node tools/license.js keygen --out new-key.pem`), put the printed public key in
  `src/license.js`, and re-issue your customers' keys.
