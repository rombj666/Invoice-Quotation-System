# Temporary customization links

Open `/admin/customization-links`, enter the access key, search by customer name or invoice number, select an invoice, and check the artwork to request. The list only shows invoices ready for customization with eligible artwork. Select all items the customer should provide in this submission. The customer still completes acknowledgements and event details, and the final submit completes the invoice's customization workflow.

Configure these on the **API** host:

| Variable | Value |
| --- | --- |
| `CUSTOMIZATION_BOT_KEY` | A long randomly generated secret, kept in the bot's server-side integration or used by the admin in the form. |
| `CUSTOMIZATION_LINK_BASE_URL` | The public frontend origin, e.g. `https://quote.example.com`. |

Apply the Prisma migration with `npm exec -- prisma migrate deploy` in the API deployment environment, generate the Prisma client, and deploy the API and web changes. The frontend continues to use `NEXT_PUBLIC_API_URL` for the API base URL. Keep the bot key out of client bundles, public variables, prompts, and chat responses.

## Google archive on Railway

Enable **Google Drive API** (`drive.googleapis.com`) and **Google Sheets API** (`sheets.googleapis.com`) in the Google Cloud project that provides the credentials. In your private Google Drive, choose a parent folder and create a spreadsheet with an empty tab named `Events`. The API adds the column headers on the first successful archive. Give the configured Google identity write access to both the folder and the spreadsheet.

Set these variables on the **Railway API service**:

| Variable | Value |
| --- | --- |
| `GOOGLE_DRIVE_FOLDER_ID` | The ID following `/folders/` in the private parent folder's URL. |
| `GOOGLE_SHEETS_SPREADSHEET_ID` | The ID between `/d/` and `/edit` in the spreadsheet's URL. |
| `GOOGLE_SHEETS_TAB` | `Events` by default. Set this only when using another tab name. |

Choose one authorization method:

- **Google Workspace Shared Drive**: set `GOOGLE_SERVICE_ACCOUNT_JSON` to the JSON credentials for a service account with permission to create files in the shared folder and edit the spreadsheet.
- **Personal My Drive**: set `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and `GOOGLE_OAUTH_REFRESH_TOKEN`. Obtain the refresh token from the Google account with edit access using offline authorization with the Drive and Sheets scopes. Leave `GOOGLE_SERVICE_ACCOUNT_JSON` unset.

Keep credentials in Railway variables. The archive stays private. Customer temporary links work independently of Drive sharing.

On invoice creation and edit, the API files the PDF and updates the event row. It adds the receipt when payment is uploaded, then adds all artwork and final event details on customization submission. Each event uses a stable quotation reference for its one folder and one row. Use filter views or a separate tab to browse and sort the archive. Keep the managed tab's headers and row IDs intact.

Google Sheets replaces the admin invoice list and supplies bot search results. Existing individual invoice screens are accessible from Quotations for invoice operations and receipt uploads. The app keeps its operational database records and delivery files for the existing payment, document viewing, and customer portal workflows. The Google integration archives new activity once configured. It does not backfill old records.

## Grok integration

Call these endpoints from a trusted tool/backend with `Authorization: Bearer <CUSTOMIZATION_BOT_KEY>`.

1. Call `GET /api/admin/customization-links/invoices?q=<customer-name-quotation-or-invoice-no>`. The API searches the Events sheet for records ready for customization. Results include `customerName`, `invoiceNo`, `quotationNo`, and available `options` with IDs and labels.
2. After the admin confirms the invoice and options, call `POST /api/admin/customization-links/links` with `Content-Type: application/json`, for example:

   ```json
   {"invoiceNo":"A00001","options":["cart","sleeve"]}
   ```

3. Return `url` and `expiresAt` from the 201 response to the admin. Preserve the entire URL, including everything after the `#`. Send it only to the intended customer. Anyone holding the link can open the customer form during its validity.

Each link lasts seven days. Each invoice has one reusable database record. Generating another link replaces the stored token hash and invalidates the previous link, so call generate only when the admin requests a new link. Expired tokens are never deliberately reused.
